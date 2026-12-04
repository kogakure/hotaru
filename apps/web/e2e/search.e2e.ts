import { expect, test, type Page } from '@playwright/test';
import { addItems, openDatabase, subscribe, type NewItem, setPipelineStages } from '@hotaru/core';
import { createClient, HotaruApiError, type HotaruClient } from '@hotaru/sdk';
import { E2E_DATABASE_PATH } from '../playwright.config.ts';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';

const password = 'e2e password long enough';
const user = { email: `search-${run}@example.test`, username: `sea${run}` };
let client: HotaruClient;

const item = (n: number, title: string, content: string, daysAgo = n): NewItem => ({
	guid: `${run}-${n}`,
	url: `https://search.example.test/${run}/${n}`,
	title,
	content,
	publishedAt: new Date(Date.now() - daysAgo * 86_400_000)
});

test.beforeAll(async ({ baseURL }) => {
	await userCli(
		['create', '--email', user.email, '--name', 'Search', '--username', user.username],
		password + '\n'
	);
	const token = (await userCli(['token', '--email', user.email, '--name', 'E2E write', '--write']))
		.trim()
		.split('\n')
		.at(-1)!;
	client = createClient({ baseUrl: baseURL!, token });
	const { user: me } = await client.me();
	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	try {
		// The gate (SI-539) would filter out items this short; this test isn't about it.
		setPipelineStages(db, me.id, { gate: false });
		const { source } = subscribe(db, me.id, {
			type: 'rss',
			url: `https://search.example.test/${run}/feed`,
			title: 'Search test feed'
		});
		addItems(db, source.id, [
			item(1, 'Fireflies at dusk', '<p>A field guide to <b>glowing</b> beetles.</p>'),
			item(2, 'Lanterns of Kyoto', '<p>Paper lanterns and fireflies along the river.</p>'),
			item(3, 'Unrelated', '<p>Nothing to see here.</p>', 400)
		]);
	} finally {
		sqlite.close();
	}
});

async function logIn(page: Page) {
	await page.goto('/login');
	await page.getByLabel('Email or username').fill(user.username);
	await page.getByLabel('Password').fill(password);
	await page.getByRole('button', { name: 'Log in' }).click();
	await expect(page.getByRole('heading', { level: 1, name: 'Stream' })).toBeVisible();
}

const results = (page: Page) =>
	page.getByRole('list', { name: 'Search results' }).getByRole('article');

test('search finds items as you type, highlights hits and keeps the search in the URL', async ({
	page
}) => {
	await logIn(page);
	// "/" opens the search from anywhere, with the field focused.
	// (Retried: the server-rendered stream shows before the shortcuts are hydrated.)
	await expect(async () => {
		await page.keyboard.press('/');
		await expect(page.getByRole('heading', { level: 1, name: 'Search' })).toBeVisible({
			timeout: 1000
		});
	}).toPass();
	const field = page.getByRole('searchbox', { name: 'Search for' });
	await expect(field).toBeFocused();

	// The last word matches as a prefix while typing.
	await field.pressSequentially('firefl');
	await expect(results(page)).toHaveCount(2);
	await expect(page).toHaveURL(/[?&]q=firefl/);
	// The title hit ranks first and is highlighted; the other shows a snippet with the hit.
	await expect(results(page).first().locator('h2 mark')).toHaveText('Fireflies');
	await expect(results(page).nth(1).locator('.snippet mark')).toHaveText('fireflies');

	// Filters narrow the results; the URL keeps them.
	await page.getByLabel('Order').selectOption('newest');
	await expect(results(page).first()).toContainText('Fireflies at dusk');
	await page.getByLabel('State').selectOption('starred');
	await expect(page.getByRole('heading', { name: /Nothing found/ })).toBeVisible();
	await page.getByRole('button', { name: 'Clear filters' }).click();
	await expect(results(page)).toHaveCount(2);

	// A result opens the item; Escape returns to the same search.
	await results(page).first().getByRole('link').click();
	await expect(page.getByRole('heading', { level: 1, name: 'Fireflies at dusk' })).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(page).toHaveURL(/\/search\?.*q=firefl/);
	await expect(results(page)).toHaveCount(2);

	// A shared or reloaded URL runs the search again.
	await page.goto('/search?q=%22paper+lanterns%22');
	await expect(results(page)).toHaveCount(1);
	await expect(results(page).first()).toContainText('Lanterns of Kyoto');
});

test('the search API filters, pages and rejects an empty query', async () => {
	const all = await client.search({ q: 'fireflies', sort: 'newest', limit: 1 });
	expect(all.results.map((r) => r.title)).toEqual(['Fireflies at dusk']);
	expect(all.nextOffset).toBe(1);
	const next = await client.search({ q: 'fireflies', sort: 'newest', limit: 1, offset: 1 });
	expect(next.results.map((r) => r.title)).toEqual(['Lanterns of Kyoto']);

	const recent = await client.search({
		q: 'nothing',
		from: new Date(Date.now() - 30 * 86_400_000)
	});
	expect(recent.results).toEqual([]);
	expect((await client.search({ q: 'nothing' })).results.map((r) => r.title)).toEqual([
		'Unrelated'
	]);
	expect((await client.search({ q: 'glowing', type: 'video' })).results).toEqual([]);

	const error = await client.search({ q: '  ' }).catch((e: unknown) => e);
	expect(error).toBeInstanceOf(HotaruApiError);
	expect((error as HotaruApiError).status).toBe(400);
});
