import { expect, test, type Page } from '@playwright/test';
import { addItems, openDatabase, subscribe, type NewItem, setPipelineStages } from '@hotaru/core';
import { createClient } from '@hotaru/sdk';
import { E2E_DATABASE_PATH } from '../playwright.config.ts';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';

const password = 'e2e password long enough';
const user = { email: `starred-${run}@example.test`, username: `star${run}` };

const item = (n: number): NewItem => ({
	guid: `${run}-${n}`,
	url: `https://starred.example.test/${run}/${n}`,
	title: `Starred test item ${n}`,
	excerpt: `The excerpt of item ${n}.`,
	content: `<p>The full text of item ${n} & more.</p>`,
	publishedAt: new Date(Date.now() - n * 60_000)
});

test.beforeAll(async ({ baseURL }) => {
	await userCli(
		['create', '--email', user.email, '--name', 'Starred', '--username', user.username],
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
			url: `https://starred.example.test/${run}/feed`,
			title: 'Starred test feed'
		});
		addItems(db, source.id, [item(1), item(2), item(3)]);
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

const card = (page: Page, n: number) =>
	page.getByRole('article').filter({ hasText: `Starred test item ${n}` });

test('starred items appear in the Starred view, most recently starred first', async ({ page }) => {
	await logIn(page);
	await page.getByRole('link', { name: 'Starred', exact: true }).click();
	await expect(page.getByRole('heading', { name: 'Nothing starred yet' })).toBeVisible();

	await page.getByRole('link', { name: 'Unread', exact: true }).click();
	// Item 3 first, then item 1: the order of starring, not of publishing.
	const saved = () =>
		page.waitForResponse((r) => r.request().method() === 'PATCH' && r.url().includes('/items/'));
	let save = saved();
	await card(page, 3).getByRole('button', { name: 'Star', exact: true }).click();
	await save;
	await expect(card(page, 3).getByRole('button', { name: 'Star', exact: true })).toHaveAttribute(
		'aria-pressed',
		'true'
	);
	// The s shortcut stars the selected item (j selects the first).
	await page.keyboard.press('j');
	save = saved();
	await page.keyboard.press('s');
	await save;
	await expect(card(page, 1).getByRole('button', { name: 'Star', exact: true })).toHaveAttribute(
		'aria-pressed',
		'true'
	);

	await page.getByRole('link', { name: 'Starred', exact: true }).click();
	await expect(page.getByText('2 starred, most recent first')).toBeVisible();
	const titles = page.getByRole('list', { name: /Starred items/ }).getByRole('heading');
	await expect(titles).toHaveText(['Starred test item 1', 'Starred test item 3']);
	await expect(page.getByRole('button', { name: 'Mark all as read' })).toHaveCount(0);

	// Unstarring keeps the card until the next load, so a slip is one press to undo.
	await card(page, 1).getByRole('button', { name: 'Star', exact: true }).click();
	await expect(page.getByText('1 starred, most recent first')).toBeVisible();
	await expect(titles).toHaveCount(2);
	await page.reload();
	await expect(titles).toHaveText(['Starred test item 3']);
});

test('the starred feed works at its secret URL, and a new URL invalidates the old one', async ({
	page,
	request
}) => {
	await logIn(page);
	// Star item 2 through the reader view's button.
	await card(page, 2).getByRole('link', { name: 'Starred test item 2' }).click();
	await page.getByRole('button', { name: 'Star (s)', exact: true }).click();
	await expect(page.getByRole('button', { name: 'Star (s)', exact: true })).toHaveAttribute(
		'aria-pressed',
		'true'
	);

	await page.goto('/settings/feed');
	await expect(page.getByRole('heading', { name: 'Off' })).toBeVisible();
	await page.getByRole('button', { name: 'Turn on' }).click();
	const firstUrl = await page.getByRole('textbox', { name: 'Feed URL' }).inputValue();
	expect(firstUrl).toMatch(/\/feeds\/starred\/hotaru_feed_[\w-]{43}$/);

	const feed = await request.get(firstUrl);
	expect(feed.status()).toBe(200);
	expect(feed.headers()['content-type']).toContain('application/atom+xml');
	const body = await feed.text();
	expect(body).toContain('<title type="text">Starred test item 2</title>');
	expect(body).toContain('The full text of item 2 &amp; more.');
	// No session cookie is needed, and an unchanged feed is a 304.
	const again = await request.get(firstUrl, {
		headers: { 'if-none-match': feed.headers()['etag']! }
	});
	expect(again.status()).toBe(304);

	await page.getByRole('button', { name: 'New URL' }).click();
	await page.getByRole('dialog').getByRole('button', { name: 'New URL' }).click();
	const secondUrl = await page.getByRole('textbox', { name: 'Feed URL' }).inputValue();
	expect(secondUrl).not.toBe(firstUrl);
	expect((await request.get(firstUrl)).status()).toBe(404);
	expect((await request.get(secondUrl)).status()).toBe(200);
	await expect(page.getByText('Last read by a reader')).toBeVisible();

	await page.getByRole('button', { name: 'Turn off' }).click();
	await page.getByRole('dialog').getByRole('button', { name: 'Turn off' }).click();
	await expect(page.getByText('The feed is off. Its URL no longer works.')).toBeVisible();
	expect((await request.get(secondUrl)).status()).toBe(404);
});

test('a made-up feed token is a plain 404, not a login redirect', async ({ request }) => {
	const response = await request.get('/feeds/starred/hotaru_feed_made-up', { maxRedirects: 0 });
	expect(response.status()).toBe(404);
});
