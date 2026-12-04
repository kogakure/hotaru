import { expect, test } from '@playwright/test';
import { addItems, openDatabase, subscribe, setPipelineStages } from '@hotaru/core';
import { createClient } from '@hotaru/sdk';
import { E2E_DATABASE_PATH } from '../playwright.config.ts';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';

// The image cache route (SI-527). Downloading and resizing are tested in packages/core
// (images.spec.ts): the e2e server can't reach a public image, and never reaches a private one.
const password = 'e2e password long enough';
const users = ['a', 'b'].map((n) => ({
	email: `images-${n}-${run}@example.test`,
	username: `img${n}${run}`
}));
const itemIds: Record<string, string> = {};

test.beforeAll(async ({ baseURL }) => {
	const ids: string[] = [];
	for (const user of users) {
		await userCli(
			['create', '--email', user.email, '--name', 'Images', '--username', user.username],
			password + '\n'
		);
		const token = (await userCli(['token', '--email', user.email, '--name', 'E2E']))
			.trim()
			.split('\n')
			.at(-1)!;
		ids.push((await createClient({ baseUrl: baseURL!, token }).me()).user.id);
	}
	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	try {
		// Only user A follows this feed.
		// The gate (SI-539) would filter out items this short; this test isn't about it.
		for (const id of ids) setPipelineStages(db, id, { gate: false });
		const { source } = subscribe(db, ids[0]!, {
			type: 'rss',
			url: `https://images.example.test/${run}/feed`
		});
		addItems(db, source.id, [
			{
				guid: 'with-image',
				title: 'With an unreachable image',
				imageUrl: 'http://127.0.0.1:9/never.jpg',
				publishedAt: new Date()
			},
			{ guid: 'without-image', title: 'Without an image', publishedAt: new Date() }
		]);
		for (const row of sqlite
			.prepare('select id, guid from items where source_id = ?')
			.all(source.id) as { id: string; guid: string }[]) {
			itemIds[row.guid] = row.id;
		}
	} finally {
		sqlite.close();
	}
});

test('item images come from the cache route, only for the reader’s own items', async ({
	page,
	request
}) => {
	// Without a login, the route sends you to log in.
	const anonymous = await request.get(`/images/${itemIds['with-image']}`, { maxRedirects: 0 });
	expect(anonymous.status()).toBe(303);

	for (const user of users) {
		await page.goto('/login');
		await page.getByLabel('Email or username').fill(user.username);
		await page.getByLabel('Password').fill(password);
		await page.getByRole('button', { name: 'Log in' }).click();
		await expect(page.getByRole('heading', { level: 1, name: 'Stream' })).toBeVisible();

		// An image that can't be had, no image, someone else's item: all a plain 404.
		for (const id of Object.values(itemIds)) {
			expect((await page.request.get(`/images/${id}`)).status()).toBe(404);
		}
		await page.context().clearCookies();
	}
});

test('a card whose image fails falls back to the layout without an image', async ({ page }) => {
	await page.goto('/login');
	await page.getByLabel('Email or username').fill(users[0]!.username);
	await page.getByLabel('Password').fill(password);
	await page.getByRole('button', { name: 'Log in' }).click();

	const card = page.getByRole('article').filter({ hasText: 'With an unreachable image' });
	await expect(card).toHaveClass(/no-image/);
	// The card never points at the original site.
	await expect(page.locator('img[src*="127.0.0.1"]')).toHaveCount(0);
});
