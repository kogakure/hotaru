import { expect, test, type Page } from '@playwright/test';
import {
	addItems,
	joinStory,
	openDatabase,
	schema,
	setPipelineStages,
	storyItem,
	subscribe
} from '@hotaru/core';
import { eq } from 'drizzle-orm';
import { E2E_DATABASE_PATH } from '../playwright.config.ts';
import { hydrated } from './hydrated.ts';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';

// Claim checks (SI-551): two sources on one story, checked on demand. The fake OpenRouter answers
// one supported, one disputed and one unverified claim, citing the other source.
const password = 'e2e password long enough';
const user = { email: `research-${run}@example.test`, username: `research${run}` };
const first = `Research test launch ${run}`;
const second = `Research test launch confirmed ${run}`;
let firstId = '';

test.beforeAll(async () => {
	await userCli(
		['create', '--email', user.email, '--name', 'Research', '--username', user.username, '--admin'],
		password + '\n'
	);
	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	try {
		const me = db
			.select({ id: schema.users.id })
			.from(schema.users)
			.where(eq(schema.users.email, user.email))
			.get()!;
		// No automatic stages: the check here is the one the reader asks for.
		setPipelineStages(db, me.id, { gate: false, research: false });
		const ids = [
			['daily', first, 2],
			['wire', second, 1]
		].map(([name, title, hoursAgo]) => {
			const { source } = subscribe(db, me.id, {
				type: 'rss',
				url: `https://${name}.example.test/${run}/feed`,
				title: `The ${name}`
			});
			addItems(db, source.id, [
				{
					guid: `${run}-${name}`,
					url: `https://${name}.example.test/${run}/1`,
					title: title as string,
					excerpt: `About ${title}.`,
					publishedAt: new Date(Date.now() - (hoursAgo as number) * 3_600_000)
				}
			]);
			return db
				.select({ id: schema.items.id })
				.from(schema.items)
				.where(eq(schema.items.guid, `${run}-${name}`))
				.get()!.id;
		});
		firstId = ids[0]!;
		joinStory(db, ids[1]!, storyItem(db, ids[0]!)!, 'jev', 0.9, new Date());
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
	await hydrated(page);
}

test('Check claims compares the item with its story, and the card shows the result (SI-551)', async ({
	page
}) => {
	await logIn(page);
	await page.goto(`/items/${firstId}`);
	await hydrated(page);
	const section = page.getByRole('region', { name: 'Claim check' });
	await expect(section).toContainText('Not checked yet');
	await section.getByRole('button', { name: 'Check claims' }).click();

	await expect(section).toContainText('Mostly holds up.');
	await expect(section).toContainText('Supported');
	await expect(section).toContainText('Disputed');
	await expect(section).toContainText('Unverified');
	await expect(section.getByRole('link', { name: `The wire: ${second}` }).first()).toBeVisible();
	await expect(section).toContainText('Checked against 1 other source.');

	// The story's card in the stream carries it.
	await page.goto('/');
	await page.getByRole('link', { name: 'All', exact: true }).click();
	await hydrated(page);
	const card = page.getByRole('article').filter({ hasText: first });
	await expect(card).toContainText('Claims: 1 supported · 1 disputed · 1 unverified');
});

test('another reader’s item can’t be checked (SI-551)', async ({ page }) => {
	await logIn(page);
	const res = await page.request.post('/api/v1/items/not-mine/research', { data: {} });
	expect(res.status()).toBe(404);
});
