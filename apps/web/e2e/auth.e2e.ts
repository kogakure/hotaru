import { expect, test, type Page } from '@playwright/test';
import { createClient, HotaruApiError } from '@hotaru/sdk';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';

const password = 'e2e password long enough';
const user = { email: `e2e-${run}@example.test`, username: `e2e${run}` };

test.beforeAll(async () => {
	await userCli(
		['create', '--email', user.email, '--name', 'E2E', '--username', user.username],
		password + '\n'
	);
});

async function logIn(page: Page, identifier: string, pw = password) {
	await page.getByLabel('Email or username').fill(identifier);
	await page.getByLabel('Password').fill(pw);
	await page.getByRole('button', { name: 'Log in' }).click();
}

test('pages need a login and are not indexed', async ({ page }) => {
	const response = await page.goto('/settings/tokens');
	await expect(page).toHaveURL(/\/login\?redirectTo=%2Fsettings%2Ftokens$/);
	expect(response?.headers()['x-robots-tag']).toBe('noindex, nofollow');

	await logIn(page, user.email, 'wrong password, sorry');
	await expect(page.getByRole('alert')).toHaveText('Wrong email, username or password.');

	await logIn(page, user.username);
	await expect(page).toHaveURL('/settings/tokens');
	await expect(page.getByRole('heading', { level: 1, name: 'API tokens' })).toBeVisible();

	await page.getByRole('button', { name: /Log out/ }).click();
	await expect(page).toHaveURL('/login');
	await page.goto('/');
	await expect(page).toHaveURL(/\/login/);
});

test('the login redirect is not indexed either', async ({ request }) => {
	const response = await request.get('/', { maxRedirects: 0 });
	expect(response.status()).toBe(303);
	expect(response.headers()['location']).toBe('/login?redirectTo=%2F');
	expect(response.headers()['x-robots-tag']).toBe('noindex, nofollow');
});

test('API endpoints need a token or session', async ({ baseURL, request }) => {
	expect((await request.get('/api/v1/me')).status()).toBe(401);
	await expect(createClient({ baseUrl: baseURL!, token: 'hotaru_wrong' }).me()).rejects.toThrow(
		HotaruApiError
	);
	// Unknown API paths don't reveal whether they exist.
	expect((await request.get('/api/v1/nothing-here')).status()).toBe(401);
});

test('a token created in the app works for API calls', async ({ page, baseURL, request }) => {
	await page.goto('/login');
	await logIn(page, user.email);
	await page.goto('/settings/tokens');
	await page.getByLabel('Name').fill('E2E read');
	await page.getByRole('button', { name: 'Create token' }).click();
	const token = await page.getByLabel('New token').inputValue();
	expect(token).toMatch(/^hotaru_/);

	const me = await createClient({ baseUrl: baseURL!, token }).me();
	expect(me).toMatchObject({
		user: { email: user.email, username: user.username, role: 'user' },
		auth: { method: 'token', scope: 'read' }
	});

	const write = await request.post('/api/v1/me', { headers: { authorization: `Bearer ${token}` } });
	expect(write.status()).toBe(403);

	await page.getByRole('button', { name: 'Revoke', exact: true }).click();
	await page.getByRole('dialog').getByRole('button', { name: 'Revoke token' }).click();
	await expect(page.getByText('No tokens yet.')).toBeVisible();
	await expect(createClient({ baseUrl: baseURL!, token }).me()).rejects.toMatchObject({
		status: 401
	});
});

test('health stays public', async ({ baseURL }) => {
	const health = await createClient({ baseUrl: baseURL! }).health();
	expect(health.status).toBe('ok');
});
