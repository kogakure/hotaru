// Changing your password in Settings → Account, and resetting a forgotten one by email (SI-579).
// Each test makes its own account, so the shared e2e user's password never changes.
import { expect, test, type APIRequestContext } from '@playwright/test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { E2E_OUTBOX } from '../playwright.config.ts';
import { hydrated } from './hydrated.ts';
import { run } from './run.ts';
import { signIn } from './sign-in.ts';
import { userCli } from './user-cli.ts';

const oldPassword = 'e2e password long enough';
const newPassword = 'a brand new e2e password';
const changer = { email: `changer-${run}@example.test`, name: `Changer ${run}` };
const forgetful = { email: `forgetful-${run}@example.test`, name: `Forgetful ${run}` };

test.beforeAll(async () => {
	for (const user of [changer, forgetful])
		await userCli(['create', '--email', user.email, '--name', user.name], oldPassword + '\n');
});

/** Whether a sign-in with this password works: waits out the shared sign-in limit (429). */
async function signsIn(request: APIRequestContext, email: string, password: string) {
	for (let attempt = 1; ; attempt++) {
		const res = await request.post('/api/auth/sign-in/email', { data: { email, password } });
		if (res.status() === 429 && attempt < 4) {
			const seconds = Number(res.headers()['x-retry-after'] ?? res.headers()['retry-after']);
			await new Promise((done) =>
				setTimeout(done, (Number.isFinite(seconds) ? seconds + 1 : 20) * 1000)
			);
			continue;
		}
		expect([200, 401]).toContain(res.status());
		return res.ok();
	}
}

test('a user changes their password; other sessions end, this one goes on', async ({
	page,
	browser
}) => {
	test.setTimeout(240_000);
	await signIn(page.request, changer.email, oldPassword);
	const other = await browser.newContext();
	await signIn(other.request, changer.email, oldPassword);
	expect((await other.request.get('/api/v1/me')).ok()).toBe(true);

	await page.goto('/settings/account');
	await hydrated(page);
	const current = page.getByLabel('Current password');
	const fresh = page.getByLabel('New password', { exact: true });
	const confirm = page.getByLabel('Confirm new password');
	const change = page.getByRole('button', { name: 'Change password' });

	// The confirmation must match, and the current password must be right.
	await current.fill(oldPassword);
	await fresh.fill(newPassword);
	await confirm.fill(`${newPassword} typo`);
	await change.click();
	await expect(page.getByRole('alert')).toHaveText('The new passwords don’t match.');

	await current.fill('not the current password');
	await confirm.fill(newPassword);
	await change.click();
	await expect(page.getByRole('alert')).toHaveText('That password isn’t right.');

	await current.fill(oldPassword);
	await change.click();
	await expect(page.getByRole('status')).toContainText('Password changed.');
	await expect(current).toHaveValue('');

	// This browser stays logged in; the other session is gone.
	await page.reload();
	await expect(page).toHaveURL(/\/settings\/account$/);
	expect((await page.request.get('/api/v1/me')).ok()).toBe(true);
	expect((await other.request.get('/api/v1/me')).status()).toBe(401);
	await other.close();

	const later = await browser.newContext();
	expect(await signsIn(later.request, changer.email, oldPassword)).toBe(false);
	expect(await signsIn(later.request, changer.email, newPassword)).toBe(true);
	await later.close();
});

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
			subject: string;
			text: string;
		};
		if (email.to === to && email.subject === 'Reset your Hotaru password')
			return /https?:\/\/\S+/.exec(email.text)?.[0];
	}
	return undefined;
}

test('a forgotten password is reset through the emailed link', async ({ page, browser }) => {
	test.setTimeout(240_000);
	await page.goto('/forgot-password');
	await page.getByLabel('Email').fill(forgetful.email);
	await page.getByRole('button', { name: 'Send reset link' }).click();

	await expect.poll(() => linkInOutbox(forgetful.email)).toBeTruthy();
	await page.goto(linkInOutbox(forgetful.email)!);
	await expect(page).toHaveURL(/\/reset-password\?token=/);
	await page.locator('input[name="password"]').fill(newPassword);
	await page.getByRole('button', { name: 'Set password' }).click();
	await expect(page).toHaveURL(/\/login\?reset/);

	const fresh = await browser.newContext();
	expect(await signsIn(fresh.request, forgetful.email, oldPassword)).toBe(false);
	expect(await signsIn(fresh.request, forgetful.email, newPassword)).toBe(true);
	await fresh.close();
});
