import { expect, test, type Page } from '@playwright/test';
import { addItems, openDatabase, subscribe } from '@hotaru/core';
import { createClient, HotaruApiError, type HotaruClient } from '@hotaru/sdk';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { E2E_DATABASE_PATH } from '../playwright.config.ts';
import { signIn } from './sign-in.ts';
import { run } from './run.ts';

// The AI gate (SI-539), against the fake OpenRouter in fake-openrouter.ts: jev finds an item
// whose title starts with "Filler" not worth reading (12 %), everything else worth it (88 %).

const cli = fileURLToPath(new URL('../../../packages/core/scripts/user.ts', import.meta.url));
const env = { ...process.env, DATABASE_PATH: E2E_DATABASE_PATH };
const password = 'e2e password long enough';
const user = { email: `gate-${run}@example.test`, username: `gt${run}` };
const TEXT = '<p>A long enough article about typography, light and the night sky. '.repeat(3);

let api: HotaruClient;
const ids: Record<string, string> = {};

test.describe.configure({ mode: 'serial' });

/**
 * Runs the user CLI without blocking the worker: execFileSync froze the event loop past the
 * server's 5 s keep-alive, so the next request reused a closed socket ("other side closed").
 */
function cliRun(args: string[], input = ''): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = execFile('node', [cli, ...args], { env, encoding: 'utf8' }, (error, stdout) =>
			error ? reject(error) : resolve(stdout)
		);
		child.stdin?.end(input);
	});
}

test.beforeAll(async ({ baseURL }) => {
	await cliRun(
		['create', '--email', user.email, '--name', 'Gate', '--username', user.username, '--admin'],
		password + '\n'
	);
	const token = (await cliRun(['token', '--email', user.email, '--name', 'E2E write', '--write']))
		.trim()
		.split('\n')
		.at(-1)!;
	api = createClient({ baseUrl: baseURL!, token });
	const { user: me } = await api.me();
	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	try {
		const feed = (name: string, titles: string[], text = TEXT) => {
			const { source } = subscribe(db, me.id, {
				type: 'rss',
				url: `https://gate.example.test/${run}/${name}`,
				title: name
			});
			addItems(
				db,
				source.id,
				titles.map((title, i) => ({
					guid: `${name}-${i}`,
					url: `https://gate.example.test/${run}/${name}/${i}`,
					title,
					content: text,
					publishedAt: new Date(Date.now() - i * 60_000)
				}))
			);
		};
		feed('Gate feed', ['Worth reading', 'Filler post']);
		feed('Teaser feed', ['A teaser'], '<p>More on our site.</p>');
		feed('Favorite podcast', ['Filler episode']);
	} finally {
		sqlite.close();
	}
	for (const item of (await api.stream()).items) ids[item.title] = item.itemId;
});

/** Runs the pipeline for every item now, instead of waiting for its round, and waits for it. */
async function gateAll() {
	for (const itemId of Object.values(ids))
		await api.rerunPipeline(itemId).catch((error: unknown) => {
			// The pipeline's own round may have queued it just before.
			if (!(error instanceof HotaruApiError && error.status === 409)) throw error;
		});
	await expect
		.poll(
			async () => {
				const { executions } = await api.pipeline({ limit: 50 });
				return Object.values(ids).every((id) =>
					executions.some(
						(e) =>
							e.itemId === id &&
							e.status === 'done' &&
							e.steps.some((s) => s.stage === 'gate' && s.status === 'done')
					)
				);
			},
			{ timeout: 30_000 }
		)
		.toBe(true);
}

async function logIn(page: Page) {
	await signIn(page.request, user.email, password);
}

const titles = (items: { title: string }[]) => items.map((item) => item.title).sort();

test('filters items out of the stream and keeps them in Filtered, with the reason', async () => {
	await gateAll();

	expect(titles((await api.stream()).items)).toEqual(['Worth reading']);
	const filtered = await api.stream({ filtered: true });
	expect(filtered.filteredCount).toBe(3);
	expect(filtered.items).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				title: 'Filler post',
				gate: 'filtered',
				gateReason: 'worth',
				worth: 0.12
			}),
			expect.objectContaining({
				title: 'A teaser',
				gate: 'filtered',
				gateReason: 'empty',
				worth: null
			})
		])
	);

	// Still found in search.
	const { results } = await api.search({ q: 'filler' });
	expect(titles(results)).toEqual(['Filler episode', 'Filler post']);

	// A lower threshold lets the filler through at once, without asking jev again.
	expect(await api.setGateSettings({ threshold: 0.1 })).toMatchObject({
		threshold: 0.1,
		filteredCount: 1
	});
	expect(titles((await api.stream()).items)).toEqual([
		'Filler episode',
		'Filler post',
		'Worth reading'
	]);
	await api.setGateSettings({ threshold: 0.35 });

	await expect(api.setGateSettings({ threshold: 2 })).rejects.toMatchObject({ status: 400 });
	expect(await api.gateSettings()).toMatchObject({ interests: '', threshold: 0.35 });
});

test('the Filtered view says why, and “always show” brings a source’s items back', async ({
	page
}) => {
	await logIn(page);
	await page.goto('/?show=filtered');
	await expect(page.getByRole('heading', { level: 1, name: 'Stream' })).toBeVisible();
	await expect(page.getByText('3 filtered out by the gate, newest first')).toBeVisible();
	await expect(page.getByRole('article', { name: 'Filler post' })).toContainText(
		'Filtered out: worth 12 %, below your threshold of 35 %'
	);
	await expect(page.getByRole('article', { name: 'A teaser' })).toContainText(
		'Filtered out: too little text to judge'
	);

	await page.goto('/sources');
	const row = page.getByRole('row', { name: /Favorite podcast/ });
	await row.getByRole('button', { name: /Edit/ }).click();
	await page.getByRole('switch', { name: /Always show/ }).check();
	await page.getByRole('button', { name: 'Save' }).click();
	await expect(page.getByRole('status').filter({ hasText: /Saved/ })).toBeVisible();

	await page.goto('/');
	await expect(page.getByRole('article', { name: 'Filler episode' })).toBeVisible();
	await expect(page.getByRole('article', { name: 'Filler episode' })).not.toContainText(
		'Filtered out'
	);
	await expect(page.getByRole('article', { name: 'Filler post' })).toHaveCount(0);

	// The header's count leads to the Filtered view.
	await page.getByRole('link', { name: '2 filtered out' }).click();
	await expect(page).toHaveURL(/show=filtered/);
	await expect(page.getByRole('article', { name: 'Filler post' })).toBeVisible();
});

test('Settings → Gate keeps the interests and the threshold', async ({ page }) => {
	await logIn(page);
	await page.goto('/settings');
	await page.getByRole('main').getByRole('link', { name: /Gate/ }).click();
	await expect(page.getByRole('heading', { level: 1, name: 'Gate' })).toBeVisible();
	await expect(page.getByText(/2 items are filtered out of your stream/)).toBeVisible();

	await page.getByLabel('One per line').fill('Typography\nThe night sky');
	await expect(page.getByText('2 of 50 interests.')).toBeVisible();
	await page.getByLabel(/Filter out items below this worth/).fill('50');
	await page.getByRole('button', { name: 'Save' }).click();
	await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();

	// Saving sorts the interests.
	await expect(page.getByLabel('One per line')).toHaveValue('The night sky\nTypography');
	expect(await api.gateSettings()).toMatchObject({
		interests: 'The night sky\nTypography',
		readerInterests: ['The night sky', 'Typography'],
		threshold: 0.5
	});
	await page.reload();
	await expect(page.getByLabel(/Filter out items below this worth/)).toHaveValue('50');
});
