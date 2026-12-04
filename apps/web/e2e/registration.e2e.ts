// Registration (off, by invite, open with email confirmation) and a reader's own OpenRouter key
// (SI-564). The registration mode belongs to the whole instance, so every test that depends on it
// is in this file, and the file runs its tests one after another.
import { expect, test } from '@playwright/test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { E2E_OPENROUTER_PORT, E2E_OUTBOX } from '../playwright.config.ts';
import { hydrated } from './hydrated.ts';
import { run } from './run.ts';
import { signIn } from './sign-in.ts';
import { userCli } from './user-cli.ts';

const password = 'e2e password long enough';
const admin = { email: `reg-admin-${run}@example.test`, name: `Reg Admin ${run}` };
const reader = { email: `byok-${run}@example.test`, name: `Byok ${run}` };
const invited = { email: `invited-${run}@example.test`, name: `Invited ${run}` };
const newcomer = { email: `newcomer-${run}@example.test`, name: `Newcomer ${run}` };
const broke = { email: `broke-${run}@example.test`, name: `Broke ${run}` };

test.describe.configure({ mode: 'serial' });

/** The newest link in the emails the app wrote to the outbox for `to`. */
function linkInOutbox(to: string): string | undefined {
	let files: string[];
	try {
		files = readdirSync(E2E_OUTBOX).sort();
	} catch {
		return undefined;
	}
	for (const file of files.reverse()) {
		const email = JSON.parse(readFileSync(join(E2E_OUTBOX, file), 'utf8')) as {
			to: string;
			text: string;
		};
		if (email.to === to) return /https?:\/\/\S+/.exec(email.text)?.[0];
	}
	return undefined;
}

/** How many emails the app wrote to the outbox for `to`. */
function emailsInOutbox(to: string): number {
	let files: string[];
	try {
		files = readdirSync(E2E_OUTBOX);
	} catch {
		return 0;
	}
	return files.filter(
		(file) => (JSON.parse(readFileSync(join(E2E_OUTBOX, file), 'utf8')) as { to: string }).to === to
	).length;
}

test.beforeAll(async () => {
	await userCli(
		['create', '--email', admin.email, '--name', admin.name, '--admin'],
		password + '\n'
	);
	for (const user of [reader, broke])
		await userCli(['create', '--email', user.email, '--name', user.name], password + '\n');
});

test('registration does not exist while it is off', async ({ request }) => {
	expect((await request.get('/register')).status()).toBe(404);
	const signUp = await request.post('/api/auth/sign-up/email', {
		data: { email: 'x@example.test', name: 'X', password }
	});
	expect(signUp.ok()).toBe(false);
});

test('an admin invites someone, who registers with the link once', async ({ page, browser }) => {
	await signIn(page.request, admin.email, password);
	await page.goto('/settings/accounts');
	await hydrated(page);
	await page.getByRole('radio', { name: /Invite only/ }).check();
	await expect(page.getByRole('radio', { name: /Invite only/ })).toBeChecked();

	await page.getByLabel(/^Email/).fill(invited.email);
	await page.getByRole('button', { name: 'Make invite link' }).click();
	const link = await page.getByRole('textbox', { name: 'Invite link' }).inputValue();
	expect(link).toMatch(/\/register\?invite=/);
	// An invite for an address is emailed there (SI-575): here into the tests' outbox.
	await expect(page.getByText(`Emailed the invite to ${invited.email}`)).toBeVisible();
	expect(linkInOutbox(invited.email)).toBe(link);
	const row = page.getByRole('row').filter({ hasText: invited.email });
	await expect(row).toContainText('Open');

	// The invited person, in a browser of their own.
	const guest = await browser.newContext();
	const them = await guest.newPage();
	// Invite only: without an invite there is no registration page.
	expect((await them.request.get('/register')).status()).toBe(404);
	await them.goto(new URL(link).pathname + new URL(link).search);
	await expect(them.getByText('You were invited to Hotaru.')).toBeVisible();
	await expect(them.getByLabel('Email')).toHaveValue(invited.email);
	await them.getByLabel('Name', { exact: true }).fill(invited.name);
	await them.getByLabel(/^Password/).fill(password);
	await them.getByRole('button', { name: 'Create account' }).click();
	// An invite for their address confirms it: they're in at once.
	await expect(them.getByRole('heading', { level: 1, name: 'Stream' })).toBeVisible();
	expect((await (await them.request.get('/api/v1/me')).json()).user.email).toBe(invited.email);

	// The link works once.
	const again = await browser.newContext();
	expect((await again.request.get(link)).status()).toBe(404);
	await again.close();
	await guest.close();

	await page.reload();
	// The invite is used, and the new account is in the list.
	await expect(page.getByRole('row').filter({ hasText: `Used: ${invited.name}` })).toContainText(
		invited.email
	);
	await expect(page.getByRole('row').filter({ hasText: invited.name })).toHaveCount(2);

	// Revoking an unused invite.
	await page.getByLabel(/^Email/).fill('');
	await page.getByRole('button', { name: 'Make invite link' }).click();
	// An invite for anyone isn't emailed: the admin passes the link on.
	await expect(page.getByText('Pass this link on.')).toBeVisible();
	const unused = await page.getByRole('textbox', { name: 'Invite link' }).inputValue();
	await page
		.getByRole('row')
		.filter({ hasText: 'Anyone with the link' })
		.first()
		.getByRole('button', { name: 'Revoke' })
		.click();
	await expect(
		page.getByRole('row').filter({ hasText: 'Anyone with the link' }).first()
	).toContainText('Revoked');
	const stranger = await browser.newContext();
	expect((await stranger.request.get(unused)).status()).toBe(404);
	await stranger.close();
});

test('with open registration, anyone registers and confirms their email first', async ({
	page,
	browser
}) => {
	await signIn(page.request, admin.email, password);
	const opened = await page.request.put('/api/v1/admin/registration', { data: { mode: 'open' } });
	expect(opened.ok()).toBe(true);

	const guest = await browser.newContext();
	const them = await guest.newPage();
	// Better Auth's own sign-up endpoint stays off: only the form makes accounts.
	const direct = await them.request.post('/api/auth/sign-up/email', {
		data: { email: `direct-${run}@example.test`, name: 'Direct', password }
	});
	expect(direct.ok()).toBe(false);

	await them.goto('/login');
	await them.getByRole('link', { name: 'Create an account' }).click();
	await them.getByLabel('Name', { exact: true }).fill(newcomer.name);
	await them.getByLabel('Email').fill(newcomer.email);
	await them.getByLabel(/^Password/).fill(password);
	await them.getByRole('button', { name: 'Create account' }).click();
	await expect(them.getByRole('status')).toContainText(`We sent a link to ${newcomer.email}`);
	const first = linkInOutbox(newcomer.email);
	expect(first).toMatch(/verify-email\?token=/);

	// Not confirmed yet: logging in sends a new link instead.
	await them.goto('/login');
	await them.getByLabel('Email or username').fill(newcomer.email);
	await them.getByLabel('Password').fill(password);
	await them.getByRole('button', { name: 'Log in' }).click();
	await expect(them.getByRole('alert')).toContainText('Confirm your email first');
	// A second email: its link can equal the first, when both were made in the same second.
	await expect.poll(() => emailsInOutbox(newcomer.email)).toBe(2);

	const link = new URL(linkInOutbox(newcomer.email)!);
	await them.goto(link.pathname + link.search);
	await expect(them).toHaveURL(/\/login\?verified=1/);
	await expect(them.getByRole('status')).toContainText('Your email is confirmed');
	await them.getByLabel('Email or username').fill(newcomer.email);
	await them.getByLabel('Password').fill(password);
	await them.getByRole('button', { name: 'Log in' }).click();
	await expect(them.getByRole('heading', { level: 1, name: 'Stream' })).toBeVisible();
	await guest.close();

	await page.request.put('/api/v1/admin/registration', { data: { mode: 'off' } });
});

test.afterAll(async ({ request }) => {
	await signIn(request, admin.email, password);
	await request.put('/api/v1/admin/registration', { data: { mode: 'off' } });
});

test('a reader without a key of their own has AI off, and is shown where to add one (SI-578)', async ({
	page
}) => {
	await signIn(page.request, reader.email, password);
	await page.goto('/');
	await hydrated(page);
	const toggle = page.getByRole('button', { name: 'Agent', exact: true });
	if ((await toggle.getAttribute('aria-pressed')) !== 'true') await toggle.click();
	const panel = page.getByRole('region', { name: 'Agent' });
	await expect(panel.getByRole('note')).toContainText('The agent is off.');
	await expect(panel.getByLabel('Message to the agent')).toHaveCount(0);

	// The server refuses every AI call, whatever the app shows: nothing reaches OpenRouter.
	const said = `no key ${run}`;
	const refused = [
		await page.request.post('/api/v1/chat', { data: { text: said } }),
		await page.request.post('/api/v1/topics/group', { data: { ifDue: false } }),
		await page.request.post('/api/v1/sources/recipe', { data: { url: 'https://example.test/' } }),
		await page.request.post('/api/v1/checks/preview', {
			data: { name: 'Sponsored', icon: 'scale', type: 'yesno', question: 'Is this sponsored?' }
		})
	];
	for (const response of refused) {
		expect(response.status()).toBe(403);
		expect(await response.json()).toMatchObject({ error: 'no_key' });
	}
	// Topics opened by themselves just don't group.
	const due = await page.request.post('/api/v1/topics/group', { data: { ifDue: true } });
	expect(due.status()).toBe(200);
	expect((await due.json()).grouped).toBe(false);
	const calls = (await (
		await fetch(`http://127.0.0.1:${E2E_OPENROUTER_PORT}/e2e/chat-keys`)
	).json()) as { said: string }[];
	expect(calls.some((call) => call.said.includes(said))).toBe(false);

	await panel.getByRole('link', { name: 'Add your own key under Settings → Costs' }).click();
	await expect(page).toHaveURL(/\/settings\/costs#own-key$/);
	await expect(page.getByRole('main').getByRole('status')).toContainText(
		'AI features are off for you'
	);
});

test('a reader’s chat goes out with their own OpenRouter key', async ({ page }) => {
	const key = `sk-or-e2e-${run}-own-key-9z9z`;
	await signIn(page.request, reader.email, password);
	await page.goto('/settings/costs');
	await hydrated(page);

	await page.getByLabel('OpenRouter API key').fill('sk-or-not-accepted-by-the-fake');
	await page.getByRole('button', { name: 'Save key' }).click();
	await expect(page.getByRole('alert')).toContainText('doesn’t accept');

	await page.getByLabel('OpenRouter API key').fill(key);
	await page.getByRole('button', { name: 'Save key' }).click();
	await expect(page.getByText('ending in')).toContainText('…9z9z');
	// The key itself never comes back.
	expect(await page.content()).not.toContain(key);
	const status = await (await page.request.get('/api/v1/me/model-key')).text();
	expect(status).not.toContain(key);
	expect(JSON.parse(status)).toMatchObject({ set: true, hint: '9z9z' });

	const said = `own key ${run}`;
	expect((await page.request.post('/api/v1/chat', { data: { text: said } })).status()).toBe(202);
	await expect
		.poll(async () => {
			const calls = (await (
				await fetch(`http://127.0.0.1:${E2E_OPENROUTER_PORT}/e2e/chat-keys`)
			).json()) as { said: string; key: string }[];
			return calls.find((call) => call.said.includes(said))?.key;
		})
		.toBe(key);

	// Removed, the chat is off again: only admins may use the instance's key (SI-578).
	await page.getByRole('button', { name: 'Remove key' }).click();
	await expect(page.getByLabel('OpenRouter API key')).toBeVisible();
	expect((await (await page.request.get('/api/v1/me/model-key')).json()).set).toBe(false);
	const off = await page.request.post('/api/v1/chat', { data: { text: `after ${said}` } });
	expect(off.status()).toBe(403);
});

test('a refused own key shows in the chat and on Settings → Costs (SI-576)', async ({ page }) => {
	await signIn(page.request, broke.email, password);
	// The fake accepts the key when it's set, then refuses calls with it: out of credit.
	const set = await page.request.put('/api/v1/me/model-key', {
		data: { key: `sk-or-e2e-${run}-broke-key-0000` }
	});
	expect(set.ok()).toBe(true);

	await page.goto('/');
	await hydrated(page);
	const toggle = page.getByRole('button', { name: 'Agent', exact: true });
	if ((await toggle.getAttribute('aria-pressed')) !== 'true') await toggle.click();
	const panel = page.getByRole('region', { name: 'Agent' });
	await panel.getByLabel('Message to the agent').fill('Am I paying?');
	await panel.getByLabel('Message to the agent').press('Enter');
	const refused = panel.getByRole('alert');
	await expect(refused).toContainText('Your OpenRouter key has run out of credit.');
	await expect(refused).toContainText('Replace or remove it under Settings → Costs.');
	expect((await (await page.request.get('/api/v1/chat')).json()).keyRefused).toBe(true);

	await refused.getByRole('link', { name: 'Open Settings → Costs' }).click();
	await expect(page).toHaveURL(/\/settings\/costs$/);
	// The chat panel stays open beside the page, with its own alert: this is the page's.
	await expect(
		page.getByRole('alert').filter({ hasText: 'Your own OpenRouter key doesn’t work' })
	).toBeVisible();
	await expect(
		page.getByRole('main').getByText('Your OpenRouter key has run out of credit.')
	).toBeVisible();
	expect((await (await page.request.get('/api/v1/me/model-key')).json()).error).toMatch(
		/run out of credit/
	);

	// Removing the key ends it: no call goes out with it any more.
	await hydrated(page);
	await page.getByRole('button', { name: 'Remove key' }).click();
	await expect(page.getByLabel('OpenRouter API key')).toBeVisible();
	await expect(page.getByText('Your own OpenRouter key doesn’t work')).toHaveCount(0);
});
