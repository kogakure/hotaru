import { expect, test, type Page } from '@playwright/test';
import { addItems, openDatabase, schema, setPipelineStages, subscribe } from '@hotaru/core';
import { createClient, HotaruApiError, type HotaruClient } from '@hotaru/sdk';
import { eq } from 'drizzle-orm';
import { E2E_DATABASE_PATH } from '../playwright.config.ts';
import { hydrated } from './hydrated.ts';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';

// Filters and mute words (SI-554): a rule mutes items out of the stream, search still finds them,
// and turning the rule off brings them back.
const password = 'e2e password long enough';
const user = { email: `filters-${run}@example.test`, username: `flt${run}` };

const titles = {
	recap: `Election night recap ${run}`,
	maps: `Maps of the election ${run}`,
	sponsored: `Sponsored: a VPN deal ${run}`,
	garden: `Garden notes ${run}`
};

let api: HotaruClient;
let sourceId: string;

test.beforeAll(async ({ baseURL }) => {
	await userCli(
		['create', '--email', user.email, '--name', 'Filters', '--username', user.username, '--admin'],
		password + '\n'
	);
	const token = (await userCli(['token', '--email', user.email, '--name', 'E2E write', '--write']))
		.trim()
		.split('\n')
		.at(-1)!;
	api = createClient({ baseUrl: baseURL!, token });
	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	try {
		const me = db
			.select({ id: schema.users.id })
			.from(schema.users)
			.where(eq(schema.users.email, user.email))
			.get()!;
		// The AI stages would only add noise here.
		setPipelineStages(db, me.id, { gate: false, keywords: false, dedupe: false, summarize: false });
		({
			source: { id: sourceId }
		} = subscribe(db, me.id, {
			type: 'rss',
			url: `https://filters.example.test/${run}/feed`,
			title: 'Filter test feed'
		}));
		addItems(
			db,
			sourceId,
			Object.values(titles).map((title, n) => ({
				guid: `${run}-${n}`,
				url: `https://filters.example.test/${run}/${n}`,
				title,
				excerpt: `About ${title}.`,
				publishedAt: new Date(Date.now() - n * 60_000)
			}))
		);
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

const card = (page: Page, title: string) =>
	page.getByRole('article').filter({ has: page.getByRole('heading', { name: title }) });

test('mutes a word with a preview, keeps it in search, and brings it back (SI-554)', async ({
	page
}) => {
	await logIn(page);
	await page.getByRole('link', { name: 'All', exact: true }).click();
	await expect(card(page, titles.recap)).toBeVisible();

	await page.goto('/settings/filters');
	await expect(page.getByRole('heading', { level: 1, name: 'Filters' })).toBeVisible();
	await hydrated(page);
	await page.getByLabel('Words to mute').fill('election');
	const preview = page.getByRole('status').filter({ hasText: 'This rule would hide' });
	await expect(preview).toContainText('This rule would hide 2 items.');
	await expect(page.getByRole('list', { name: 'Items it would hide' })).toContainText(titles.recap);
	await page.getByLabel('Mute for').selectOption('7');
	await page.getByRole('button', { name: 'Add rule' }).click();
	await expect(page.getByText('Added “Mute “election” anywhere”. It mutes 2 items.')).toBeVisible();
	const rule = page.getByRole('listitem', { name: 'Mute “election” anywhere' });
	await expect(rule).toContainText(/Until .+ · Mutes 2 items/);

	// Out of the stream.
	await page.goto('/?show=all');
	await expect(card(page, titles.garden)).toBeVisible();
	await expect(card(page, titles.recap)).toHaveCount(0);
	await expect(card(page, titles.maps)).toHaveCount(0);

	// Still in search, marked.
	await page.goto(`/search?q=${encodeURIComponent(`election night ${run}`)}`);
	const result = page.getByRole('article').filter({ hasText: titles.recap });
	await expect(result).toContainText('Muted by Mute “election” anywhere');

	// Off: back in the stream.
	await page.goto('/settings/filters');
	await hydrated(page);
	await page.getByRole('switch', { name: 'Mute “election” anywhere on' }).uncheck();
	await expect(
		page.getByText('“Mute “election” anywhere” is off. Its items are back.')
	).toBeVisible();
	await page.goto('/?show=all');
	await expect(card(page, titles.recap)).toBeVisible();

	// Deleting asks first.
	await page.goto('/settings/filters');
	await hydrated(page);
	await page.getByRole('button', { name: 'Delete Mute “election” anywhere' }).click();
	await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
	await expect(page.getByText('No rules yet.')).toBeVisible();
});

test('rules over the API: a source and words, preview, change and delete (SI-554)', async () => {
	const conditions = [
		{ type: 'source' as const, sourceId },
		{ type: 'text' as const, field: 'title' as const, value: 'sponsored' }
	];
	const preview = await api.previewFilter({ conditions });
	expect(preview.count).toBe(1);
	expect(preview.items.map((i) => i.title)).toEqual([titles.sponsored]);

	const rule = await api.createFilter({ name: 'No ads', conditions });
	expect(rule).toMatchObject({
		name: 'No ads',
		description: '“sponsored” in the title and from Filter test feed',
		status: 'active',
		mutedCount: 1,
		expiresAt: null
	});
	expect((await api.stream({ limit: 100 })).items.map((i) => i.title)).not.toContain(
		titles.sponsored
	);
	expect((await api.filters()).map((r) => r.id)).toContain(rule.id);

	const paused = await api.updateFilter(rule.id, { enabled: false });
	expect(paused).toMatchObject({ status: 'paused', mutedCount: 0 });

	await expect(
		api.createFilter({ conditions: [{ type: 'source', sourceId: 'not-followed' }] })
	).rejects.toMatchObject({ status: 422 } satisfies Partial<HotaruApiError>);
	await api.deleteFilter(rule.id);
	await expect(api.updateFilter(rule.id, { enabled: true })).rejects.toMatchObject({
		status: 404
	});
});

test('mutes everything from a source except one topic (without words)', async ({ page }) => {
	await logIn(page);
	await page.goto('/settings/filters');
	await hydrated(page);
	await page.getByLabel('Kind of condition 1').selectOption('source');
	await page
		.getByRole('group', { name: 'Condition 1' })
		.getByRole('combobox')
		.nth(1)
		.selectOption({ label: 'Filter test feed' });
	await page.getByRole('button', { name: 'And …' }).click();
	await page.getByLabel('Kind of condition 2').selectOption('without');
	await page.getByLabel('Words to keep').fill('election');
	await page.getByRole('group', { name: 'Condition 2' }).getByLabel('Where').selectOption('title');
	const preview = page.getByRole('status').filter({ hasText: 'This rule would hide' });
	await expect(preview).toContainText('This rule would hide 2 items.');
	await page.getByRole('button', { name: 'Add rule' }).click();
	const name = 'Mute from Filter test feed and without “election” in the title';
	await expect(page.getByText(`Added “${name}”. It mutes 2 items.`)).toBeVisible();

	// The topic stays, the rest of the source is muted.
	await page.goto('/?show=all');
	await expect(card(page, titles.recap)).toBeVisible();
	await expect(card(page, titles.maps)).toBeVisible();
	await expect(card(page, titles.garden)).toHaveCount(0);
	await expect(card(page, titles.sponsored)).toHaveCount(0);

	// Editing shows the condition as it was saved.
	await page.goto('/settings/filters');
	await hydrated(page);
	await page.getByRole('button', { name: `Edit ${name}` }).click();
	await expect(page.getByLabel('Kind of condition 2')).toHaveValue('without');
	await expect(page.getByLabel('Words to keep')).toHaveValue('election');
	await page.getByRole('button', { name: 'Cancel' }).click();
	await page.getByRole('button', { name: `Delete ${name}` }).click();
	await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
	await expect(page.getByText('No rules yet.')).toBeVisible();
});
