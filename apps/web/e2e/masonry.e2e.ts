import { devices, expect, test, type Cookie, type Page } from '@playwright/test';
import {
	addItems,
	assignKeywords,
	imageCacheSettings,
	openDatabase,
	setPipelineStages,
	storeScreenshot,
	subscribe
} from '@hotaru/core';
import { createClient } from '@hotaru/sdk';
import { E2E_DATABASE_PATH } from '../playwright.config.ts';
import { hydrated } from './hydrated.ts';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';

// The masonry view and topics (SI-552). The e2e server can't download images, so the items get
// screenshots stored straight into the image cache: each a plain picture at its own shape.
const password = 'e2e password long enough';
const user = { email: `masonry-${run}@example.test`, username: `mas${run}` };
/** The session, logged in once through the form, whose limit counts failed attempts only. */
let session: Cookie[] = [];

/** Title, keywords, and the picture's width × height (none: a text tile). */
const ITEMS: [string, string[], [number, number] | null][] = [
	['Painting the night', ['Painting'], [600, 900]],
	['A photo walk', ['Photography'], [900, 600]],
	['Bauhaus at 100', ['Bauhaus'], [600, 600]],
	['The museum reopens', ['Museums', 'Painting'], [600, 1000]],
	['Svelte 7 is out', ['Svelte'], null],
	['Brutalist buildings', ['Bauhaus'], [1000, 560]],
	['Portraits in oil', ['Painting'], [700, 900]],
	['Street photography', ['Photography'], [800, 800]],
	['Runes explained', ['Svelte'], null],
	['Glass and steel', ['Bauhaus'], [600, 800]]
];

const svg = (w: number, h: number, hue: number) =>
	new TextEncoder().encode(
		`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="100%" height="100%" fill="hsl(${hue} 60% 45%)"/></svg>`
	);

test.beforeAll(async ({ baseURL, browser }) => {
	await userCli(
		['create', '--email', user.email, '--name', 'Masonry', '--username', user.username, '--admin'],
		password + '\n'
	);
	const token = (await userCli(['token', '--email', user.email, '--name', 'E2E']))
		.trim()
		.split('\n')
		.at(-1)!;
	const userId = (await createClient({ baseUrl: baseURL!, token }).me()).user.id;
	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	try {
		// These short items would be filtered by the gate, and need no AI of their own.
		setPipelineStages(db, userId, {
			gate: false,
			keywords: false,
			dedupe: false,
			summarize: false
		});
		const { source } = subscribe(db, userId, {
			type: 'rss',
			url: `https://masonry.example.test/${run}/feed`
		});
		addItems(
			db,
			source.id,
			ITEMS.map(([title], i) => ({
				guid: `${run}-${i}`,
				url: `https://masonry.example.test/${run}/${i}`,
				title,
				excerpt: `About ${title.toLowerCase()}.`,
				publishedAt: new Date(Date.now() - (i + 1) * 60_000)
			}))
		);
		const cache = imageCacheSettings(E2E_DATABASE_PATH);
		for (const [i, [, keywords, size]] of ITEMS.entries()) {
			const { id } = sqlite
				.prepare('select id from items where source_id = ? and guid = ?')
				.get(source.id, `${run}-${i}`) as { id: string };
			assignKeywords(db, userId, id, keywords, new Date());
			if (!size) continue;
			await storeScreenshot(
				`https://masonry.example.test/${run}/${i}`,
				svg(size[0], size[1], i * 36),
				cache
			);
			sqlite.prepare('update items set screenshot_at = ? where id = ?').run(Date.now(), id);
		}
	} finally {
		sqlite.close();
	}
	const context = await browser.newContext({ baseURL });
	const page = await context.newPage();
	await page.goto('/login');
	await page.getByLabel('Email or username').fill(user.username);
	await page.getByLabel('Password').fill(password);
	await page.getByRole('button', { name: 'Log in' }).click();
	await expect(page.getByRole('heading', { level: 1, name: 'Stream' })).toBeVisible();
	session = (await context.storageState()).cookies;
	await context.close();
});

async function logIn(page: Page, path = '/') {
	await page.context().addCookies(session);
	await page.goto(path);
	await hydrated(page);
}

const wall = (page: Page) => page.getByRole('list', { name: /Items/ });
const tiles = (page: Page) => wall(page).getByRole('article');

async function useMasonry(page: Page) {
	const layout = page.getByRole('group', { name: 'Layout' });
	await layout.getByRole('button', { name: 'Masonry' }).click();
	await expect(layout.getByRole('button', { name: 'Masonry' })).toHaveAttribute(
		'aria-pressed',
		'true'
	);
}

test('the masonry shows images at their own shape in columns, and keeps the filters', async ({
	page
}) => {
	await page.setViewportSize({ width: 1600, height: 1000 });
	await logIn(page, '/?show=all&sort=newest');
	await useMasonry(page);
	await expect(tiles(page)).toHaveCount(ITEMS.length);

	// Several columns across the width, and the tiles' heights follow their images.
	const boxes = await Promise.all(
		ITEMS.map((_, i) => tiles(page).nth(i).boundingBox() as Promise<{ x: number; height: number }>)
	);
	expect(new Set(boxes.map((b) => Math.round(b.x))).size).toBeGreaterThanOrEqual(4);
	const painting = page.getByRole('article', { name: 'Painting the night' });
	const photo = page.getByRole('article', { name: 'A photo walk' });
	await expect
		.poll(async () => (await painting.boundingBox())!.height > (await photo.boundingBox())!.height)
		.toBe(true);
	// The layout belongs to the page, not the address: the filters stay.
	expect(new URL(page.url()).search).toBe('?show=all&sort=newest');

	// Hovering a tile raises its panel: the title and the summary.
	await expect(painting.locator('.panel')).toHaveCSS('opacity', '0');
	await painting.hover();
	await expect(painting.locator('.panel')).toHaveCSS('opacity', '1');
	await expect(painting.getByText('About painting the night.')).toBeVisible();

	// A text tile for an item without an image.
	await expect(page.getByRole('article', { name: 'Svelte 7 is out' }).locator('img')).toHaveCount(
		0
	);

	// The choice belongs to this device, and is in place after a reload.
	await page.reload();
	await expect(page.locator('html')).toHaveAttribute('data-stream-layout', 'masonry');
	await expect(tiles(page)).toHaveCount(ITEMS.length);

	// j selects the first item, o opens it in the reader.
	await hydrated(page);
	await page.keyboard.press('j');
	await page.keyboard.press('o');
	await expect(page).toHaveURL(/\/items\//);
	await expect(page.getByRole('heading', { level: 1, name: 'Painting the night' })).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(page).toHaveURL(/\?show=all&sort=newest$/);
	await expect(tiles(page)).toHaveCount(ITEMS.length);
});

test('topics group the keywords, and a topic filters the stream', async ({ page }) => {
	await page.setViewportSize({ width: 1400, height: 1000 });
	await logIn(page, '/?show=all');

	// The first opening groups the keywords; the biggest topic comes first.
	await page.getByText('Topics', { exact: true }).click();
	const menu = page.getByRole('list', { name: 'Topics, the most items first' });
	await expect(menu.getByRole('link', { name: /^Art/ })).toBeVisible();
	await expect(menu.getByRole('link')).toContainText([
		'Every topic',
		'Art5',
		'Painting',
		'Photography',
		'Museums',
		'Architecture3',
		'Bauhaus',
		'Other2',
		'Svelte'
	]);

	await menu.getByRole('link', { name: /^Art/ }).click();
	await expect(page).toHaveURL(/[?&]topic=/);
	await expect(page).toHaveURL(/[?&]show=all/);
	await expect(page.getByText(/^\d+ unread in “Art”$/)).toBeVisible();
	await expect(page.getByRole('list', { name: /Items/ }).getByRole('article')).toHaveCount(5);

	// A keyword from the panel replaces the topic.
	await page.getByText('Topics', { exact: true }).click();
	await menu.getByRole('link', { name: 'Bauhaus' }).click();
	await expect(page).not.toHaveURL(/[?&]topic=/);
	await expect(page.getByText(/^\d+ unread about “Bauhaus”$/)).toBeVisible();

	// Back to Art, then the chip's cross removes the topic.
	await page.getByText('Topics', { exact: true }).click();
	await menu.getByRole('link', { name: /^Art/ }).click();
	await page.getByRole('link', { name: /Art \(remove the topic filter\)/ }).click();
	await expect(page).not.toHaveURL(/[?&]topic=/);
	await expect(page.getByText(/^\d+ unread$/)).toBeVisible();

	// Grouping again is one click; it isn't due again on its own the same day.
	await page.getByText('Topics', { exact: true }).click();
	await page.getByRole('button', { name: 'Group again' }).click();
	await expect(page.getByRole('button', { name: 'Group again' })).toBeEnabled();
	await expect(menu.getByRole('link', { name: /^Architecture/ })).toBeVisible();
});

test.describe('on an iPad', () => {
	// The iPad's screen, touch and no hover, in the Chromium every spec runs in.
	const { defaultBrowserType, ...ipad } = devices['iPad Pro 11'];
	void defaultBrowserType;
	test.use(ipad);

	test('the first tap shows a tile’s panel, the second opens the reader', async ({ page }) => {
		await logIn(page, '/?show=all');
		await useMasonry(page);
		const tile = page.getByRole('article', { name: 'A photo walk' });
		const panel = tile.locator('.panel');
		await expect(panel).toHaveCSS('opacity', '0');

		const image = tile.locator('.media img');
		await image.tap();
		await expect(tile).toHaveClass(/revealed/);
		await expect(panel).toHaveCSS('opacity', '1');
		await expect(page).not.toHaveURL(/\/items\//);

		await image.tap({ position: { x: 20, y: 20 } });
		await expect(page).toHaveURL(/\/items\//);
		await expect(page.getByRole('heading', { level: 1, name: 'A photo walk' })).toBeVisible();
	});
});
