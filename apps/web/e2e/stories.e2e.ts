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
import { run } from './run.ts';
import { userCli } from './user-cli.ts';

// The dedupe stage itself is tested in core (dedupe.spec.ts). Here the story is made directly,
// as the stage would, and the test checks what the reader sees: one card, its other sources, and
// splitting an item from the story (SI-540).
const password = 'e2e password long enough';
const user = { email: `stories-${run}@example.test`, username: `story${run}` };

const titles = {
	first: `Comet lantern seen over Kyoto ${run}`,
	second: `Kyoto watches the comet lantern ${run}`,
	third: `The comet lantern, explained ${run}`,
	other: `A quiet night in the garden ${run}`
};

test.beforeAll(async () => {
	await userCli(
		['create', '--email', user.email, '--name', 'Stories', '--username', user.username, '--admin'],
		password + '\n'
	);
	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	try {
		const me = db
			.select({ id: schema.users.id })
			.from(schema.users)
			.where(eq(schema.users.email, user.email))
			.get()!;
		// Items this short would be filtered out; this test isn't about the pipeline.
		setPipelineStages(db, me.id, { gate: false, dedupe: false });
		const ids: Record<keyof typeof titles, string> = {
			first: '',
			second: '',
			third: '',
			other: ''
		};
		(Object.keys(titles) as (keyof typeof titles)[]).forEach((key, n) => {
			const { source } = subscribe(db, me.id, {
				type: 'rss',
				url: `https://stories.example.test/${run}/${key}/feed`,
				title: `Story feed ${key}`
			});
			addItems(db, source.id, [
				{
					guid: `${run}-${key}`,
					url: `https://stories.example.test/${run}/${key}`,
					title: titles[key],
					excerpt: `About ${titles[key]}.`,
					// first is the oldest: it stands for the story.
					publishedAt: new Date(Date.now() - (key === 'other' ? 1 : 4 - n) * 60_000)
				}
			]);
			ids[key] = db
				.select({ id: schema.items.id })
				.from(schema.items)
				.where(eq(schema.items.guid, `${run}-${key}`))
				.get()!.id;
		});
		const first = storyItem(db, ids.first)!;
		joinStory(db, ids.second, first, 'jev', 0.93, new Date());
		joinStory(db, ids.third, first, 'url', null, new Date());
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
	await page.getByRole('link', { name: 'All', exact: true }).click();
}

const card = (page: Page, title: string) =>
	page.getByRole('article').filter({ has: page.getByRole('heading', { name: title }) });

test('shows a story as one card with its other sources, and splits an item off (SI-540)', async ({
	page
}) => {
	await logIn(page);
	await expect(card(page, titles.other)).toBeVisible();
	await expect(card(page, titles.first)).toBeVisible();
	await expect(card(page, titles.second)).toHaveCount(0);
	await expect(card(page, titles.third)).toHaveCount(0);

	// "+2 sources" opens the list; each links to its item.
	const coverage = card(page, titles.first).getByText('+2 sources');
	await coverage.click();
	const second = card(page, titles.first).getByRole('link', { name: titles.second });
	await expect(second).toBeVisible();
	await expect(card(page, titles.first).getByRole('link', { name: titles.third })).toBeVisible();

	// The item's own page offers to split it from the story.
	await second.click();
	await expect(page.getByRole('heading', { level: 1, name: titles.second })).toBeVisible();
	await expect(page.getByRole('link', { name: titles.first })).toBeVisible();
	const saved = page.waitForResponse(
		(r) => r.request().method() === 'PATCH' && r.url().includes('/items/')
	);
	await page.getByRole('button', { name: 'Split from story' }).click();
	await saved;
	await expect(page.getByText('You split this item from its story.')).toBeVisible();
	await expect(page.getByRole('button', { name: 'Put back into its story' })).toBeVisible();

	// Back in the stream, it's a card of its own; the story goes on with the other two.
	await page.goto('/?show=all');
	await expect(card(page, titles.second)).toBeVisible();
	await expect(card(page, titles.third)).toHaveCount(0);
	await expect(card(page, titles.first).getByText('+1 source')).toBeVisible();
});
