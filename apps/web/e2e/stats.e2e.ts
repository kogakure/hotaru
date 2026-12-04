import { expect, test, type Page } from '@playwright/test';
import { addItems, openDatabase, schema, subscribe } from '@hotaru/core';
import { createClient, statsResponse, type HotaruClient } from '@hotaru/sdk';
import { eq } from 'drizzle-orm';
import { E2E_DATABASE_PATH } from '../playwright.config.ts';
import { signIn } from './sign-in.ts';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';

const password = 'e2e password long enough';
const user = { email: `stats-${run}@example.test`, username: `st${run}` };
const dead = `Gone ${run}`;
const alive = `Alive ${run}`;

let api: HotaruClient;
/** The live source's items by title, for opening them. */
const aliveItems = new Map<string, string>();

test.beforeAll(async ({ baseURL }) => {
	await userCli(
		['create', '--email', user.email, '--name', 'Stats', '--username', user.username],
		password + '\n'
	);
	const token = (await userCli(['token', '--email', user.email, '--name', 'E2E write', '--write']))
		.trim()
		.split('\n')
		.at(-1)!;
	api = createClient({ baseUrl: baseURL!, token });
	const { user: me } = await api.me();

	// Two sources with a few items each, one of them dead. Not due, so the server's scheduler
	// leaves them alone instead of fetching addresses that don't exist.
	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	try {
		for (const title of [dead, alive]) {
			const { source } = subscribe(db, me.id, {
				type: 'rss',
				url: `https://${title.replace(' ', '-').toLowerCase()}.test/feed`,
				title
			});
			addItems(
				db,
				source.id,
				Array.from({ length: 3 }, (_, i) => ({
					guid: `${title}-${i}`,
					title: `${title} item ${i}`,
					publishedAt: new Date(Date.now() - i * 3_600_000)
				}))
			);
			if (title === alive)
				for (const row of db
					.select({ id: schema.items.id, title: schema.items.title })
					.from(schema.items)
					.where(eq(schema.items.sourceId, source.id))
					.all())
					aliveItems.set(row.title, row.id);
			db.update(schema.sources)
				.set({
					status: title === dead ? 'dead' : 'ok',
					nextFetchAt: new Date(Date.now() + 7 * 86_400_000),
					lastError: title === dead ? 'HTTP 404' : null
				})
				.where(eq(schema.sources.id, source.id))
				.run();
		}
	} finally {
		sqlite.close();
	}
});

async function logIn(page: Page) {
	await signIn(page.request, user.email, password);
}

test('reports the last 30 days over the API', async () => {
	const stats = await api.stats();
	expect(statsResponse.parse(stats)).toBeTruthy();
	expect(stats.dates).toHaveLength(30);
	expect(stats.reading.totals.arrived).toBe(6);
	expect(stats.sources).toMatchObject({ total: 2, byStatus: { ok: 1, dead: 1 } });
	expect(stats.sources.dead.map((s) => s.title)).toEqual([dead]);
	expect(stats.system.fetch).toMatchObject({ active: 2, healthy: 1, rate: 0.5 });
	// Only dead sources go: the live one stays.
	const okId = stats.sources.activity.find((s) => s.title === alive)!.subscriptionId;
	await expect(api.unsubscribeDead([okId])).resolves.toEqual([]);
	await expect(api.unsubscribeDead([])).rejects.toMatchObject({ status: 400 });
});

test('shows the dashboard and unsubscribes from dead sources', async ({ page }) => {
	await logIn(page);
	await page.goto('/');
	await page
		.getByRole('navigation', { name: 'Main' })
		.getByRole('link', { name: 'Stats' })
		.first()
		.click();
	await expect(page.getByRole('heading', { level: 1, name: 'Stats' })).toBeVisible();
	await expect(page.getByRole('row').filter({ hasText: alive })).toContainText('3');

	const deadCard = page.getByRole('heading', { name: 'Dead sources' }).locator('..');
	await expect(deadCard.getByRole('checkbox', { name: new RegExp(dead) })).toBeChecked();
	await deadCard.getByRole('button', { name: /Unsubscribe from/ }).click();

	const dialog = page.getByRole('dialog', { name: `Unsubscribe from “${dead}”?` });
	await expect(dialog).toBeVisible();
	await dialog.getByRole('button', { name: 'Unsubscribe' }).click();
	await expect(
		page.getByRole('status').filter({ hasText: `Unsubscribed from “${dead}”` })
	).toBeVisible();
	await expect(page.getByRole('heading', { name: 'Dead sources' })).toBeHidden();

	const stats = await api.stats();
	expect(stats.sources.total).toBe(1);
	expect(stats.sources.dead).toEqual([]);
});

test('opening an item counts as opened, scrolling past only as read', async ({ page }) => {
	await logIn(page);
	// The item's own page. The pipeline may filter these bare test items out of the stream, so
	// the stream's cards aren't certain to be there.
	await page.goto(`/items/${aliveItems.get(`${alive} item 0`)}`);
	await expect
		.poll(async () => (await api.stats()).reading.totals.opened, { timeout: 5_000 })
		.toBe(1);

	// The API takes `opened` too; an item marked read without it isn't opened.
	await api.updateItem(aliveItems.get(`${alive} item 1`)!, { read: true });
	const stats = await api.stats();
	expect(stats.reading.totals).toMatchObject({ opened: 1, markedRead: 1 });
	expect(stats.sources.activity.find((s) => s.title === alive)).toMatchObject({
		read: 2,
		opened: 1
	});
});
