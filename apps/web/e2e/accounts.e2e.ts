// Accounts on a shared instance (SI-563): a person's own Account page (usage, export, deleting
// it) and the admin's Accounts page (suspending, limits).
import { expect, test } from '@playwright/test';
import { hydrated } from './hydrated.ts';
import { run } from './run.ts';
import { signIn } from './sign-in.ts';
import { userCli } from './user-cli.ts';

const password = 'e2e password long enough';
const admin = { email: `admin-${run}@example.test`, name: `Admin ${run}` };
const reader = { email: `reader-${run}@example.test`, name: `Reader ${run}` };

test.beforeAll(async () => {
	await userCli(
		['create', '--email', admin.email, '--name', admin.name, '--admin'],
		password + '\n'
	);
	await userCli(['create', '--email', reader.email, '--name', reader.name], password + '\n');
});

test('an admin sees every account, sets its limits and suspends it', async ({ page }) => {
	await signIn(page.request, admin.email, password);
	await page.goto('/settings');
	await page.getByRole('link', { name: /^Accounts/ }).click();
	await expect(page.getByRole('heading', { level: 1, name: 'Accounts' })).toBeVisible();
	// A click before hydration opens no dialog (the link may have loaded the page in full).
	await hydrated(page);

	const row = page.getByRole('row').filter({ hasText: reader.email });
	await row.getByRole('button', { name: 'Limits…' }).click();
	const dialog = page.getByRole('dialog');
	await dialog.getByLabel(/^Sources/).fill('3');
	await dialog.getByRole('button', { name: 'Save limits' }).click();
	await expect(row).toContainText('/ 3');

	await row.getByRole('button', { name: 'Suspend' }).click();
	await expect(row).toContainText('Suspended');
	await row.getByRole('button', { name: 'Reactivate' }).click();
	await expect(row).not.toContainText('Suspended');
	// An admin can't suspend or delete their own account here.
	const own = page.getByRole('row').filter({ hasText: admin.email });
	await expect(own.getByRole('button', { name: 'Suspend' })).toHaveCount(0);
});

test('a reader sees their limits, downloads their data and deletes the account', async ({
	page
}) => {
	await signIn(page.request, reader.email, password);
	// Not an admin: no Accounts page.
	expect((await page.goto('/settings/accounts'))?.status()).toBe(404);
	expect((await page.request.get('/api/v1/admin/accounts')).status()).toBe(403);

	await page.goto('/settings/account');
	await expect(page.getByRole('heading', { level: 1, name: 'Account' })).toBeVisible();
	await expect(page.getByText('Highest monthly AI budget')).toBeVisible();

	const download = page.waitForEvent('download');
	await page.getByRole('button', { name: 'Download my data' }).click();
	expect((await download).suggestedFilename()).toMatch(/^hotaru-export-\d{4}-\d{2}-\d{2}\.json$/);

	await page.getByRole('button', { name: 'Delete account…' }).click();
	const dialog = page.getByRole('dialog');
	await dialog.getByLabel('Your password').fill('not my password');
	await dialog.getByRole('button', { name: 'Delete account' }).click();
	await expect(dialog.getByRole('alert')).toContainText('isn’t right');
	await dialog.getByLabel('Your password').fill(password);
	await dialog.getByRole('button', { name: 'Delete account' }).click();
	await expect(page).toHaveURL(/\/login/);
	expect((await page.request.get('/api/v1/me')).status()).toBe(401);
});
