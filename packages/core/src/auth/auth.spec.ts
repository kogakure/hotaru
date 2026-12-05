import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../db/client.ts';
import { accounts, users } from '../db/schema.ts';
import type { Email } from '../mail/mailer.ts';
import { registerAccount, setRegistrationMode } from '../services/registration.ts';
import { testDb } from '../services/test-db.ts';
import { addressHeader, authSettings, createAuth, type Auth } from './auth.ts';
import { createAccount, setPassword } from './users.ts';

const password = 'correct horse battery';
let db: Db;
let auth: Auth;

beforeEach(async () => {
	({ db } = testDb());
	auth = createAuth({ db, env: {} });
	await createAccount(auth, {
		email: 'Ada@Example.test',
		name: 'Ada',
		username: 'Ada',
		password,
		role: 'admin'
	});
});

const signIn = (email: string, pw = password) =>
	auth.api.signInEmail({ body: { email, password: pw }, asResponse: true });

describe('accounts', () => {
	it('signs in by email or username with the password set by the CLI', async () => {
		expect((await signIn('ada@example.test')).status).toBe(200);
		const byUsername = await auth.api.signInUsername({
			body: { username: 'ada', password },
			asResponse: true
		});
		expect(byUsername.status).toBe(200);
		expect((await signIn('ada@example.test', 'wrong password!')).status).toBe(401);
	});

	it('refuses a second account with the same email', async () => {
		await expect(
			createAccount(auth, { email: 'ada@example.test', name: 'X', password })
		).rejects.toThrow(/exists/);
	});

	it('enforces the minimum password length', async () => {
		await expect(
			createAccount(auth, { email: 'b@example.test', name: 'B', password: 'short' })
		).rejects.toThrow(/12/);
	});

	it('does not let suspended users sign in', async () => {
		db.update(users).set({ status: 'suspended' }).where(eq(users.email, 'ada@example.test')).run();
		expect((await signIn('ada@example.test')).ok).toBe(false);
	});

	it('sets a new password and ends existing sessions', async () => {
		const response = await signIn('ada@example.test');
		const cookie = response.headers.get('set-cookie')!.split(';')[0]!;
		await setPassword(auth, db, 'ada@example.test', 'a brand new password');
		expect(await auth.api.getSession({ headers: new Headers({ cookie }) })).toBeNull();
		expect((await signIn('ada@example.test')).ok).toBe(false);
		expect((await signIn('ada@example.test', 'a brand new password')).ok).toBe(true);
	});

	it('repairs a user whose password account is missing', async () => {
		// As left by an account creation cut short between its two writes.
		db.delete(accounts).run();
		expect((await signIn('ada@example.test')).ok).toBe(false);

		await setPassword(auth, db, 'ada@example.test', 'a repaired password');
		expect((await signIn('ada@example.test', 'a repaired password')).ok).toBe(true);
		expect(db.select().from(accounts).all()).toHaveLength(1);
	});
});

describe('sign-up endpoint', () => {
	it('is off whatever the registration mode: accounts come from the registration form', async () => {
		setRegistrationMode(db, 'open');
		const response = await auth.api.signUpEmail({
			body: { email: 'new@example.test', name: 'New', password, role: 'admin' } as never,
			asResponse: true
		});
		expect(response.ok).toBe(false);
		expect(db.select().from(users).all()).toHaveLength(1);
	});
});

describe('email verification', () => {
	it('activates a pending account when its email is confirmed', async () => {
		const sent: Email[] = [];
		const withMail = createAuth({ db, env: {}, sendEmail: async (email) => void sent.push(email) });
		setRegistrationMode(db, 'open');
		const account = await registerAccount(withMail, db, {
			name: 'Bo',
			email: 'bo@example.test',
			password
		});
		expect(account.verified).toBe(false);
		expect((await signIn('bo@example.test')).ok).toBe(false);

		await withMail.api.sendVerificationEmail({
			body: { email: 'bo@example.test', callbackURL: '/login?verified=1' }
		});
		expect(sent).toHaveLength(1);
		expect(sent[0]!.subject).toMatch(/Confirm/);
		const link = sent[0]!.text.match(/https?:\/\/\S+/)![0];
		const callback = await withMail.handler(new Request(link));
		expect(callback.status).toBeLessThan(400);

		expect(
			db
				.select({ status: users.status, verified: users.emailVerified })
				.from(users)
				.where(eq(users.email, 'bo@example.test'))
				.get()
		).toEqual({ status: 'active', verified: true });
		expect((await signIn('bo@example.test')).ok).toBe(true);
	});
});

describe('client address', () => {
	it('reads the header in ADDRESS_HEADER, like adapter-node, and x-real-ip by default', () => {
		expect(addressHeader({})).toBe('x-real-ip');
		expect(addressHeader({ ADDRESS_HEADER: ' ' })).toBe('x-real-ip');
		expect(addressHeader({ ADDRESS_HEADER: 'CF-Connecting-IP' })).toBe('cf-connecting-ip');
		const behindCloudflare = createAuth({ db, env: { ADDRESS_HEADER: 'cf-connecting-ip' } });
		expect(behindCloudflare.options.advanced?.ipAddress?.ipAddressHeaders).toEqual([
			'cf-connecting-ip'
		]);
		expect(auth.options.advanced?.ipAddress?.ipAddressHeaders).toEqual(['x-real-ip']);
	});

	// The e2e sign-ins rely on this too: each sends an address of its own (SI-592).
	it('limits direct sign-ins to 5 a minute per address', async () => {
		const attempt = (address: string) =>
			auth.handler(
				new Request(`${auth.options.baseURL}/api/auth/sign-in/email`, {
					method: 'POST',
					headers: { 'content-type': 'application/json', 'x-real-ip': address },
					body: JSON.stringify({ email: 'ada@example.test', password: 'wrong password!' })
				})
			);
		for (let i = 0; i < 5; i++) expect((await attempt('10.0.0.1')).status).toBe(401);
		expect((await attempt('10.0.0.1')).status).toBe(429);
		expect((await attempt('10.0.0.2')).status).toBe(401);
	});
});

describe('settings', () => {
	it('requires a secret and URL in production', () => {
		expect(() => authSettings({ env: { NODE_ENV: 'production' } })).toThrow(/SECRET/);
		expect(() =>
			authSettings({ env: { NODE_ENV: 'production', BETTER_AUTH_SECRET: 'x'.repeat(32) } })
		).toThrow(/URL/);
		expect(
			authSettings({
				env: {
					NODE_ENV: 'production',
					BETTER_AUTH_SECRET: 'x'.repeat(32),
					ORIGIN: 'https://h.test'
				}
			})
		).toMatchObject({ baseURL: 'https://h.test' });
	});
});

describe('password reset', () => {
	it('sends a link that leads to the reset page and sets the new password', async () => {
		const links: string[] = [];
		const withMail = createAuth({
			db,
			env: {},
			sendEmail: async (email) => void links.push(email.text.match(/https?:\/\/\S+/)![0])
		});
		await withMail.api.requestPasswordReset({
			body: { email: 'ada@example.test', redirectTo: '/reset-password' }
		});
		await withMail.api.requestPasswordReset({
			body: { email: 'nobody@example.test', redirectTo: '/reset-password' }
		});
		expect(links).toHaveLength(1);

		const callback = await withMail.handler(new Request(links[0]!));
		const location = new URL(callback.headers.get('location')!, 'http://localhost:5173');
		expect(location.pathname).toBe('/reset-password');
		const token = location.searchParams.get('token')!;

		await withMail.api.resetPassword({ body: { token, newPassword: 'a fresh new password' } });
		expect((await signIn('ada@example.test', 'a fresh new password')).ok).toBe(true);
		await expect(
			withMail.api.resetPassword({ body: { token, newPassword: 'reusing the old link' } })
		).rejects.toThrow();
	});
});
