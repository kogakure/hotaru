import { expect, test } from '@playwright/test';
import { openDatabase, schema, subscribe } from '@hotaru/core';
import { eq } from 'drizzle-orm';
import { createClient } from '@hotaru/sdk';
import { E2E_DATABASE_PATH } from '../playwright.config.ts';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';

const password = 'e2e password long enough';
const user = { email: `sources-${run}@example.test`, username: `src${run}` };
let token: string;

test.beforeAll(async () => {
	await userCli(
		['create', '--email', user.email, '--name', 'Sources', '--username', user.username, '--admin'],
		password + '\n'
	);
	token = (await userCli(['token', '--email', user.email, '--name', 'E2E write', '--write']))
		.trim()
		.split('\n')
		.at(-1)!;
});

// A feed on a private address: every fetch fails at once with "blocked".
const opml = `<opml version="2.0"><body><outline text="Blocked feed" type="rss" xmlUrl="http://127.0.0.1:9/feed-${run}"/></body></opml>`;

test('the sources page shows the schedule and refreshes a source on demand', async ({
	page,
	baseURL
}) => {
	const client = createClient({ baseUrl: baseURL!, token });
	await client.importOpml(opml, { fetch: false });

	await page.goto('/login');
	await page.getByLabel('Email or username').fill(user.username);
	await page.getByLabel('Password').fill(password);
	await page.getByRole('button', { name: 'Log in' }).click();
	await expect(page.getByRole('heading', { level: 1, name: 'Stream' })).toBeVisible();
	// Straight to the page: right after the login, the rail and the phone tab bar can both be
	// visible for a moment, with a "Sources" link each.
	await page.goto('/sources');
	await expect(page.getByRole('heading', { level: 1, name: 'Sources' })).toBeVisible();

	const row = page.getByRole('row', { name: /Blocked feed/ });
	await expect(row.getByRole('cell').nth(1)).toHaveText('OK');
	await expect(row.getByRole('cell').nth(3)).toHaveText('Now');

	await row.getByRole('button', { name: 'Refresh Blocked feed now' }).click();
	await expect(row.getByRole('status')).toHaveText('Failed: 127.0.0.1 is a private address');
	await page.reload();
	await expect(row.getByRole('cell').nth(1)).toHaveText('Failing');
	await expect(row.getByRole('cell').nth(4)).toHaveText('15 min');
	await expect(row.getByText('127.0.0.1 is a private address')).toBeVisible();
});

test('subscriptions and refresh through the API', async ({ baseURL, request }) => {
	const client = createClient({ baseUrl: baseURL!, token });
	const { subscriptions } = await client.subscriptions();
	const blocked = subscriptions.find((s) => s.title === 'Blocked feed')!;
	expect(blocked).toMatchObject({ status: 'failing', fetchIntervalSeconds: 900 });
	expect(blocked.nextFetchAt).not.toBeNull();

	await expect(client.refreshSource(blocked.sourceId)).resolves.toMatchObject({
		outcome: 'failed',
		error: { kind: 'blocked' }
	});
	await expect(client.refreshSource('not-a-source')).rejects.toMatchObject({ status: 404 });
	// Without a token or session. (A body-less POST is already stopped by the CSRF check.)
	expect(
		(await request.post(`/api/v1/sources/${blocked.sourceId}/refresh`, { data: {} })).status()
	).toBe(401);
});

async function logIn(page: import('@playwright/test').Page) {
	await page.goto('/login');
	await page.getByLabel('Email or username').fill(user.username);
	await page.getByLabel('Password').fill(password);
	await page.getByRole('button', { name: 'Log in' }).click();
	await page.waitForURL('/');
}

test('?edit= opens one source’s editor, for links from other clients (SI-570)', async ({
	page,
	baseURL
}) => {
	const { user: me } = await createClient({ baseUrl: baseURL!, token }).me();
	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	let id: string;
	try {
		id = subscribe(db, me.id, {
			type: 'rss',
			url: `https://linked.example.test/${run}/feed`,
			title: 'Linked feed'
		}).subscription.id;
	} finally {
		sqlite.close();
	}

	await logIn(page);
	await page.goto(`/sources?edit=${id}`);
	const editor = page.getByRole('form', { name: 'Edit Linked feed' });
	await expect(editor.getByLabel('Name')).toBeFocused();
	await expect(editor.getByLabel('Name')).toHaveValue('Linked feed');
});

test('adding a source explains what went wrong', async ({ page }) => {
	await logIn(page);
	await page.goto('/sources');
	const address = page.getByLabel('Site or feed address');

	await address.fill('hello');
	await page.getByRole('button', { name: 'Find feeds' }).click();
	await expect(page.getByRole('alert')).toHaveText('“hello” isn’t a web address.');
	await expect(address).toHaveAttribute('aria-invalid', 'true');

	await address.fill('http://127.0.0.1:9/blog');
	await page.getByRole('button', { name: 'Find feeds' }).click();
	await expect(page.getByRole('alert')).toContainText('That address points to a private network');
	// The address stays, so it can be corrected.
	await expect(address).toHaveValue('http://127.0.0.1:9/blog');
});

test('a source can be renamed, tagged, paused, filtered, sorted and unsubscribed', async ({
	page,
	baseURL
}) => {
	const { user: me } = await createClient({ baseUrl: baseURL!, token }).me();
	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	try {
		subscribe(db, me.id, {
			type: 'rss',
			url: `https://edit.example.test/${run}/feed`,
			title: 'Editable feed',
			tags: ['Old tag']
		});
	} finally {
		sqlite.close();
	}

	await logIn(page);
	await page.goto('/sources');
	const row = page.getByRole('row', { name: /Editable feed/ });
	await expect(row.getByText('Old tag')).toBeVisible();

	await row.getByRole('button', { name: 'Edit Editable feed' }).click();
	const editor = page.getByRole('form', { name: 'Edit Editable feed' });
	await expect(editor.getByLabel('Name')).toBeFocused();
	await editor.getByLabel('Name').fill('Renamed feed');
	// Tags: chips with suggestions from the user's tags.
	const tags = editor.getByRole('combobox', { name: 'Tags' });
	await tags.fill('old');
	await expect(editor.getByRole('option', { name: 'Old tag' })).toHaveCount(0); // already chosen
	await tags.fill('');
	await tags.press('Backspace');
	await expect(editor.getByRole('button', { name: 'Remove Old tag' })).toHaveCount(0);
	await tags.fill('OLD');
	await expect(editor.getByRole('option', { name: 'Old tag' })).toBeVisible();
	await tags.press('Escape');
	await expect(editor.getByRole('option')).toHaveCount(0);
	await expect(editor).toBeVisible();
	await tags.fill('Reading');
	await tags.press('Enter');
	await expect(editor.getByRole('button', { name: 'Remove Reading' })).toBeVisible();
	// Typed but not added yet: saving takes it too.
	await tags.fill('Tech');
	await editor.getByRole('switch', { name: /Paused/ }).check();
	// Weight (SI-538): five steps, neutral in the middle. The editor says where items come from.
	await expect(editor.getByText('RSS feed')).toBeVisible();
	const weight = editor.getByRole('slider', { name: 'Weight' });
	await expect(weight).toHaveAttribute('aria-valuetext', 'Neutral');
	await weight.press('ArrowRight');
	await expect(weight).toHaveAttribute('aria-valuetext', 'More');
	await editor.getByRole('button', { name: 'Save' }).click();

	const renamed = page.getByRole('row', { name: /Renamed feed/ });
	await expect(renamed.getByText('Paused')).toBeVisible();
	await expect(renamed.getByText('Weight: More')).toBeVisible();
	const client = createClient({ baseUrl: baseURL!, token });
	const saved = (await client.subscriptions()).subscriptions.find(
		(s) => s.title === 'Renamed feed'
	);
	expect(saved?.weight).toBe(1.5);
	await expect(renamed.getByText('Reading')).toBeVisible();
	await expect(renamed.getByText('Old tag')).toHaveCount(0);
	await expect(editor).toHaveCount(0);
	await expect(renamed.getByRole('button', { name: 'Edit Renamed feed' })).toBeFocused();

	// Filter by name, then by tag.
	await page.getByLabel('Filter').fill('renamed');
	await expect(page.getByRole('row', { name: /Blocked feed/ })).toHaveCount(0);
	await expect(renamed).toBeVisible();
	await page.getByLabel('Filter').fill('');
	await page.getByLabel('Show').selectOption('tag:Tech');
	await expect(page.getByText(/^1 of \d+ sources$/)).toBeVisible();
	await page.getByLabel('Show').selectOption('all');

	// Unsubscribe, through the confirmation.
	await renamed.getByRole('button', { name: 'Edit Renamed feed' }).click();
	await page.getByRole('button', { name: 'Unsubscribe…' }).click();
	const dialog = page.getByRole('dialog', { name: 'Unsubscribe from “Renamed feed”?' });
	await dialog.getByRole('button', { name: 'Unsubscribe' }).click();
	await expect(page.getByText('Unsubscribed from Renamed feed.')).toBeVisible();
	await expect(renamed).toHaveCount(0);
	// Its tags went with it.
	await expect(page.getByLabel('Show').locator('option', { hasText: 'Reading' })).toHaveCount(0);

	// The table sorts by each column, and remembers it on this device.
	const sortDb = openDatabase(E2E_DATABASE_PATH);
	try {
		for (const [name, status] of [
			['Alpha', 'ok'],
			['Beta', 'dead'],
			['Gamma', 'failing']
		] as const) {
			const { source } = subscribe(sortDb.db, me.id, {
				type: 'rss',
				url: `https://sort.example.test/${run}/${name}`,
				title: `${name} sorted`
			});
			sortDb.db
				.update(schema.sources)
				.set({ status })
				.where(eq(schema.sources.id, source.id))
				.run();
		}
	} finally {
		sortDb.sqlite.close();
	}

	await page.reload();
	await page.getByLabel('Filter').fill('sorted');
	const titles = page.locator('tbody .title');
	const header = (name: string) => page.getByRole('columnheader', { name });

	await expect(titles).toHaveText(['Alpha sorted', 'Beta sorted', 'Gamma sorted']);
	await expect(header('Source')).toHaveAttribute('aria-sort', 'ascending');

	await header('Source').getByRole('button').click();
	await expect(titles).toHaveText(['Gamma sorted', 'Beta sorted', 'Alpha sorted']);
	await expect(header('Source')).toHaveAttribute('aria-sort', 'descending');

	// Status sorts the worst first, then reverses.
	await header('Status').getByRole('button').click();
	await expect(titles).toHaveText(['Beta sorted', 'Gamma sorted', 'Alpha sorted']);
	await expect(header('Status')).toHaveAttribute('aria-sort', 'descending');
	await expect(header('Source')).not.toHaveAttribute('aria-sort');

	// Kept on this device.
	await page.reload();
	await page.getByLabel('Filter').fill('sorted');
	await expect(header('Status')).toHaveAttribute('aria-sort', 'descending');
	await expect(titles).toHaveText(['Beta sorted', 'Gamma sorted', 'Alpha sorted']);
	await header('Status').getByRole('button').click();
	await expect(titles).toHaveText(['Alpha sorted', 'Gamma sorted', 'Beta sorted']);

	// Sorting and the status filter work together.
	await page.getByLabel('Show').selectOption('attention');
	await expect(titles).toHaveText(['Gamma sorted', 'Beta sorted']);
	await page.getByLabel('Show').selectOption('all');
});

test('managing sources through the API', async ({ baseURL, request }) => {
	const client = createClient({ baseUrl: baseURL!, token });

	await expect(client.discover('http://127.0.0.1:9/')).rejects.toMatchObject({ status: 422 });
	await expect(client.subscribe({ url: `http://127.0.0.1:9/api-${run}` })).rejects.toMatchObject({
		status: 422
	});
	const before = await client.subscriptions();
	expect(before.subscriptions.some((s) => s.url.includes(`api-${run}`))).toBe(false);

	const blocked = before.subscriptions.find((s) => s.title === 'Blocked feed')!;
	const edited = await client.updateSubscription(blocked.id, { title: 'API name', tags: ['API'] });
	// A weight between the apps' steps is fine over the API; out of range is refused (SI-538).
	expect((await client.updateSubscription(blocked.id, { weight: 1.25 })).weight).toBe(1.25);
	await expect(client.updateSubscription(blocked.id, { weight: 0.05 })).rejects.toMatchObject({
		status: 400
	});
	expect(edited).toMatchObject({ title: 'API name', customTitle: 'API name', tags: ['API'] });
	await expect(
		client.updateSubscription(blocked.id, { title: null, tags: [] })
	).resolves.toMatchObject({ title: blocked.url, customTitle: null, tags: [] });
	await expect(client.updateSubscription('nope', { paused: true })).rejects.toMatchObject({
		status: 404
	});
	await expect(
		client.updateSubscription(blocked.id, {} as { paused: boolean })
	).rejects.toMatchObject({ status: 400 });

	const readToken = (await userCli(['token', '--email', user.email, '--name', 'E2E read']))
		.trim()
		.split('\n')
		.at(-1)!;
	const reader = createClient({ baseUrl: baseURL!, token: readToken });
	await expect(reader.unsubscribe(blocked.id)).rejects.toMatchObject({ status: 403 });

	await client.unsubscribe(blocked.id);
	await expect(client.unsubscribe(blocked.id)).rejects.toMatchObject({ status: 404 });
	// Without a token or session (a JSON body, so the CSRF check lets it through to the guard).
	expect((await request.delete(`/api/v1/subscriptions/${blocked.id}`, { data: {} })).status()).toBe(
		401
	);
});

test('a web page’s broken recipe is flagged, and its recipe can be edited (SI-556)', async ({
	page,
	baseURL
}) => {
	const { user: me } = await createClient({ baseUrl: baseURL!, token }).me();
	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	try {
		subscribe(db, me.id, {
			type: 'web',
			url: `https://page.example.test/${run}/news`,
			title: 'News page',
			config: {
				recipe: { mode: 'list', item: 'article.post', fields: { date: 'time@datetime' } },
				recipeBroken: 'The recipe finds no posts at article.post on the page any more.'
			}
		});
	} finally {
		sqlite.close();
	}

	await logIn(page);
	await page.goto('/sources');
	const row = page.getByRole('row', { name: /News page/ });
	await expect(row.getByText('Recipe broken')).toBeVisible();

	await row.getByRole('button', { name: 'Edit News page' }).click();
	const editor = page.getByRole('form', { name: 'Edit News page' });
	const recipe = editor.getByRole('region', { name: 'Recipe' });
	await expect(recipe.getByRole('alert')).toContainText('The recipe is broken.');
	await expect(recipe.getByLabel('Posts', { exact: true })).toHaveValue('article.post');
	await expect(recipe.getByLabel('Date', { exact: true })).toHaveValue('time@datetime');
	await expect(recipe.getByRole('button', { name: 'Make a new recipe' })).toBeVisible();
	await expect(editor.getByText('Web page', { exact: true })).toBeVisible();

	// Saving fetches the page, which the e2e server can't reach: the fetch's error shows. The
	// flag was the old recipe's, so it goes.
	await recipe.getByLabel('Posts', { exact: true }).fill('article.entry');
	await recipe.getByRole('button', { name: 'Save recipe' }).click();
	await expect(recipe.getByText('page.example.test does not resolve')).toBeVisible();
	await expect(recipe.getByText('The recipe is broken.')).toBeHidden();
	await expect(row.getByText('Recipe broken')).toBeHidden();

	// Adding one: the Web page form, with a recipe written by hand.
	await page.getByRole('radiogroup', { name: 'What to add' }).getByText('Web page').click();
	const add = page.locator('form', { has: page.getByLabel('Page address') });
	await add.getByLabel('Page address').fill('http://127.0.0.1:9/news');
	await add.getByRole('button', { name: 'Write the recipe yourself' }).click();
	await add.getByRole('radio', { name: 'Watch the page for changes' }).check();
	await expect(add.getByLabel('Part to watch')).toBeVisible();
	await add.getByRole('button', { name: 'Preview' }).click();
	await expect(add.getByRole('alert')).toContainText('private network');
});
