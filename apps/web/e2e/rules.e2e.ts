import { expect, test, type Page } from '@playwright/test';
import { addItems, openDatabase, schema, setPipelineStages, subscribe } from '@hotaru/core';
import { createClient, HotaruApiError, type HotaruClient } from '@hotaru/sdk';
import { eq } from 'drizzle-orm';
import { E2E_DATABASE_PATH } from '../playwright.config.ts';
import { hydrated } from './hydrated.ts';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';

// Rules (docs/rules.md): a rule marks new items read and stars them; items already there stay as
// they are. Saving to Raindrop needs a connection.
const password = 'e2e password long enough';
const user = { email: `rules-${run}@example.test`, username: `rul${run}` };

let api: HotaruClient;
let sourceId: string;

/** New items arriving from the feed, as the fetcher hands them out. */
function arrive(...titles: string[]) {
	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	try {
		addItems(
			db,
			sourceId,
			titles.map((title) => ({
				guid: `${run}-${title}`,
				url: `https://rules.example.test/${run}/${encodeURIComponent(title)}`,
				title,
				publishedAt: new Date()
			}))
		);
	} finally {
		sqlite.close();
	}
}

const entry = async (title: string) =>
	(await api.stream({ limit: 100 })).items.find((i) => i.title === title);

test.beforeAll(async ({ baseURL }) => {
	await userCli(
		['create', '--email', user.email, '--name', 'Rules', '--username', user.username, '--admin'],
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
			url: `https://rules.example.test/${run}/feed`,
			title: 'Rules test feed'
		}));
	} finally {
		sqlite.close();
	}
	arrive(`Fireflies before ${run}`);
});

async function logIn(page: Page) {
	await page.goto('/login');
	await page.getByLabel('Email or username').fill(user.username);
	await page.getByLabel('Password').fill(password);
	await page.getByRole('button', { name: 'Log in' }).click();
	await expect(page.getByRole('heading', { level: 1, name: 'Stream' })).toBeVisible();
	await hydrated(page);
}

test('a rule marks new items read and stars them, and leaves the old ones', async ({ page }) => {
	await logIn(page);
	await page.goto('/settings/rules');
	await expect(page.getByRole('heading', { level: 1, name: 'Rules' })).toBeVisible();
	await hydrated(page);

	// Without Raindrop, the rule can't save there.
	await expect(page.getByRole('switch', { name: /Save to Raindrop\.io/ })).toBeDisabled();

	await page.getByLabel('Words', { exact: true }).fill('fireflies');
	await expect(
		page.getByRole('status').filter({ hasText: 'These conditions match' })
	).toContainText('These conditions match 1 item in your stream now.');
	await page.getByRole('switch', { name: 'Mark as read' }).check();
	await page.getByRole('switch', { name: 'Star', exact: true }).check();
	await page.getByRole('button', { name: 'Add rule' }).click();
	const name = 'Mark as read and star: “fireflies” anywhere';
	await expect(page.getByText(`Added “${name}”. It runs on new items from now on.`)).toBeVisible();
	await expect(page.getByRole('listitem', { name })).toContainText('On · Ran on no items yet');

	// The item already there stays as it was; a new one is read and starred.
	arrive(`Fireflies after ${run}`, `Glow worms ${run}`);
	expect(await entry(`Fireflies before ${run}`)).toMatchObject({ readAt: null, starredAt: null });
	const after = await entry(`Fireflies after ${run}`);
	expect(after?.readAt).not.toBeNull();
	expect(after?.starredAt).not.toBeNull();
	expect(await entry(`Glow worms ${run}`)).toMatchObject({ readAt: null, starredAt: null });

	await page.reload();
	await hydrated(page);
	await expect(page.getByRole('listitem', { name })).toContainText(/On · Ran on 1 item, last /);

	// Off: new items are left alone.
	await page.getByRole('switch', { name: `${name} on` }).uncheck();
	await expect(page.getByText(`“${name}” is off.`)).toBeVisible();
	arrive(`Fireflies paused ${run}`);
	expect(await entry(`Fireflies paused ${run}`)).toMatchObject({ readAt: null, starredAt: null });

	// Deleting asks first.
	await page.getByRole('button', { name: `Delete ${name}` }).click();
	await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
	await expect(page.getByText('No rules yet.')).toBeVisible();
});

test('rules over the API: create, change, refuse Raindrop without a connection', async () => {
	const conditions = [{ type: 'source' as const, sourceId }];
	const rule = await api.createActionRule({ conditions, actions: [{ type: 'star' }] });
	expect(rule).toMatchObject({
		name: 'Star: from Rules test feed',
		actionsDescription: 'star',
		status: 'active',
		appliedCount: 0
	});
	expect((await api.actionRules()).map((r) => r.id)).toContain(rule.id);
	expect(await api.updateActionRule(rule.id, { enabled: false })).toMatchObject({
		status: 'paused'
	});
	await expect(
		api.createActionRule({ conditions, actions: [{ type: 'raindrop' }] })
	).rejects.toMatchObject({ status: 422 } satisfies Partial<HotaruApiError>);
	await api.deleteActionRule(rule.id);
	await expect(api.updateActionRule(rule.id, { enabled: true })).rejects.toMatchObject({
		status: 404
	});
});
