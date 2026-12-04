import { expect, test } from '@playwright/test';
import { addItems, openDatabase, subscribe, setPipelineStages } from '@hotaru/core';
import { createClient } from '@hotaru/sdk';
import { E2E_DATABASE_PATH } from '../playwright.config.ts';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';

const password = 'e2e password long enough';
const user = { email: `dates-${run}@example.test`, username: `dt${run}` };
const title = `Year-end post ${run}`;

test.beforeAll(async ({ baseURL }) => {
	await userCli(
		['create', '--email', user.email, '--name', 'Dates', '--username', user.username],
		password + '\n'
	);
	const token = (await userCli(['token', '--email', user.email, '--name', 'E2E']))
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
			url: `https://dates-${run}.example.test/feed.xml`,
			title: 'E2E dates'
		});
		// Noon UTC: 31 December 2025 in every time zone the test may run in.
		addItems(db, source.id, [
			{
				guid: `dates-${run}`,
				url: `https://dates-${run}.example.test/year-end`,
				title,
				imageUrl: null,
				publishedAt: new Date('2025-12-31T12:00:00Z')
			}
		]);
	} finally {
		sqlite.close();
	}
});

test('the European date format writes dates as 31.12.2025', async ({ page }) => {
	await page.goto('/login');
	await page.getByLabel('Email or username').fill(user.username);
	await page.getByLabel('Password').fill(password);
	await page.getByRole('button', { name: 'Log in' }).click();
	const time = page.getByRole('article').filter({ hasText: title }).locator('time');
	await expect(time).toHaveText('Dec 31, 2025');

	await page.goto('/settings/appearance');
	const european = page.getByRole('radio', { name: /European/ });
	await expect(page.getByText('31.12.2026, 21:30')).toBeVisible();
	await expect(page.getByText('12/31/2026, 9:30 PM')).toBeVisible();
	// (Retried: a click before hydration checks the radio without saving, and hydration resets it.)
	await expect(async () => {
		await european.check();
		await expect(page.getByText('Saved.')).toBeVisible({ timeout: 1000 });
	}).toPass();
	await expect(european).toBeChecked();

	await page.goto('/');
	await expect(time).toHaveText('31.12.2025');
	await expect(time).toHaveAttribute('title', /^Wednesday, 31\.12\.2025, \d\d:\d\d$/);

	// The server renders the same text, so it is right before any script runs.
	const html = await (await page.request.get('/')).text();
	expect(html).toContain('>31.12.2025</time>');
});
