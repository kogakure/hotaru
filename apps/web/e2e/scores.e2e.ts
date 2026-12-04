import { expect, test, type Page } from '@playwright/test';
import { addItems, openDatabase, subscribe } from '@hotaru/core';
import { createClient, HotaruApiError, type HotaruClient } from '@hotaru/sdk';
import { E2E_DATABASE_PATH } from '../playwright.config.ts';
import { signIn } from './sign-in.ts';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';

// Signal, Facts and Hype (SI-541), scored by the gate's jev call against the fake OpenRouter
// (fake-openrouter.ts): "Release" items score top Signal and Facts, "Hype" items pure Hype and
// no Signal, the rest in between.

const password = 'e2e password long enough';
const user = { email: `scores-${run}@example.test`, username: `sc${run}` };
const TEXT = '<p>A long enough article about typography, light and the night sky. '.repeat(3);

let api: HotaruClient;
const ids: Record<string, string> = {};

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ baseURL }) => {
	await userCli(
		['create', '--email', user.email, '--name', 'Scores', '--username', user.username, '--admin'],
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
			url: `https://scores.example.test/${run}/feed`,
			title: 'Score feed'
		});
		// Newest first: the plain article, the hype piece, the release notes.
		addItems(
			db,
			source.id,
			['Plain article', 'Hype piece', 'Release notes'].map((title, i) => ({
				guid: `item-${i}`,
				url: `https://scores.example.test/${run}/${i}`,
				title,
				content: TEXT,
				publishedAt: new Date(Date.now() - i * 60_000)
			}))
		);
	} finally {
		sqlite.close();
	}
	for (const item of (await api.stream()).items) ids[item.title] = item.itemId;
	await scoreAll();
});

/** Runs the pipeline for every item now, instead of waiting for its round, and waits for it. */
async function scoreAll() {
	for (const itemId of Object.values(ids))
		await api.rerunPipeline(itemId).catch((error: unknown) => {
			// The pipeline's own round may have queued it just before.
			if (!(error instanceof HotaruApiError && error.status === 409)) throw error;
		});
	await expect
		.poll(
			async () => {
				const { items } = await api.stream();
				return items.length === 3 && items.every((item) => item.signal !== null);
			},
			{ timeout: 30_000 }
		)
		.toBe(true);
}

async function logIn(page: Page) {
	await signIn(page.request, user.email, password);
}

const titles = (items: { title: string }[]) => items.map((item) => item.title);

test('the API returns the scores, sorts and filters by them, and pages a sorted stream', async () => {
	const { items } = await api.stream();
	expect(items.find((item) => item.title === 'Release notes')).toMatchObject({
		signal: 1,
		facts: 1,
		hype: 0.1
	});
	expect(items.find((item) => item.title === 'Hype piece')).toMatchObject({ signal: 0, hype: 1 });

	expect(titles((await api.stream({ sort: 'signal' })).items)).toEqual([
		'Release notes',
		'Plain article',
		'Hype piece'
	]);
	expect(titles((await api.stream({ sort: 'hype' })).items).at(-1)).toBe('Hype piece');

	const bounded = await api.stream({ minSignal: 0.5 });
	expect(titles(bounded.items)).toEqual(['Plain article', 'Release notes']);
	expect(bounded.unreadCount).toBe(2);
	expect((await api.newItems(0, { maxHype: 0.5 })).count).toBe(2);

	// One item a page, through the cursors.
	const paged: string[] = [];
	let cursor: string | null = null;
	do {
		const page = await api.stream({ sort: 'facts', limit: 1, cursor });
		paged.push(...titles(page.items));
		cursor = page.nextCursor;
	} while (cursor);
	expect(paged).toEqual(titles((await api.stream({ sort: 'facts' })).items));

	// A cursor of another order, a bad sort or bound: 400.
	const newest = await api.stream({ limit: 1 });
	await expect(api.stream({ sort: 'signal', cursor: newest.nextCursor })).rejects.toMatchObject({
		status: 400
	});
	await expect(api.stream({ sort: 'best' as 'signal' })).rejects.toMatchObject({ status: 400 });
	await expect(api.stream({ minSignal: 2 })).rejects.toMatchObject({ status: 400 });
});

test('cards show the scores, and the stream sorts and filters by them', async ({ page }) => {
	await logIn(page);
	await page.goto('/');
	await expect(page.getByRole('article', { name: 'Release notes' })).toContainText(
		'Signal 100, Facts 100, Hype 10'
	);

	// The menu reads as the order in force.
	await page.getByText('Newest first', { exact: true }).click();
	await page
		.getByRole('navigation', { name: 'Sort by' })
		.getByRole('link', { name: 'Signal' })
		.click();
	await expect(page).toHaveURL(/sort=signal/);
	await expect(page.getByText('3 unread', { exact: true })).toBeVisible();
	await expect(page.getByRole('article')).toHaveText([
		/Release notes/,
		/Plain article/,
		/Hype piece/
	]);

	await page.getByText('Most Signal first', { exact: true }).click();
	await page
		.getByRole('navigation', { name: 'Hype at most' })
		.getByRole('link', { name: '≤ 50' })
		.click();
	await expect(page).toHaveURL(/maxHype=0\.5/);
	await expect(page.getByText('2 unread', { exact: true })).toBeVisible();
	await expect(page.getByText('Most Signal first · Hype ≤ 50', { exact: true })).toBeVisible();
	await expect(page.getByRole('article', { name: 'Hype piece' })).toHaveCount(0);

	// Mark all as read keeps to what the bounds show.
	await page.getByRole('button', { name: 'Mark all as read' }).click();
	await page.getByRole('dialog').getByRole('button', { name: 'Mark as read' }).click();
	await expect(page.getByRole('heading', { name: 'Nothing in these bounds' })).toBeVisible();
	expect(titles((await api.stream({ unread: true })).items)).toEqual(['Hype piece']);

	await page.getByRole('link', { name: 'Clear the bounds' }).click();
	await expect(page).not.toHaveURL(/sort=|maxHype=/);
	await expect(page.getByRole('article', { name: 'Hype piece' })).toBeVisible();
});
