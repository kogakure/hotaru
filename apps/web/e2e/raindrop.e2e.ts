import { expect, test, type Page } from '@playwright/test';
import {
	addItems,
	openDatabase,
	schema,
	subscribe,
	type NewItem,
	setPipelineStages
} from '@hotaru/core';
import { createClient } from '@hotaru/sdk';
import { and, eq } from 'drizzle-orm';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { E2E_DATABASE_PATH, E2E_RAINDROP_PORT } from '../playwright.config.ts';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';
import { ownAddress } from './sign-in.ts';

const password = 'e2e password long enough';
const user = { email: `raindrop-${run}@example.test`, username: `rd${run}` };
const TOKEN = 'e2e-raindrop-token';

const item = (n: number): NewItem => ({
	guid: `${run}-${n}`,
	url: `https://raindrop.example.test/${run}/${n}`,
	title: `Raindrop test item ${n}`,
	excerpt: `The excerpt of item ${n}.`,
	imageUrl: `https://raindrop.example.test/${run}/${n}.jpg`,
	publishedAt: new Date(Date.now() - n * 60_000)
});

// The fake Raindrop API ---------------------------------------------------------------------------

const created: Record<string, unknown>[] = [];
/** Status codes for the next bookmark calls; then they succeed. */
const failures: number[] = [];
let server: Server;
let sourceId: string;

const reply = (res: ServerResponse, status: number, body: unknown) =>
	res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));

async function handle(req: IncomingMessage, res: ServerResponse) {
	if (req.headers.authorization !== `Bearer ${TOKEN}`) return reply(res, 401, { result: false });
	const path = new URL(req.url!, 'http://x').pathname.replace('/rest/v1', '');
	if (path === '/user')
		return reply(res, 200, { result: true, user: { _id: 1, fullName: 'E2E Reader' } });
	if (path === '/collections')
		return reply(res, 200, { result: true, items: [{ _id: 20, title: 'Reading', count: 1 }] });
	if (path === '/collections/childrens')
		return reply(res, 200, {
			result: true,
			items: [{ _id: 21, title: 'Fireflies', count: 0, parent: { $id: 20 } }]
		});
	if (path === '/tags')
		return reply(res, 200, { result: true, items: [{ _id: 'nature', count: 4 }] });
	if (path.startsWith('/raindrop')) {
		let raw = '';
		for await (const chunk of req) raw += chunk;
		const failure = failures.shift();
		if (failure) return reply(res, failure, { result: false });
		created.push({ method: req.method, ...JSON.parse(raw) });
		return reply(res, 200, { result: true, item: { _id: 5000 + created.length } });
	}
	reply(res, 404, { result: false });
}

test.beforeAll(async ({ baseURL }) => {
	server = createServer((req, res) => void handle(req, res));
	await new Promise<void>((resolve) => server.listen(E2E_RAINDROP_PORT, '127.0.0.1', resolve));

	await userCli(
		['create', '--email', user.email, '--name', 'Raindrop', '--username', user.username],
		password + '\n'
	);
	const token = (await userCli(['token', '--email', user.email, '--name', 'E2E read']))
		.trim()
		.split('\n')
		.at(-1)!;
	const { user: me } = await createClient({ baseUrl: baseURL!, token }).me();
	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	try {
		// The gate (SI-539) would filter out items this short; this test isn't about it.
		setPipelineStages(db, me.id, { gate: false });
		const { source } = subscribe(db, me.id, {
			type: 'rss',
			url: `https://raindrop.example.test/${run}/feed`,
			title: 'Raindrop test feed'
		});
		sourceId = source.id;
		addItems(db, source.id, [item(1), item(2), item(3)]);
	} finally {
		sqlite.close();
	}
});

test.afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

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
	await page.goto('/');
	await expect(page.getByRole('heading', { level: 1, name: 'Stream' })).toBeVisible();
}

const card = (page: Page, n: number) =>
	page.getByRole('article').filter({ hasText: `Raindrop test item ${n}` });

test('saves items to Raindrop: connect, choose collection and tags, one click, retry', async ({
	page
}) => {
	await logIn(page);

	// Not connected yet: no save button, and B does nothing.
	await expect(card(page, 1).getByRole('link').first()).toBeVisible();
	await expect(card(page, 1).getByRole('button', { name: 'Save to Raindrop' })).toHaveCount(0);
	await page.keyboard.press('b');
	const dialog = page.getByRole('dialog');
	await expect(dialog).toHaveCount(0);
	await page.goto('/settings/raindrop');

	await expect(page.getByRole('heading', { level: 1, name: 'Raindrop.io' })).toBeVisible();
	await page.getByLabel('Test token').fill('wrong-token');
	await page.getByRole('button', { name: 'Connect' }).click();
	await expect(page.getByRole('alert')).toContainText('doesn’t accept this token');
	await page.getByLabel('Test token').fill(TOKEN);
	await page.getByRole('button', { name: 'Connect' }).click();
	await expect(page.getByRole('heading', { name: 'Connected' })).toBeVisible();
	await expect(page.getByText('E2E Reader')).toBeVisible();

	// Asking first: collection and tags.
	await page.goto('/');
	await card(page, 1).getByRole('button', { name: 'Save to Raindrop' }).click();
	await dialog.getByLabel('Collection').selectOption({ label: '   Fireflies' });
	const tags = dialog.getByRole('combobox', { name: 'Tags' });
	await tags.fill('light');
	await tags.press(',');
	await expect(dialog.getByText('light', { exact: true })).toBeVisible();
	// The Raindrop tags are suggested: matching anywhere, picked with the arrow keys.
	await tags.fill('TUR');
	await expect(dialog.getByRole('option', { name: 'nature' })).toBeVisible();
	await tags.press('ArrowDown');
	await expect(dialog.getByRole('option', { name: 'nature' })).toHaveAttribute(
		'aria-selected',
		'true'
	);
	await tags.press('Enter');
	await expect(dialog.getByRole('button', { name: 'Remove nature' })).toBeVisible();
	await expect(dialog).toBeVisible();
	// Enter on the empty field saves.
	await tags.press('Enter');
	await expect(dialog).toBeHidden();
	await expect(card(page, 1).getByRole('button', { name: 'Saved to Raindrop' })).toBeVisible();
	expect(created.at(-1)).toEqual({
		method: 'POST',
		link: item(1).url,
		title: 'Raindrop test item 1',
		// A feed item without the article's own text.
		type: 'link',
		excerpt: 'The excerpt of item 1.',
		cover: item(1).imageUrl,
		tags: ['light', 'nature'],
		collection: { $id: 21 }
	});

	// One click: with "ask" off, the button saves to the default collection at once.
	await page.goto('/settings/raindrop');
	await page.getByRole('switch', { name: /Ask for the collection and tags/ }).uncheck();
	await expect(page.getByRole('switch', { name: /Ask for the collection/ })).not.toBeChecked();
	await page.goto('/');
	const saved = page.waitForResponse((r) => r.url().endsWith('/raindrop') && r.ok());
	await card(page, 2).getByRole('button', { name: 'Save to Raindrop' }).click();
	await saved;
	await expect(card(page, 2).getByRole('button', { name: 'Saved to Raindrop' })).toBeVisible();
	await expect(page.getByRole('dialog')).toBeHidden();
	expect(created.at(-1)).toMatchObject({ link: item(2).url, collection: { $id: -1 }, tags: [] });

	// A failure shows on the card; the next try goes through.
	failures.push(500);
	await card(page, 3).getByRole('button', { name: 'Save to Raindrop' }).click();
	await expect(card(page, 3).getByRole('button', { name: /failed/ })).toBeVisible();
	await expect(page.getByRole('alert')).toContainText('Raindrop had a problem');
	// The state survives a reload.
	await page.reload();
	await card(page, 3)
		.getByRole('button', { name: /failed/ })
		.click();
	await expect(card(page, 3).getByRole('button', { name: 'Saved to Raindrop' })).toBeVisible();

	// A rule saves new items to a collection, with tags (docs/rules.md).
	await page.goto('/settings/rules');
	await expect(page.getByRole('heading', { level: 1, name: 'Rules' })).toBeVisible();
	await page.getByLabel('Words', { exact: true }).fill('glowing');
	await page.getByRole('switch', { name: /Save to Raindrop\.io/ }).check();
	await page.getByLabel('Collection').selectOption({ label: '   Fireflies' });
	const ruleTags = page.getByRole('combobox', { name: 'Tags' });
	await ruleTags.fill('glow');
	await ruleTags.press(',');
	const sent = page.waitForRequest(
		(r) => r.url().endsWith('/api/v1/rules') && r.method() === 'POST'
	);
	await page.getByRole('button', { name: 'Add rule' }).click();
	expect((await sent).postDataJSON().actions).toEqual([
		{ type: 'raindrop', collectionId: 21, tags: ['glow'] }
	]);
	const rule = page.getByRole('listitem', { name: 'Save to Raindrop: “glowing” anywhere' });
	await expect(rule).toContainText('Ran on no items yet');

	// The save is queued as the item arrives; the scheduler (off in e2e) would send it.
	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	try {
		addItems(db, sourceId, [{ ...item(4), title: `A glowing night ${run}` }]);
		const [save] = db
			.select({
				status: schema.itemSaves.status,
				collectionId: schema.itemSaves.collectionId,
				tags: schema.itemSaves.tags
			})
			.from(schema.itemSaves)
			.innerJoin(schema.items, eq(schema.items.id, schema.itemSaves.itemId))
			.where(and(eq(schema.items.guid, `${run}-4`), eq(schema.items.sourceId, sourceId)))
			.all();
		expect(save).toEqual({ status: 'saving', collectionId: 21, tags: ['glow'] });
	} finally {
		sqlite.close();
	}

	// Editing shows the collection and tags it has.
	await page.reload();
	await rule.getByRole('button', { name: /^Edit / }).click();
	await expect(page.getByLabel('Collection')).toHaveValue('21');
	await expect(page.getByRole('button', { name: 'Remove glow' })).toBeVisible();
	// The default collection sends none.
	await page.getByLabel('Collection').selectOption({ label: 'Default collection' });
	const changed = page.waitForRequest((r) => r.method() === 'PATCH');
	await page.getByRole('button', { name: 'Save rule' }).click();
	expect((await changed).postDataJSON().actions).toEqual([{ type: 'raindrop', tags: ['glow'] }]);
});
