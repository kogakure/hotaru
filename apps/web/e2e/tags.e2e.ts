import { expect, test, type Page } from '@playwright/test';
import { openDatabase, subscribe } from '@hotaru/core';
import { createClient } from '@hotaru/sdk';
import { E2E_DATABASE_PATH } from '../playwright.config.ts';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';
import { ownAddress } from './sign-in.ts';

const password = 'e2e password long enough';
const user = { email: `tags-${run}@example.test`, username: `tag${run}` };
let token: string;

const createToken = async (name: string, write: boolean) =>
	(await userCli(['token', '--email', user.email, '--name', name, ...(write ? ['--write'] : [])]))
		.trim()
		.split('\n')
		.at(-1)!;

test.beforeAll(async () => {
	await userCli(
		['create', '--email', user.email, '--name', 'Tags', '--username', user.username],
		password + '\n'
	);
	token = await createToken('E2E write', true);
});

/** Follows feeds with tags, straight in the database: no fetch needed. */
async function seed(baseURL: string, feeds: [title: string, tags: string[]][]) {
	const { user: me } = await createClient({ baseUrl: baseURL, token }).me();
	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	try {
		for (const [title, tags] of feeds) {
			subscribe(db, me.id, {
				type: 'rss',
				url: `https://tags.example.test/${run}/${encodeURIComponent(title)}`,
				title,
				tags
			});
		}
	} finally {
		sqlite.close();
	}
}

/**
 * Signs in through Better Auth's own endpoint, not the login form: the form allows 20 attempts per
 * address in 15 minutes, and the other e2e tests use those up.
 */
async function logIn(page: Page) {
	const res = await page.request.post('/api/auth/sign-in/username', {
		data: { username: user.username, password },
		headers: ownAddress()
	});
	expect(res.ok()).toBe(true);
}

const row = (page: Page, name: string) =>
	page.getByRole('listitem').filter({ has: page.getByRole('link', { name, exact: true }) });

test('the tags page creates, renames, merges and deletes tags, also on a phone', async ({
	page,
	baseURL
}) => {
	await seed(baseURL!, [
		['Feed one', ['News', 'tech']],
		['Feed two', ['Technology']],
		['Feed three', ['Old']],
		['Feed four', []]
	]);
	await logIn(page);
	await page.goto('/sources');
	await page.getByRole('link', { name: 'Manage tags' }).click();
	await expect(page.getByRole('heading', { level: 1, name: 'Tags' })).toBeVisible();
	await expect(row(page, 'News')).toContainText('1 source');
	const status = page.getByRole('status').filter({ hasText: /\S/ });

	// Create: a name and at least one source.
	const create = page.getByRole('button', { name: 'Create tag' });
	await page.getByLabel('Name', { exact: true }).fill('Later');
	await expect(create).toBeDisabled();
	await page.getByLabel('Filter sources').fill('four');
	await page.getByRole('checkbox', { name: /Feed four/ }).check();
	await create.click();
	await expect(status).toHaveText('Created “Later”.');
	await expect(row(page, 'Later')).toContainText('1 source');

	// Renaming to a name another tag has (in any case) asks to merge.
	await row(page, 'tech').getByRole('button', { name: 'Rename tech' }).click();
	await page.getByLabel('New name for tech').fill('TECHNOLOGY');
	await page.getByRole('button', { name: 'Save' }).click();
	const ask = page.getByRole('dialog', { name: 'Merge “tech” into “Technology”?' });
	await ask.getByRole('button', { name: 'Merge' }).click();
	await expect(status).toHaveText('Merged into “TECHNOLOGY”, now on 2 sources.');
	await expect(row(page, 'tech')).toHaveCount(0);

	// A plain rename.
	await row(page, 'TECHNOLOGY').getByRole('button', { name: 'Rename TECHNOLOGY' }).click();
	await page.getByLabel('New name for TECHNOLOGY').fill('Technology');
	await page.getByLabel('New name for TECHNOLOGY').press('Enter');
	await expect(status).toHaveText('Renamed “TECHNOLOGY” to “Technology”.');
	await expect(
		row(page, 'Technology').getByRole('button', { name: 'Rename Technology' })
	).toBeFocused();

	// Merge several.
	await page.getByRole('checkbox', { name: 'Select News' }).check();
	await page.getByRole('checkbox', { name: 'Select Later' }).check();
	const merge = page.getByRole('form', { name: 'Merge tags' });
	await merge.getByLabel('Merge 2 tags into').fill('Reading');
	await merge.getByRole('button', { name: 'Merge' }).click();
	await expect(status).toHaveText('Merged into “Reading”, now on 2 sources.');
	await expect(row(page, 'News')).toHaveCount(0);
	await expect(row(page, 'Later')).toHaveCount(0);

	// Delete, through the confirmation. The source stays.
	await row(page, 'Old').getByRole('button', { name: 'Delete Old' }).click();
	const confirm = page.getByRole('dialog', { name: 'Delete the tag “Old”?' });
	await expect(confirm).toContainText('It comes off 1 source.');
	await confirm.getByRole('button', { name: 'Delete' }).click();
	await expect(status).toHaveText('Deleted “Old”. Its sources stay.');
	await expect(row(page, 'Old')).toHaveCount(0);

	// A tag links to its sources.
	await page.getByRole('link', { name: 'Reading', exact: true }).click();
	await expect(page).toHaveURL(/\/sources\?tag=Reading$/);
	await expect(page.getByLabel('Show')).toHaveValue('tag:Reading');
	await expect(page.getByText(/^2 of \d+ sources$/)).toBeVisible();
	await expect(page.getByRole('row', { name: /Feed three/ })).toHaveCount(0);

	// On a phone, the rows keep their actions on screen and nothing scrolls sideways.
	await page.goto('/tags');
	await page.setViewportSize({ width: 390, height: 844 });
	const reading = row(page, 'Reading');
	await reading.scrollIntoViewIfNeeded();
	await expect(reading.getByRole('button', { name: 'Rename Reading' })).toBeInViewport();
	await expect(reading.getByRole('button', { name: 'Delete Reading' })).toBeInViewport();
	const overflow = await page.evaluate(
		() => document.documentElement.scrollWidth > document.documentElement.clientWidth
	);
	expect(overflow).toBe(false);
});

test('tags through the API', async ({ baseURL, request }) => {
	await seed(baseURL!, [
		['Api one', ['api-a']],
		['Api two', ['api-b']]
	]);
	const client = createClient({ baseUrl: baseURL!, token });
	const { subscriptions } = await client.subscriptions();
	const one = subscriptions.find((s) => s.title === 'Api one')!;
	const byName = async (name: string) => (await client.tags()).find((t) => t.name === name)!;

	expect(await byName('api-a')).toMatchObject({ sourceCount: 1 });
	const created = await client.createTag({ name: 'api-c', subscriptionIds: [one.id] });
	expect(created).toMatchObject({ name: 'api-c', sourceCount: 1 });
	await expect(
		client.createTag({ name: 'API-C', subscriptionIds: [one.id] })
	).rejects.toMatchObject({ status: 409 });
	await expect(client.createTag({ name: 'x', subscriptionIds: [] })).rejects.toMatchObject({
		status: 400
	});

	// Renaming into another tag's name: 409 with that tag, then merged on request.
	const conflict = await request.patch(`/api/v1/tags/${created.id}`, {
		headers: { authorization: `Bearer ${token}` },
		data: { name: 'API-B' }
	});
	expect(conflict.status()).toBe(409);
	expect(await conflict.json()).toMatchObject({ conflict: { name: 'api-b' } });
	await expect(client.renameTag(created.id, 'API-B', { merge: true })).resolves.toMatchObject({
		name: 'API-B',
		sourceCount: 2
	});

	const a = await byName('api-a');
	const b = await byName('API-B');
	await expect(client.mergeTags([a.id, b.id], 'api')).resolves.toMatchObject({
		name: 'api',
		sourceCount: 2
	});
	const merged = await byName('api');
	const reader = createClient({ baseUrl: baseURL!, token: await createToken('E2E read', false) });
	await expect(reader.tags()).resolves.toContainEqual(merged);
	await expect(reader.deleteTag(merged.id)).rejects.toMatchObject({ status: 403 });

	await client.deleteTag(merged.id);
	await expect(client.deleteTag(merged.id)).rejects.toMatchObject({ status: 404 });
	expect((await client.subscriptions()).subscriptions.find((s) => s.id === one.id)?.tags).toEqual(
		[]
	);
	expect((await request.get('/api/v1/tags')).status()).toBe(401);
});
