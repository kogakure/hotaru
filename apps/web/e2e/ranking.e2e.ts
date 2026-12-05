import { expect, test, written } from './test.ts';
import { addItems, openDatabase, subscribe } from '@hotaru/core';
import { createClient, HotaruApiError, type HotaruClient } from '@hotaru/sdk';
import { E2E_DATABASE_PATH } from '../playwright.config.ts';
import { signIn } from './sign-in.ts';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';

// The For you order (SI-542), on scores and keywords from the fake OpenRouter
// (fake-openrouter.ts): "Release" scores top Signal and Facts, "Hype" pure Hype; every item gets
// the keyword "Night sky", and "Fireflies" when its title has "Firefly".

const password = 'e2e password long enough';
const user = { email: `ranking-${run}@example.test`, username: `rk${run}` };
const TEXT = '<p>A long enough article about typography, light and the night sky. '.repeat(3);

let api: HotaruClient;
const ids: Record<string, string> = {};

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ baseURL }) => {
	await userCli(
		['create', '--email', user.email, '--name', 'Ranking', '--username', user.username, '--admin'],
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
			url: `https://ranking.example.test/${run}/feed`,
			title: 'Ranking feed'
		});
		// Newest first: the hype piece, the plain article, then the release notes an hour older.
		addItems(
			db,
			source.id,
			[
				['Hype piece', 0],
				['Plain article', 1],
				['Firefly Release notes', 60]
			].map(([title, minutes], i) => ({
				guid: `item-${i}`,
				url: `https://ranking.example.test/${run}/${i}`,
				title: title as string,
				content: TEXT,
				publishedAt: new Date(Date.now() - (minutes as number) * 60_000)
			}))
		);
	} finally {
		sqlite.close();
	}
	for (const item of (await api.stream()).items) ids[item.title] = item.itemId;

	// Runs the pipeline for every item now, instead of waiting for its round, and waits for it.
	for (const itemId of Object.values(ids))
		await api.rerunPipeline(itemId).catch((error: unknown) => {
			if (!(error instanceof HotaruApiError && error.status === 409)) throw error;
		});
	await expect
		.poll(
			async () => {
				const { items } = await api.stream();
				return (
					items.length === 3 &&
					items.every((item) => item.signal !== null && item.keywords.length > 0)
				);
			},
			{ timeout: 30_000 }
		)
		.toBe(true);
	const fireflies = (await api.keywords()).find((k) => k.name === 'Fireflies')!;
	await api.updateKeyword(fireflies.id, { weight: 100 });
});

const titles = (items: { title: string }[]) => items.map((item) => item.title);

test('the API ranks for you, explains each rank, and pages through it', async () => {
	const { items } = await api.stream({ sort: 'foryou' });
	expect(titles(items)).toEqual(['Firefly Release notes', 'Plain article', 'Hype piece']);
	const best = items[0]!.rank!;
	expect(best.keywords).toBeCloseTo(1);
	expect(best.signal).toBeCloseTo(1);
	expect(best.total).toBeCloseTo(
		best.keywords + best.source + best.signal + best.facts + best.hype + best.freshness
	);
	expect((await api.stream()).items[0]!.rank).toBeUndefined();

	const paged: string[] = [];
	let cursor: string | null = null;
	do {
		const page = await api.stream({ sort: 'foryou', limit: 1, cursor });
		paged.push(...titles(page.items));
		cursor = page.nextCursor;
	} while (cursor);
	expect(paged).toEqual(titles(items));
	const newest = await api.stream({ limit: 1 });
	await expect(api.stream({ sort: 'foryou', cursor: newest.nextCursor })).rejects.toMatchObject({
		status: 400
	});
});

test('a changed weight or factor counts at once', async () => {
	// Keywords and freshness only: the release notes lead on their liked keyword.
	await api.setRankingSettings({ signal: 0, facts: 0, hype: 0 });
	expect(titles((await api.stream({ sort: 'foryou' })).items)[0]).toBe('Firefly Release notes');

	const fireflies = (await api.keywords()).find((k) => k.name === 'Fireflies')!;
	await api.updateKeyword(fireflies.id, { weight: -100 });
	expect(titles((await api.stream({ sort: 'foryou' })).items).at(-1)).toBe('Firefly Release notes');

	await api.updateKeyword(fireflies.id, { weight: 100 });
	await api.setRankingSettings({ signal: 1, facts: 1, hype: 1 });
	await expect(api.setRankingSettings({ keywords: 5 })).rejects.toMatchObject({ status: 400 });
});

test('the stream offers For you, and a card says why', async ({ page }) => {
	await signIn(page.request, user.email, password);
	await page.goto('/');
	await page.getByText('Newest first', { exact: true }).click();
	await page
		.getByRole('navigation', { name: 'Sort by' })
		.getByRole('link', { name: 'For you' })
		.click();
	await expect(page).toHaveURL(/sort=foryou/);
	await expect(page.getByRole('article')).toHaveText([
		/Firefly Release notes/,
		/Plain article/,
		/Hype piece/
	]);

	const card = page.getByRole('article', { name: 'Firefly Release notes' });
	await card.getByText('Why?').click();
	const why = card.getByRole('table', { name: 'Why this item ranks here' });
	await expect(why).toBeVisible();
	await expect(why.getByRole('row', { name: /Keywords/ })).toContainText('+1.0');
	await expect(why.getByRole('row', { name: /Keywords/ })).toContainText('Fireflies +100');
	await expect(why.getByRole('row', { name: /Signal/ })).toContainText('100');

	await why.page().getByRole('link', { name: 'How much each part counts' }).first().click();
	await expect(page).toHaveURL(/\/settings\/ranking$/);
});

test('Settings → Ranking changes the factors', async ({ page }) => {
	await signIn(page.request, user.email, password);
	await page.goto('/settings/ranking');
	await expect(page.getByRole('heading', { name: 'Ranking', level: 1 })).toBeVisible();

	const keywords = page.getByRole('slider', { name: 'Keywords' });
	await keywords.focus();
	await page.keyboard.press('ArrowRight');
	await expect(page.getByText('× 1.25')).toBeVisible();
	await page.getByLabel('An item loses one point every').selectOption({ label: '2 days' });
	await page.getByRole('button', { name: 'Save' }).click();
	await expect(page.getByText('Saved. For you ranks with it now.')).toBeVisible();
	await written(page);
	expect(await api.rankingSettings()).toMatchObject({ keywords: 1.25, halfLifeHours: 48 });

	await page.getByRole('button', { name: 'Reset to defaults' }).click();
	await page.getByRole('button', { name: 'Save' }).click();
	await expect
		.poll(() => api.rankingSettings())
		.toEqual({
			keywords: 1,
			source: 1,
			signal: 1,
			facts: 1,
			hype: 1,
			story: 1,
			halfLifeHours: 24
		});
});
