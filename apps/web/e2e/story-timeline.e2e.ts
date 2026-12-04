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

// The story timeline and following a story (SI-553). Stories are made directly, as the dedupe
// stage would (see stories.e2e.ts); a later item joins the story mid-test, as new coverage would.
const password = 'e2e password long enough';
const user = { email: `timeline-${run}@example.test`, username: `timeline${run}` };

const titles = {
	first: `Harbor lights return to Nagasaki ${run}`,
	second: `Nagasaki harbor lights back after years ${run}`,
	later: `Nagasaki harbor lights draw crowds ${run}`
};
const ids: Record<keyof typeof titles, string> = { first: '', second: '', later: '' };

function withDatabase<T>(fn: (db: ReturnType<typeof openDatabase>['db']) => T): T {
	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	try {
		return fn(db);
	} finally {
		sqlite.close();
	}
}

test.beforeAll(async () => {
	await userCli(
		['create', '--email', user.email, '--name', 'Timeline', '--username', user.username, '--admin'],
		password + '\n'
	);
	withDatabase((db) => {
		const me = db
			.select({ id: schema.users.id })
			.from(schema.users)
			.where(eq(schema.users.email, user.email))
			.get()!;
		setPipelineStages(db, me.id, { gate: false, dedupe: false });
		(Object.keys(titles) as (keyof typeof titles)[]).forEach((key, n) => {
			const { source } = subscribe(db, me.id, {
				type: 'rss',
				url: `https://timeline.example.test/${run}/${key}/feed`,
				title: `Timeline feed ${key}`
			});
			addItems(db, source.id, [
				{
					guid: `${run}-timeline-${key}`,
					url: `https://timeline.example.test/${run}/${key}`,
					title: titles[key],
					excerpt: `About ${titles[key]}.`,
					publishedAt: new Date(Date.now() - (3 - n) * 60_000)
				}
			]);
			ids[key] = db
				.select({ id: schema.items.id })
				.from(schema.items)
				.where(eq(schema.items.guid, `${run}-timeline-${key}`))
				.get()!.id;
		});
		joinStory(db, ids.second, storyItem(db, ids.first)!, 'jev', 0.9, new Date());
	});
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

/** A timeline entry; the day's list item around it holds the same link. */
const entry = (page: Page, title: string) =>
	page.locator('li.entry').filter({ has: page.getByRole('link', { name: title, exact: true }) });

test('shows a story’s timeline, and marks new coverage of a followed story (SI-553)', async ({
	page
}) => {
	await logIn(page);

	// The card's "+1 source" list links to the story's timeline.
	await card(page, titles.first).getByText('+1 source').click();
	await card(page, titles.first).getByRole('link', { name: 'Story timeline' }).click();
	await expect(page.getByRole('heading', { level: 1, name: titles.first })).toBeVisible();
	await expect(page.getByText('2 items from 2 sources')).toBeVisible();
	await expect(entry(page, titles.first).getByText('First report')).toBeVisible();
	await expect(entry(page, titles.second)).toBeVisible();
	await expect(
		page.getByRole('region', { name: 'Coverage by source' }).getByText('Timeline feed second')
	).toBeVisible();

	// Follow it.
	const followed = page.waitForResponse(
		(r) => r.request().method() === 'PATCH' && r.url().includes('/api/v1/stories/')
	);
	await page.getByRole('button', { name: 'Follow story' }).click();
	await followed;
	await expect(page.getByRole('button', { name: 'Unfollow' })).toBeVisible();

	// New coverage joins the story.
	withDatabase((db) => joinStory(db, ids.later, storyItem(db, ids.first)!, 'jev', 0.9, new Date()));

	// The stream's card says so.
	await page.goto('/?show=all');
	await expect(card(page, titles.first).getByText('1 new', { exact: true })).toBeVisible();
	await expect(card(page, titles.later)).toHaveCount(0);

	// So does the Stories page, under Following.
	await page.goto('/stories');
	const following = page.getByRole('region', { name: 'Following' });
	await expect(following.getByRole('link', { name: titles.first })).toBeVisible();
	await expect(following.getByText('1 new', { exact: true })).toBeVisible();

	// The timeline marks the new item, and looking at it clears the mark.
	const seen = page.waitForResponse(
		(r) => r.request().method() === 'PATCH' && r.url().includes('/api/v1/stories/')
	);
	await following.getByRole('link', { name: titles.first }).click();
	await expect(page.getByText('1 new item since you last looked.')).toBeVisible();
	await expect(entry(page, titles.later).getByText('New', { exact: true })).toBeVisible();
	await seen;
	await page.reload();
	await expect(entry(page, titles.later)).toBeVisible();
	await expect(entry(page, titles.later).getByText('New', { exact: true })).toHaveCount(0);

	await page.goto('/?show=all');
	await expect(card(page, titles.first).getByText('+2 sources')).toBeVisible();
	await expect(card(page, titles.first).getByText('1 new', { exact: true })).toHaveCount(0);
});
