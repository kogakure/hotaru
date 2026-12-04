import { expect, test, type Page } from '@playwright/test';
import { addItems, openDatabase, subscribe, setPipelineStages } from '@hotaru/core';
import { createClient } from '@hotaru/sdk';
import { E2E_DATABASE_PATH } from '../playwright.config.ts';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';

// The full article in the reader (SI-568). Extracting a real page is tested in packages/core
// (full-article.spec.ts): the e2e server reaches no public site and never a private one, so here
// every load fails, which shows how the reader explains a failure.
const password = 'e2e password long enough';
const user = { email: `full-${run}@example.test`, username: `full${run}` };

const ARTICLE = `<div><div><p>First paragraph.</p><p>Second paragraph.</p></div>
<figure><img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" width="3000" height="1000" alt="Wide"><figcaption>A caption.</figcaption></figure>
<ul><li>One</li><li>Two<ul><li>Nested</li></ul></li></ul>
<pre><code>${'const line = "far too long for any phone screen";'.repeat(6)}</code></pre>
<table><tr>${'<td>A table cell with words</td>'.repeat(8)}</tr></table></div>`;

test.beforeAll(async ({ baseURL }) => {
	await userCli(
		['create', '--email', user.email, '--name', 'Full', '--username', user.username],
		password + '\n'
	);
	const token = (await userCli(['token', '--email', user.email, '--name', 'E2E']))
		.trim()
		.split('\n')
		.at(-1)!;
	const { user: me } = await createClient({ baseUrl: baseURL!, token }).me();
	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	try {
		// The gate (SI-539) would filter out items this short; this test isn't about it.
		setPipelineStages(db, me.id, { gate: false });
		const { source } = subscribe(db, me.id, {
			type: 'rss',
			url: `https://teasers.example.test/${run}/feed`,
			title: 'Teaser feed'
		});
		addItems(db, source.id, [
			{
				guid: 'teaser',
				url: `http://127.0.0.1:9/${run}/article`,
				title: 'Only a teaser',
				excerpt: 'The first sentence, and nothing more.',
				content: '<p>The first sentence, and nothing more.</p>',
				publishedAt: new Date()
			},
			{
				guid: 'article',
				url: `http://127.0.0.1:9/${run}/full`,
				title: 'A full article',
				// As Readability gives it: blocks in wrapper divs.
				content: ARTICLE,
				contentExtractedAt: new Date(),
				publishedAt: new Date(Date.now() - 60_000)
			}
		]);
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

test('the reader offers the full article for a teaser, and explains a failure', async ({
	page
}) => {
	await logIn(page);
	await page.getByRole('link', { name: 'Only a teaser' }).click();
	const reader = page.getByRole('article', { name: 'Only a teaser' });
	const failure = reader.getByText(
		/Couldn’t load the full article: That address points to a private network/
	);
	// The pipeline's extract stage (SI-535) may have tried the page already, and shows why it failed.
	await expect(reader.getByText('The feed only has this excerpt.').or(failure)).toBeVisible();

	// The f key loads it; the private address fails, and the reader says why.
	// (Retried: under load the reader can show before its shortcuts are hydrated.)
	await expect(async () => {
		await page.keyboard.press('f');
		await expect(failure).toBeVisible({ timeout: 1000 });
	}).toPass();
	await expect(reader.getByRole('link', { name: 'Read it on the original site' })).toHaveAttribute(
		'href',
		`http://127.0.0.1:9/${run}/article`
	);
	await expect(reader.getByRole('button', { name: 'Try again' })).toBeVisible();

	// The failure is kept on the item, so the standalone page shows it too.
	await page.reload();
	await expect(page.getByText(/Couldn’t load the full article: That address points/)).toBeVisible();
});

test('a source can be set to always load the full article', async ({ page }) => {
	await logIn(page);
	await page.goto('/sources');
	const row = page.getByRole('row', { name: /Teaser feed/ });
	await row.getByRole('button', { name: /Edit/ }).click();
	await page.getByRole('switch', { name: /Always load the full article/ }).check();
	await page.getByRole('button', { name: 'Save' }).click();
	await expect(page.getByRole('status').filter({ hasText: /Saved/ })).toBeVisible();

	await row.getByRole('button', { name: /Edit/ }).click();
	await expect(page.getByRole('switch', { name: /Always load the full article/ })).toBeChecked();
});

test('article HTML gets space, and wide parts scroll inside the column', async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await logIn(page);
	await page.getByRole('link', { name: 'A full article' }).click();
	const prose = page.getByRole('article', { name: 'A full article' }).locator('.prose');
	await expect(prose).toBeVisible();
	const px = (value: string) => parseFloat(value);
	const style = (selector: string, property: string) =>
		prose
			.locator(selector)
			.first()
			.evaluate((node, name) => getComputedStyle(node).getPropertyValue(name), property);

	// Paragraphs inside wrapper divs are spaced too, and so are figures and their captions.
	expect(px(await style('p:nth-child(2)', 'margin-top'))).toBeGreaterThan(10);
	expect(px(await style('figure', 'margin-top'))).toBeGreaterThan(10);
	expect(px(await style('figcaption', 'margin-top'))).toBeGreaterThan(0);
	expect(await style('ul', 'list-style-type')).toBe('disc');
	expect(await style('ul ul', 'list-style-type')).toBe('circle');
	expect(px(await style('li + li', 'margin-top'))).toBeGreaterThan(0);
	expect(await style('pre', 'overflow-x')).toBe('auto');
	expect(await style('table', 'overflow-x')).toBe('auto');

	// Nothing makes the page itself wider than the screen.
	const box = (await prose.boundingBox())!;
	for (const selector of ['img', 'pre', 'table']) {
		const part = (await prose.locator(selector).boundingBox())!;
		expect(part.x + part.width).toBeLessThanOrEqual(box.x + box.width + 1);
	}
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});
