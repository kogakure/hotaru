import { expect, test, type Page } from '@playwright/test';
import { addItems, openDatabase, subscribe } from '@hotaru/core';
import { createClient, HotaruApiError, type HotaruClient } from '@hotaru/sdk';
import { E2E_DATABASE_PATH } from '../playwright.config.ts';
import { signIn } from './sign-in.ts';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';

const password = 'e2e password long enough';
const user = { email: `pipeline-${run}@example.test`, username: `pl${run}` };

/**
 * How long to wait for a queued item to finish. In a full e2e run, other specs' items share the one
 * pipeline, so a run can wait behind theirs.
 */
const PIPELINE_WAIT = 45_000;

let api: HotaruClient;
let itemId: string;

test.beforeAll(async ({ baseURL }) => {
	await userCli(
		['create', '--email', user.email, '--name', 'Pipeline', '--username', user.username, '--admin'],
		password + '\n'
	);
	const token = (await userCli(['token', '--email', user.email, '--name', 'E2E write', '--write']))
		.trim()
		.split('\n')
		.at(-1)!;
	api = createClient({ baseUrl: baseURL!, token });
	const { user: me } = await api.me();
	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	try {
		const { source } = subscribe(db, me.id, {
			type: 'rss',
			url: `https://pipeline.example.test/${run}/feed`,
			title: 'Pipeline test feed'
		});
		addItems(db, source.id, [
			{
				guid: `${run}-1`,
				url: `https://pipeline.example.test/${run}/1`,
				title: 'Pipeline test item',
				publishedAt: new Date()
			}
		]);
	} finally {
		sqlite.close();
	}
	itemId = (await api.stream()).items[0]!.itemId;
});

/**
 * Signs in through Better Auth's email endpoint, not the form: the form's limit and the
 * username endpoint's (5 a minute) are used up by the other e2e tests.
 */
async function logIn(page: Page) {
	await signIn(page.request, user.email, password);
}

test('extracts each new item’s text, and runs an item again on request, over the API', async () => {
	test.setTimeout(120_000);
	const execution = async () => (await api.pipeline()).executions.find((e) => e.itemId === itemId);
	const first = await api.pipeline();
	expect(first.stages).toEqual([
		{ name: 'extract', label: 'Extract text', scope: 'item', paid: false, enabled: true },
		{ name: 'gate', label: 'Gate', scope: 'user', paid: true, enabled: true },
		{ name: 'keywords', label: 'Keywords', scope: 'user', paid: true, enabled: true },
		{ name: 'dedupe', label: 'Dedupe', scope: 'item', paid: true, enabled: true },
		{ name: 'summarize', label: 'Summarize', scope: 'item', paid: true, enabled: true },
		{ name: 'research', label: 'Research', scope: 'user', paid: true, enabled: true }
	]);

	// The test wrote the item straight into the database, which the pipeline only notices at its
	// next round (every 30 seconds). Running it now is quicker. Its page can't be reached, so the
	// feed's text stays.
	for (const run of [1, 2]) {
		// The first time, the pipeline's own round may have queued it just before (409).
		await api.rerunPipeline(itemId).catch((error: unknown) => {
			if (!(run === 1 && error instanceof HotaruApiError && error.status === 409)) throw error;
		});
		await expect
			.poll(
				async () => {
					const current = await execution();
					return current?.status === 'done' && current.runs >= run;
				},
				{ timeout: PIPELINE_WAIT }
			)
			.toBe(true);
	}
	expect((await execution())?.steps).toMatchObject([
		{ stage: 'extract', status: 'done', note: expect.stringMatching(/^Feed text · \d+ words · /) },
		// The item has a title and no text: the gate's rule filters it out without a model call.
		{
			stage: 'gate',
			status: 'done',
			note: expect.stringMatching(/^Filtered: \d+ characters of text$/)
		},
		{ stage: 'keywords', status: 'skipped', note: 'Filtered out by the gate' },
		{ stage: 'dedupe', status: 'skipped', note: 'Filtered out by the gate' },
		{ stage: 'summarize', status: 'skipped', note: 'Filtered out by the gate' },
		{ stage: 'research', status: 'skipped', note: 'Filtered out by the gate' }
	]);
	expect((await api.pipeline()).extractionFailures).toContainEqual(
		expect.objectContaining({ title: 'Pipeline test feed', failed: 1, items: 1 })
	);

	await expect(api.setPipelineStages({ rank: true })).rejects.toMatchObject({
		status: 400
	} satisfies Partial<HotaruApiError>);
	await expect(api.rerunPipeline('no-such-item')).rejects.toMatchObject({ status: 404 });
});

test('shows the pipeline under Settings → Executions', async ({ page }) => {
	await logIn(page);
	await page.goto('/settings');
	await page
		.getByRole('main')
		.getByRole('link', { name: /Executions/ })
		.click();
	await expect(page.getByRole('heading', { level: 1, name: 'Executions' })).toBeVisible();
	await expect(
		page.getByRole('switch', { name: /Extract text/ }).or(page.getByLabel(/Extract text/))
	).toBeVisible();
	await expect(page.getByRole('heading', { name: 'Extraction failures' })).toBeVisible();

	const row = page.getByRole('row').filter({ hasText: 'Pipeline test item' });
	await expect(row).toBeVisible();
	await row.getByRole('button', { name: /Run again/ }).click();
	await expect(page.getByRole('status').filter({ hasText: 'Queued again' })).toBeVisible();
	await expect
		.poll(
			async () => {
				await page.reload();
				return row.getByText('Done', { exact: true }).isVisible();
			},
			{ timeout: PIPELINE_WAIT }
		)
		.toBe(true);
	await expect(row).toContainText(/Run \d/);
	await expect(row).toContainText('Extract text: done');

	await page.getByRole('link', { name: /Failed/ }).click();
	await expect(page.getByText('No failed items.')).toBeVisible();
});
