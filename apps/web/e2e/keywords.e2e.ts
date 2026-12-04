import { expect, test, type Cookie, type Page } from '@playwright/test';
import { addItems, openDatabase, subscribe } from '@hotaru/core';
import { createClient, HotaruApiError, type HotaruClient } from '@hotaru/sdk';
import { E2E_DATABASE_PATH } from '../playwright.config.ts';
import { hydrated } from './hydrated.ts';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';

// Keywords (SI-537), against the fake OpenRouter in fake-openrouter.ts: every item gets "Night
// sky", and "Fireflies" too when its title has "Firefly". Items the gate filters out ("Filler…")
// get none.

const password = 'e2e password long enough';
const user = { email: `keywords-${run}@example.test`, username: `kw${run}` };
const ARTICLE = '<p>A long article about the night sky and the light of fireflies in June. '.repeat(
	6
);

let api: HotaruClient;
const ids: Record<string, string> = {};

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ baseURL }) => {
	await userCli(
		['create', '--email', user.email, '--name', 'Keywords', '--username', user.username, '--admin'],
		password + '\n'
	);
	const token = (await userCli(['token', '--email', user.email, '--name', 'E2E write', '--write']))
		.trim()
		.split('\n')
		.at(-1)!;
	api = createClient({ baseUrl: baseURL!, token });
	const { user: me } = await api.me();
	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	try {
		const { source } = subscribe(db, me.id, {
			type: 'rss',
			url: `https://keywords.example.test/${run}/feed`,
			title: 'Keyword feed'
		});
		addItems(
			db,
			source.id,
			['Firefly season', 'Clear nights', 'Filler article'].map((title, i) => ({
				title,
				content: ARTICLE,
				guid: `item-${i}`,
				url: `https://keywords.example.test/${run}/${i}`,
				publishedAt: new Date(Date.now() - i * 60_000)
			}))
		);
	} finally {
		sqlite.close();
	}
	for (const item of (await api.stream({ filtered: false })).items) ids[item.title] = item.itemId;

	// Runs the pipeline for every item now, instead of waiting for its round, and waits for it.
	for (const itemId of Object.values(ids))
		await api.rerunPipeline(itemId).catch((error: unknown) => {
			if (!(error instanceof HotaruApiError && error.status === 409)) throw error;
		});
	await expect
		.poll(
			async () => {
				const { executions } = await api.pipeline({ limit: 50 });
				return Object.values(ids).every((id) =>
					executions.some(
						(e) =>
							e.itemId === id &&
							e.status !== 'queued' &&
							e.status !== 'running' &&
							e.steps.some((s) => s.stage === 'keywords')
					)
				);
			},
			{ timeout: 30_000 }
		)
		.toBe(true);
});

/** Signs in once for the whole file, waiting out the shared sign-in limit when it's used up. */
let session: Cookie[] = [];
test.beforeAll(async ({ browser, baseURL }) => {
	test.setTimeout(150_000);
	const context = await browser.newContext({ baseURL });
	try {
		for (let attempt = 1; ; attempt++) {
			const res = await context.request.post('/api/auth/sign-in/email', {
				data: { email: user.email, password }
			});
			if (res.status() === 429 && attempt < 4) {
				const seconds = Number(res.headers()['x-retry-after'] ?? res.headers()['retry-after']);
				await new Promise((done) =>
					setTimeout(done, (Number.isFinite(seconds) ? seconds + 1 : 20) * 1000)
				);
				continue;
			}
			expect(res.ok()).toBe(true);
			break;
		}
		session = await context.cookies();
	} finally {
		await context.close();
	}
});

async function logIn(page: Page) {
	await page.context().addCookies(session);
}

test('gives items keywords, reusing them, and filters the stream by one, over the API', async () => {
	const { executions } = await api.pipeline({ limit: 50 });
	const step = (title: string) =>
		executions.find((e) => e.itemId === ids[title])?.steps.find((s) => s.stage === 'keywords');
	expect(step('Firefly season')).toMatchObject({ status: 'done', note: 'Fireflies, Night sky' });
	expect(step('Clear nights')).toMatchObject({ status: 'done', note: 'Night sky' });
	expect(step('Filler article')).toMatchObject({
		status: 'skipped',
		note: 'Filtered out by the gate'
	});

	const keywords = await api.keywords();
	expect(keywords.map((k) => [k.name, k.itemCount])).toEqual([
		['Fireflies', 1],
		['Night sky', 2]
	]);
	const fireflies = keywords.find((k) => k.name === 'Fireflies')!;
	const filtered = await api.stream({ keyword: fireflies.id });
	expect(filtered.items.map((i) => i.title)).toEqual(['Firefly season']);
	expect(filtered.unreadCount).toBe(1);

	// A weight is a whole number from −100 to +100; a name another keyword has is a 409.
	expect(await api.updateKeyword(fireflies.id, { weight: 60 })).toMatchObject({ weight: 60 });
	await expect(api.updateKeyword(fireflies.id, { weight: 120 })).rejects.toMatchObject({
		status: 400
	} satisfies Partial<HotaruApiError>);
	await expect(api.updateKeyword(fireflies.id, { name: 'night SKY' })).rejects.toMatchObject({
		status: 409
	} satisfies Partial<HotaruApiError>);
	const crypto = await api.createKeyword({ name: 'Crypto', weight: -80 });
	expect(crypto).toMatchObject({ weight: -80, itemCount: 0 });
	await api.deleteKeyword(crypto.id);

	const item = (await api.stream()).items.find((i) => i.title === 'Firefly season');
	expect(item?.keywords).toEqual([
		{ id: fireflies.id, name: 'Fireflies', weight: 60, paused: false },
		expect.objectContaining({ name: 'Night sky', weight: 0 })
	]);
});

test('shows keywords on cards and in the reader, and filters the stream by one', async ({
	page
}) => {
	await logIn(page);
	await page.goto('/');
	const card = page.getByRole('article').filter({ hasText: 'Firefly season' });
	const chips = card.getByRole('list', { name: 'Keywords' }).getByRole('link');
	await expect(chips).toHaveText(['Fireflies', 'Night sky']);

	await chips.filter({ hasText: 'Fireflies' }).click();
	await expect(page).toHaveURL(/\?keyword=/);
	await expect(page.getByRole('article')).toHaveCount(1);
	await expect(page.locator('.lede')).toContainText('1 unread about “Fireflies”');

	await page.getByRole('link', { name: /Fireflies.*remove the keyword filter/ }).click();
	await expect(page).not.toHaveURL(/keyword=/);
	await expect(page.getByRole('article')).toHaveCount(2);

	await page
		.getByRole('article')
		.filter({ hasText: 'Clear nights' })
		.getByRole('link', {
			name: 'Clear nights'
		})
		.click();
	// The reader lists every keyword under the title.
	await expect(page.locator('article.reader').getByRole('list', { name: 'Keywords' })).toHaveText(
		'Night sky'
	);
});

test('weighs, pauses and renames keywords under Settings → Keywords', async ({ page }) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	await logIn(page);
	await page.goto('/settings');
	await page
		.getByRole('list', { name: 'Learning' })
		.getByRole('link', { name: /Keywords/ })
		.click();
	await expect(page).toHaveURL(/\/settings\/keywords$/);
	await hydrated(page);

	const row = page.getByRole('listitem').filter({ hasText: 'Night sky' });
	await expect(row).toContainText('2 items');
	const slider = row.getByRole('slider', { name: 'Weight of Night sky' });
	await slider.focus();
	for (let i = 0; i < 4; i++) await slider.press('ArrowRight');
	await slider.dispatchEvent('change');
	await expect
		.poll(async () => (await api.keywords()).find((k) => k.name === 'Night sky')?.weight)
		.toBe(20);

	await row.getByRole('switch', { name: /Paused/ }).check();
	await expect
		.poll(async () => (await api.keywords()).find((k) => k.name === 'Night sky')?.paused)
		.toBe(true);

	await row.getByRole('button', { name: 'Rename Night sky' }).click();
	await page.getByLabel('New name for Night sky').fill('Night skies');
	await page.getByRole('button', { name: 'Save' }).click();
	await expect(page.getByRole('status').filter({ hasText: 'Renamed' })).toHaveText(
		'Renamed “Night sky” to “Night skies”.'
	);
	expect((await api.keywords()).map((k) => k.name)).toContain('Night skies');
});
