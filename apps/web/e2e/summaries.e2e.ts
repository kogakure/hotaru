import { expect, test, type Cookie, type Page } from '@playwright/test';
import { addItems, openDatabase, subscribe } from '@hotaru/core';
import { createClient, HotaruApiError, type HotaruClient } from '@hotaru/sdk';
import { E2E_DATABASE_PATH } from '../playwright.config.ts';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';

// AI summaries (SI-536), against the fake OpenRouter in fake-openrouter.ts: it summarizes an
// item as "Summary of <title>." with two key points, and says the item is German when its text
// has "Deutsch". Items the gate filters out ("Filler…") and items with little text get none.

const password = 'e2e password long enough';
const user = { email: `summaries-${run}@example.test`, username: `sm${run}` };
const ARTICLE =
	'<p>Ein langer Artikel auf Deutsch über Typografie, Licht und den Nachthimmel. '.repeat(8);

/** Enough for the gate (50 characters), too little for a summary (400). */
const TEASER =
	'<p>A teaser with more on our site, read it there. It says a little about the night sky and the light of fireflies, and then it stops.</p>';

let api: HotaruClient;
const ids: Record<string, string> = {};

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ baseURL }) => {
	await userCli(
		[
			'create',
			'--email',
			user.email,
			'--name',
			'Summaries',
			'--username',
			user.username,
			'--admin'
		],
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
			url: `https://summaries.example.test/${run}/feed`,
			title: 'Summary feed'
		});
		addItems(
			db,
			source.id,
			[
				{ title: 'Long article', content: ARTICLE },
				{ title: 'Filler article', content: ARTICLE },
				{ title: 'Short teaser', content: TEASER, excerpt: 'A teaser with more on our site.' }
			].map((item, i) => ({
				...item,
				guid: `item-${i}`,
				url: `https://summaries.example.test/${run}/${i}`,
				publishedAt: new Date(Date.now() - i * 60_000)
			}))
		);
	} finally {
		sqlite.close();
	}
	for (const item of (await api.stream()).items) ids[item.title] = item.itemId;
});

/** Runs the pipeline for every item now, instead of waiting for its round, and waits for it. */
async function summarizeAll() {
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
							e.status !== 'queued' &&
							e.status !== 'running' &&
							e.steps.some((s) => s.stage === 'summarize')
					)
				);
			},
			{ timeout: 30_000 }
		)
		.toBe(true);
}

/**
 * Signs in once for the whole file, through Better Auth's email endpoint, and reuses the session.
 * Sign-ins share one rate-limit bucket across the e2e run (5 a minute, no client IP in tests),
 * so when it's used up, this waits as long as the answer says and tries again.
 */
let session: Cookie[] = [];
test.beforeAll(async ({ browser, baseURL }) => {
	test.setTimeout(150_000);
	const context = await browser.newContext({ baseURL });
	try {
		for (let attempt = 1; ; attempt++) {
			const res = await context.request.post('/api/auth/sign-in/email', {
				data: { email: user.email, password }
			});
			if (res.status() === 429 && attempt < 4) {
				const seconds = Number(res.headers()['x-retry-after'] ?? res.headers()['retry-after']);
				await new Promise((done) =>
					setTimeout(done, (Number.isFinite(seconds) ? seconds + 1 : 20) * 1000)
				);
				continue;
			}
			expect(res.ok()).toBe(true);
			break;
		}
		session = await context.cookies();
	} finally {
		await context.close();
	}
});

async function logIn(page: Page) {
	await page.context().addCookies(session);
}

test('summarizes items that passed the gate, in the chosen language, over the API', async () => {
	expect(await api.summarySettings()).toEqual({ language: 'en', defaultLanguage: 'en' });
	await expect(
		api.setSummarySettings({ language: 'xx' } as unknown as { language: 'en' })
	).rejects.toMatchObject({ status: 400 } satisfies Partial<HotaruApiError>);

	await summarizeAll();

	const { executions } = await api.pipeline({ limit: 50 });
	const step = (title: string) =>
		executions.find((e) => e.itemId === ids[title])?.steps.find((s) => s.stage === 'summarize');
	expect(step('Long article')).toMatchObject({
		status: 'done',
		note: 'en from de · 2 key points (openai/gpt-6-luna-e2e)'
	});
	expect(step('Filler article')).toMatchObject({
		status: 'skipped',
		note: 'Filtered out by the gate'
	});
	expect(step('Short teaser')).toMatchObject({
		status: 'skipped',
		note: expect.stringMatching(/^Too little text: \d+ characters$/)
	});

	const stream = (await api.stream()).items;
	expect(stream.find((i) => i.title === 'Long article')?.summary).toBe('Summary of Long article.');
	expect(stream.find((i) => i.title === 'Short teaser')?.summary).toBeNull();
	expect(await api.item(ids['Long article']!)).toMatchObject({
		summary: 'Summary of Long article.',
		keyPoints: ['The first key point.', 'The second key point.'],
		summaryLanguage: 'en',
		originalLanguage: 'de'
	});

	// The cost per summary is in the ledger, by stage.
	const costs = await api.costs();
	expect(JSON.stringify(costs)).toContain('summarize');
});

test('shows the summary on the card, and its key points in the reader', async ({ page }) => {
	await logIn(page);
	await page.goto('/');
	const card = page.getByRole('article').filter({ hasText: 'Long article' });
	await expect(card.locator('.summary')).toHaveText('Summary of Long article.');
	// No summary: the card keeps the feed's excerpt.
	await expect(page.getByRole('article').filter({ hasText: 'Short teaser' })).toContainText(
		'A teaser with more on our site'
	);

	await card.getByRole('link', { name: 'Long article' }).click();
	// Where the item comes from; a neutral weight isn't mentioned (SI-538).
	await expect(page.locator('.origin')).toHaveText('RSS feed');
	const summary = page.getByRole('region', { name: /Summary/ });
	await expect(summary).toContainText('Summary · from German');
	await expect(summary.getByRole('listitem')).toHaveText([
		'The first key point.',
		'The second key point.'
	]);
});

test('sets the summary language under Settings → AI → Summaries', async ({ page }) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	await logIn(page);
	await page.goto('/settings');
	const ai = page.getByRole('list', { name: 'AI' });
	for (const name of ['Summaries', 'Checks', 'Executions', 'Costs'])
		await expect(ai.getByRole('link', { name: new RegExp(name) })).toBeVisible();

	await ai.getByRole('link', { name: /Summaries/ }).click();
	await expect(page).toHaveURL(/\/settings\/summaries$/);
	await page.getByLabel('Write summaries in').selectOption({ label: 'Japanese' });
	await page.getByRole('button', { name: 'Save' }).click();
	await expect(page.getByRole('status')).toHaveText('Saved.');
	expect((await api.summarySettings()).language).toBe('ja');

	// The item keeps the summary it has until it's summarized again.
	expect((await api.item(ids['Long article']!)).summary).toBe('Summary of Long article.');
});
