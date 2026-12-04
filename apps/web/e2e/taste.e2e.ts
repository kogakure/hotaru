import { expect, test, type Page } from '@playwright/test';
import {
	addItems,
	assignKeywords,
	openDatabase,
	schema,
	setPipelineStages,
	subscribe,
	updateItemState
} from '@hotaru/core';
import { eq } from 'drizzle-orm';
import { E2E_DATABASE_PATH } from '../playwright.config.ts';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';

// The feedback loop (SI-546): votes nudge weights in a taste review, larger changes are proposed,
// and every change can be undone. The votes are written straight into the database.
const password = 'e2e password long enough';
const user = { email: `taste-${run}@example.test`, username: `taste${run}` };
const keyword = `Fireflies ${run}`;

test.beforeAll(async () => {
	await userCli(
		['create', '--email', user.email, '--name', 'Taste', '--username', user.username, '--admin'],
		password + '\n'
	);
	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	try {
		const me = db
			.select({ id: schema.users.id })
			.from(schema.users)
			.where(eq(schema.users.email, user.email))
			.get()!;
		// The keyword stage would replace the test's keyword with the fake model's "Night sky".
		setPipelineStages(db, me.id, { gate: false, keywords: false });
		const { source } = subscribe(db, me.id, {
			type: 'rss',
			url: `https://taste.example.test/${run}/feed`,
			title: 'Taste test feed'
		});
		addItems(
			db,
			source.id,
			Array.from({ length: 5 }, (_, n) => ({
				guid: `${run}-${n}`,
				url: `https://taste.example.test/${run}/${n}`,
				title: `Taste test item ${n}`,
				publishedAt: new Date(Date.now() - (n + 1) * 60_000)
			}))
		);
		const ids = db
			.select({ id: schema.items.id })
			.from(schema.items)
			.where(eq(schema.items.sourceId, source.id))
			.all();
		for (const { id } of ids) {
			assignKeywords(db, me.id, id, [keyword], new Date());
			updateItemState(db, me.id, id, { vote: 1 });
		}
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

test('a taste review nudges weights, proposes more, and every change can be undone (SI-546)', async ({
	page
}) => {
	await logIn(page);
	await page.goto('/settings/taste');
	await expect(page.getByRole('heading', { level: 1, name: 'Taste' })).toBeVisible();
	await expect(page.getByText('No reviews yet.')).toBeVisible();

	await page.getByRole('button', { name: 'Review now' }).click();
	await expect(page.getByRole('status')).toHaveText('Reviewed.');
	const reviews = page.getByRole('region', { name: 'Reviews' });
	await expect(reviews.getByText(/^5 votes and 0 labels since/)).toBeVisible();
	await expect(reviews.getByText(`Adjusted: ${keyword} 0 → +10`, { exact: false })).toBeVisible();

	// Five upvotes: a nudge of +10, and +30 more proposed.
	const proposals = page.getByRole('region', { name: 'Proposals' });
	const proposal = proposals.getByRole('listitem').filter({ hasText: `${keyword} +10 → +40` });
	await expect(proposal).toBeVisible();
	await proposal.getByRole('button', { name: 'Apply' }).click();
	await expect(proposal).toHaveCount(0);
	// The source got a proposal too: five upvotes from one feed.
	await expect(proposals.getByText('Taste test feed 1.1 → 1.5')).toBeVisible();

	const log = page.getByRole('region', { name: 'Changes' });
	const applied = log.getByRole('listitem').filter({ hasText: `${keyword} +10 → +40` });
	await expect(applied).toContainText('Applied');
	await applied.getByRole('button', { name: 'Undo' }).click();
	await expect(applied).toContainText('Undone');

	// The keyword is back at the nudged weight.
	const response = await page.request.get('/api/v1/keywords');
	const { keywords } = (await response.json()) as { keywords: { name: string; weight: number }[] };
	expect(keywords.find((k) => k.name === keyword)?.weight).toBe(10);
});
