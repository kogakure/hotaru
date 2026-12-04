import { expect, test } from '@playwright/test';
import { createClient, HotaruApiError } from '@hotaru/sdk';
import { readFile } from 'node:fs/promises';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';

const password = 'e2e password long enough';
const user = { email: `opml-${run}@example.test`, username: `opml${run}` };
let token: string;

test.beforeAll(async () => {
	await userCli(
		['create', '--email', user.email, '--name', 'OPML', '--username', user.username],
		password + '\n'
	);
	const output = await userCli(['token', '--email', user.email, '--name', 'E2E write', '--write']);
	token = output.trim().split('\n').at(-1)!;
});

// Feeds on a private address: the fetcher refuses them at once, so the first fetch fails fast.
const opml = (...feeds: Array<[folder: string, title: string, path: string]>) =>
	`<?xml version="1.0"?><opml version="1.0"><head><title>Test</title></head><body>${feeds
		.map(
			([folder, title, path]) =>
				`<outline text="${folder}"><outline text="${title}" type="rss" xmlUrl="http://127.0.0.1:9${path}"/></outline>`
		)
		.join('')}<outline text="Broken" type="rss" xmlUrl="ftp://example.com/feed"/></body></opml>`;

test('import an OPML file in the app, watch the first fetch, export it again', async ({ page }) => {
	await page.goto('/login');
	await page.getByLabel('Email or username').fill(user.username);
	await page.getByLabel('Password').fill(password);
	await page.getByRole('button', { name: 'Log in' }).click();
	await page
		.getByRole('navigation', { name: 'Main' })
		.getByRole('link', { name: 'Settings', exact: true })
		.first()
		.click();
	await page
		.getByRole('main')
		.getByRole('link', { name: /Import and export/ })
		.click();
	await expect(page.getByRole('heading', { level: 1, name: 'Import and export' })).toBeVisible();

	await page.getByLabel('OPML or CSV file').setInputFiles({
		name: 'inoreader.opml',
		mimeType: 'text/x-opml',
		buffer: Buffer.from(
			opml(
				['News', 'Daily Paper', '/daily'],
				['Tech', 'Daily Paper', '/daily'],
				['Tech', 'Blog', '/blog']
			)
		)
	});
	await page.getByRole('button', { name: 'Import' }).click();

	await expect(page).toHaveURL(/\?job=/);
	const result = page.getByRole('region', { name: /Import/ });
	await expect(result.getByRole('heading', { level: 2 })).toHaveText(
		'Import finished: inoreader.opml'
	);
	await expect(result.locator('dd').nth(0)).toHaveText('2');
	await expect(result.locator('dd').nth(1)).toHaveText('2');
	await expect(result.locator('dd').nth(3)).toHaveText('1');
	await expect(result.getByText('2 of 2 feeds fetched')).toBeVisible();
	await expect(result.getByText('0 OK, 2 failed, 0 new items.')).toBeVisible();

	const download = page.waitForEvent('download');
	await page.getByRole('link', { name: 'Download OPML' }).click();
	const file = await readFile(await (await download).path(), 'utf8');
	expect((await download).suggestedFilename()).toMatch(
		/^hotaru-subscriptions-\d{4}-\d{2}-\d{2}\.opml$/
	);
	expect(file).toContain('<outline text="Tech" title="Tech">');
	expect(file).toContain('xmlUrl="http://127.0.0.1:9/daily"');

	await page.getByLabel('OPML or CSV file').setInputFiles({
		name: 'broken.opml',
		mimeType: 'text/plain',
		buffer: Buffer.from('not an opml file')
	});
	await page.getByRole('button', { name: 'Import' }).click();
	await expect(page.getByRole('alert')).toHaveText('This file is not an OPML file.');
});

test('import and export through the API', async ({ baseURL, request }) => {
	const client = createClient({ baseUrl: baseURL!, token });
	const job = await client.importOpml(opml(['API', 'Via API', '/api-feed']), {
		fetch: false,
		fileName: 'from-the-cli.opml'
	});
	expect(job).toMatchObject({
		fileName: 'from-the-cli.opml',
		status: 'done',
		added: 1,
		invalid: [{ reason: 'Not an http(s) URL' }]
	});
	await expect(client.importJob(job.id)).resolves.toMatchObject({ id: job.id, added: 1 });
	expect(await client.exportOpml()).toContain('xmlUrl="http://127.0.0.1:9/api-feed"');

	await expect(client.importOpml('<html></html>')).rejects.toMatchObject({ status: 400 });
	await expect(client.importJob('nope')).rejects.toBeInstanceOf(HotaruApiError);

	// Importing needs a session or a write token.
	expect((await request.post('/api/v1/opml', { data: '<opml/>' })).status()).toBe(401);
});
