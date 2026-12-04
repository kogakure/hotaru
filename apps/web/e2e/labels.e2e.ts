import { expect, test, type Page } from '@playwright/test';
import { addItems, openDatabase, schema, setPipelineStages, subscribe } from '@hotaru/core';
import { and, eq } from 'drizzle-orm';
import { E2E_DATABASE_PATH } from '../playwright.config.ts';
import { hydrated } from './hydrated.ts';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';

// Your Signal / Facts / Hype labels against the AI's scores (SI-545). The scores are written
// straight into the database, as the gate would.
const password = 'e2e password long enough';
const user = { email: `labels-${run}@example.test`, username: `lab${run}` };

const titles = {
	launch: `Label test launch ${run}`,
	essay: `Label test essay ${run}`
};

test.beforeAll(async () => {
	await userCli(
		['create', '--email', user.email, '--name', 'Labels', '--username', user.username, '--admin'],
		password + '\n'
	);
	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	try {
		const me = db
			.select({ id: schema.users.id })
			.from(schema.users)
			.where(eq(schema.users.email, user.email))
			.get()!;
		setPipelineStages(db, me.id, { gate: false });
		const { source } = subscribe(db, me.id, {
			type: 'rss',
			url: `https://labels.example.test/${run}/feed`,
			title: 'Label test feed'
		});
		addItems(
			db,
			source.id,
			Object.values(titles).map((title, n) => ({
				guid: `${run}-${n}`,
				url: `https://labels.example.test/${run}/${n}`,
				title,
				excerpt: `About ${title}.`,
				publishedAt: new Date(Date.now() - n * 60_000)
			}))
		);
		// The AI calls the launch hype with little signal.
		for (const [title, scores] of [
			[titles.launch, { signal: 0.2, facts: 0.3, hype: 0.9 }],
			[titles.essay, { signal: 0.8, facts: 0.7, hype: 0.1 }]
		] as const) {
			const item = db
				.select({ id: schema.items.id })
				.from(schema.items)
				.where(eq(schema.items.title, title))
				.get()!;
			db.update(schema.userItems)
				.set(scores)
				.where(and(eq(schema.userItems.userId, me.id), eq(schema.userItems.itemId, item.id)))
				.run();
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
	await page.getByRole('link', { name: 'All', exact: true }).click();
	await hydrated(page);
}

const card = (page: Page, title: string) =>
	page.getByRole('article').filter({ has: page.getByRole('heading', { name: title }) });
const toggle = (page: Page, title: string, name: string) =>
	card(page, title).getByRole('button', { name: new RegExp(`^My label: ${name}`) });
/** The PATCH that changes labels; opening an item sends one of its own, to read it. */
const saved = (page: Page) =>
	page.waitForResponse(
		(r) =>
			r.request().method() === 'PATCH' &&
			r.url().includes('/items/') &&
			'labels' in ((r.request().postDataJSON() as object | null) ?? {})
	);

test('labels an item on its card, and lists where the AI disagrees (SI-545)', async ({ page }) => {
	await logIn(page);

	// You call the launch Signal: the AI disagrees on Signal (20) and Hype (90).
	const signal = toggle(page, titles.launch, 'Signal');
	await expect(signal).toHaveAttribute('aria-pressed', 'false');
	const patch = saved(page);
	await signal.click();
	expect((await patch).request().postDataJSON()).toEqual({ labels: ['signal'] });
	await expect(toggle(page, titles.launch, 'Signal')).toHaveAttribute('aria-pressed', 'true');
	await expect(toggle(page, titles.launch, 'Signal')).toHaveAccessibleName(
		'My label: Signal, the AI disagrees'
	);
	await expect(toggle(page, titles.launch, 'Hype')).toHaveAccessibleName(
		'My label: Hype, the AI disagrees'
	);

	// The essay: you agree on all three.
	const facts = saved(page);
	await toggle(page, titles.essay, 'Signal').click();
	await facts;
	const both = saved(page);
	await toggle(page, titles.essay, 'Facts').click();
	await both;

	// Labels stay after a reload.
	await page.reload();
	await expect(toggle(page, titles.launch, 'Signal')).toHaveAttribute('aria-pressed', 'true');
	await expect(toggle(page, titles.essay, 'Facts')).toHaveAttribute('aria-pressed', 'true');

	await page.goto('/settings/labels');
	await expect(page.getByRole('heading', { level: 1, name: 'Labels' })).toBeVisible();
	// 6 verdicts compared: the essay's 3 agree, and the launch's Facts (both say no).
	await expect(page.getByText('4 of 6', { exact: true })).toBeVisible();
	const list = page.getByRole('region', { name: 'Disagreements' });
	await expect(list.getByRole('link', { name: titles.launch })).toBeVisible();
	await expect(list.getByRole('link', { name: titles.essay })).toHaveCount(0);
	await expect(list.getByText('You: yes · AI: 20')).toBeVisible();

	// The reader offers the same toggles; taking the label back clears the disagreement.
	await list.getByRole('link', { name: titles.launch }).click();
	await expect(page.getByRole('heading', { level: 1, name: titles.launch })).toBeVisible();
	const off = saved(page);
	await page.getByRole('button', { name: /^My label: Signal/ }).click();
	expect((await off).request().postDataJSON()).toEqual({ labels: [] });
	await page.goto('/settings/labels');
	await expect(page.getByText('None: the AI agrees with every label you set.')).toBeVisible();
});
