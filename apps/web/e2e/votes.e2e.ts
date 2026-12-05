import { expect, test, type Page, itemSaved, written } from './test.ts';
import {
	addItems,
	openDatabase,
	setPipelineStages,
	subscribe,
	votes,
	type NewItem
} from '@hotaru/core';
import { createClient } from '@hotaru/sdk';
import { E2E_DATABASE_PATH } from '../playwright.config.ts';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';

const password = 'e2e password long enough';
const user = { email: `votes-${run}@example.test`, username: `vote${run}` };
let userId: string;

const item = (n: number): NewItem => ({
	guid: `${run}-${n}`,
	url: `https://votes.example.test/${run}/${n}`,
	title: `Vote test item ${n}`,
	excerpt: `The excerpt of item ${n}.`,
	content: `<p>The full text of item ${n}.</p>`,
	publishedAt: new Date(Date.now() - n * 60_000)
});

test.beforeAll(async ({ baseURL }) => {
	await userCli(
		['create', '--email', user.email, '--name', 'Votes', '--username', user.username],
		password + '\n'
	);
	const token = (await userCli(['token', '--email', user.email, '--name', 'E2E read']))
		.trim()
		.split('\n')
		.at(-1)!;
	const { user: me } = await createClient({ baseUrl: baseURL!, token }).me();
	userId = me.id;
	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	try {
		// The gate (SI-539) would filter out items this short; this test isn't about it.
		setPipelineStages(db, me.id, { gate: false });
		const { source } = subscribe(db, me.id, {
			type: 'rss',
			url: `https://votes.example.test/${run}/feed`,
			title: 'Vote test feed'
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
	// All items, so voted and opened items stay in view.
	await page.getByRole('link', { name: 'All', exact: true }).click();
	await expect(card(page, 3)).toBeVisible();
}

const card = (page: Page, n: number) =>
	page.getByRole('article').filter({ hasText: `Vote test item ${n}` });
const up = (page: Page, n: number) =>
	card(page, n).getByRole('button', { name: 'More of this', exact: true });
const down = (page: Page, n: number) =>
	card(page, n).getByRole('button', { name: /^Less of this/ });
const saved = (page: Page) => itemSaved(page, 'vote', 'voteReason');

function storedVotes() {
	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	try {
		return votes(db, userId);
	} finally {
		sqlite.close();
	}
}

test('votes on cards, with a reason on a downvote, stay after a reload (SI-544)', async ({
	page
}) => {
	await logIn(page);

	// More of this on item 1.
	let save = saved(page);
	await up(page, 1).click();
	await save;
	await expect(up(page, 1)).toHaveAttribute('aria-pressed', 'true');
	await expect(card(page, 1).getByRole('group', { name: 'Why less of this?' })).toHaveCount(0);

	// Voting selected item 1; j moves to item 2, and - votes it down. The card asks why.
	await page.keyboard.press('j');
	save = saved(page);
	await page.keyboard.press('-');
	await save;
	await expect(down(page, 2)).toHaveAttribute('aria-pressed', 'true');
	const why = card(page, 2).getByRole('group', { name: 'Why less of this?' });
	await expect(why).toBeVisible();
	save = saved(page);
	await why.getByRole('button', { name: 'Clickbait' }).click();
	await save;
	await expect(why).toHaveCount(0);
	await expect(down(page, 2)).toHaveAccessibleName('Less of this: Clickbait');

	await page.reload();
	await expect(up(page, 1)).toHaveAttribute('aria-pressed', 'true');
	await expect(down(page, 2)).toHaveAttribute('aria-pressed', 'true');
	await expect(down(page, 2)).toHaveAccessibleName('Less of this: Clickbait');
	expect(storedVotes()).toMatchObject([
		{ vote: -1, reason: 'clickbait' },
		{ vote: 1, reason: null }
	]);

	// The same vote again takes it back; the other vote turns it around and drops the reason.
	save = saved(page);
	await up(page, 1).click();
	await save;
	await expect(up(page, 1)).toHaveAttribute('aria-pressed', 'false');
	save = saved(page);
	await up(page, 2).click();
	await save;
	await expect(up(page, 2)).toHaveAttribute('aria-pressed', 'true');
	await expect(down(page, 2)).toHaveAttribute('aria-pressed', 'false');
	await written(page);
	expect(storedVotes()).toMatchObject([{ vote: 1, reason: null }]);
});

test('the reader votes too, and Skip closes the question without a reason', async ({ page }) => {
	await logIn(page);
	await card(page, 3).getByRole('link', { name: 'Vote test item 3' }).click();
	const reader = page.locator('.reader');
	await expect(reader.getByRole('heading', { level: 1, name: 'Vote test item 3' })).toBeVisible();

	const save = saved(page);
	await reader.getByRole('button', { name: 'Less of this (-)' }).click();
	await save;
	const why = reader.getByRole('group', { name: 'Why less of this?' });
	await expect(why).toBeVisible();
	await why.getByRole('button', { name: 'Skip' }).click();
	await expect(why).toHaveCount(0);
	await expect(reader.getByRole('button', { name: 'Less of this (-)' })).toHaveAttribute(
		'aria-pressed',
		'true'
	);

	await page.keyboard.press('Escape');
	await expect(down(page, 3)).toHaveAttribute('aria-pressed', 'true');
	await written(page);
	expect(storedVotes().find((v) => v.vote === -1)).toMatchObject({ reason: null });
});
