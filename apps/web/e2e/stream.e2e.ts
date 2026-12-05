import { expect, test, type BrowserContext, type Page, hydrated, written } from './test.ts';
import { addItems, openDatabase, subscribe, type NewItem, setPipelineStages } from '@hotaru/core';
import { createClient, HotaruApiError, type HotaruClient } from '@hotaru/sdk';
import { E2E_DATABASE_PATH } from '../playwright.config.ts';
import { run } from './run.ts';
import { ownAddress, signIn as signInEmail } from './sign-in.ts';
import { userCli } from './user-cli.ts';

const password = 'e2e password long enough';
const user = { email: `stream-${run}@example.test`, username: `str${run}` };
let token: string;
let client: HotaruClient;
let sourceId: string;
let userId: string;

const item = (n: number, minutesAgo = n): NewItem => ({
	guid: `${run}-${n}`,
	url: `https://stream.example.test/${run}/${n}`,
	title: `Stream item ${n}`,
	excerpt: `The excerpt of item ${n}.`,
	content: `<p>The full text of item ${n}.</p><p><a href="https://example.test">A link</a></p>`,
	publishedAt: new Date(Date.now() - minutesAgo * 60_000)
});

/** Items arrive in the stream the way the fetcher stores them. */
function deliver(items: NewItem[], to = sourceId) {
	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	try {
		addItems(db, to, items);
	} finally {
		sqlite.close();
	}
}

test.beforeAll(async ({ baseURL }) => {
	await userCli(
		['create', '--email', user.email, '--name', 'Stream', '--username', user.username],
		password + '\n'
	);
	token = (await userCli(['token', '--email', user.email, '--name', 'E2E write', '--write']))
		.trim()
		.split('\n')
		.at(-1)!;
	client = createClient({ baseUrl: baseURL!, token });
	const { user: me } = await client.me();
	userId = me.id;
	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	try {
		// The gate (SI-539) would filter out items this short; this test isn't about it. Extract
		// adds "1 min read" to cards whenever the pipeline gets to them, mid-test: cards would grow
		// between leaving the stream and coming back (SI-591).
		setPipelineStages(db, me.id, { gate: false, extract: false });
		sourceId = subscribe(db, me.id, {
			type: 'rss',
			url: `https://stream.example.test/${run}/feed`,
			title: 'Stream test feed'
		}).source.id;
	} finally {
		sqlite.close();
	}
	// 45 items: more than one page (30), so scrolling loads the rest.
	deliver(Array.from({ length: 45 }, (_, i) => item(i + 1)));
});

async function logIn(page: Page) {
	await page.goto('/login');
	await page.getByLabel('Email or username').fill(user.username);
	await page.getByLabel('Password').fill(password);
	await page.getByRole('button', { name: 'Log in' }).click();
	await expect(page.getByRole('heading', { level: 1, name: 'Stream' })).toBeVisible();
}

/** Logs in through the API: the login form's rate limit is shared by every spec. */
async function signIn(page: Page) {
	const res = await page.request.post('/api/auth/sign-in/username', {
		data: { username: user.username, password },
		headers: ownAddress()
	});
	expect(res.ok()).toBe(true);
}

const cards = (page: Page) => page.getByRole('list', { name: /Items/ }).getByRole('article');

test('the stream pages through items, opens the reader and keeps read state', async ({ page }) => {
	await logIn(page);
	await expect(page.getByText('45 unread', { exact: true })).toBeVisible();
	await expect(cards(page)).toHaveCount(30);
	await expect(cards(page).first()).toContainText('Stream item 1');
	await expect(cards(page).first()).toContainText('Stream test feed');

	// Scrolling to the end loads the next page.
	await page.getByRole('button', { name: 'Load more' }).scrollIntoViewIfNeeded();
	await expect(cards(page)).toHaveCount(45);
	await expect(page.getByText('That’s everything unread.')).toBeVisible();

	// j selects, o opens the reader over the stream, Escape returns to the same place.
	await page.evaluate(() => window.scrollTo(0, 0));
	await page.keyboard.press('j');
	await page.keyboard.press('j');
	await page.keyboard.press('o');
	await expect(page).toHaveURL(/\/items\//);
	await expect(page.getByRole('heading', { level: 1, name: 'Stream item 2' })).toBeVisible();
	await expect(page.getByText('The full text of item 2.')).toBeVisible();
	// Focus moves into the reader, so the keyboard scrolls the article.
	await expect(page.locator('.reader-layer')).toBeFocused();
	await expect(page.getByRole('link', { name: 'A link' })).toHaveAttribute('target', '_blank');
	await page.keyboard.press('Escape');
	await expect(page).toHaveURL('/');
	await expect(page.getByText('44 unread', { exact: true })).toBeVisible();

	// m marks the selected item unread again; the server agrees.
	await page.keyboard.press('m');
	await expect(page.getByText('45 unread', { exact: true })).toBeVisible();
	await written(page);
	const second = (await client.stream({ limit: 2 })).items[1]!;
	expect(second.title).toBe('Stream item 2');
	expect(second.readAt).toBeNull();

	// s stars it.
	await page.keyboard.press('s');
	await expect(cards(page).nth(1).getByRole('button', { name: 'Star' })).toHaveAttribute(
		'aria-pressed',
		'true'
	);
});

test('hovering cards leaves them unread; opening an item page reads it', async ({ page }) => {
	await logIn(page);
	const unreadBefore = (await client.stream({ unread: true, limit: 1 })).unreadCount;

	// Hovering a card preloads its item page; that must not count as reading it.
	for (const n of [3, 4, 5, 6]) {
		// Waiting from before the hover: a quick answer would be missed after it.
		const preloaded = page.waitForResponse((res) => res.url().includes('/items/'));
		await cards(page).nth(n).hover();
		await preloaded;
	}
	await page.waitForTimeout(2000);
	expect((await client.stream({ unread: true, limit: 1 })).unreadCount).toBe(unreadBefore);

	// Opened as its own page, the item is read.
	const { itemId } = (await client.stream({ unread: true, limit: 1 })).items[0]!;
	await page.goto(`/items/${itemId}`);
	await expect(page.getByRole('button', { name: 'Mark as unread (m)' })).toBeVisible();
	await expect.poll(async () => (await client.item(itemId)).readAt).not.toBeNull();
});

test('the grid view fills the width, and this device keeps the choice', async ({ page }) => {
	await page.setViewportSize({ width: 1600, height: 1000 });
	// Through the API: the login form's rate limit is shared by every spec.
	const res = await page.request.post('/api/auth/sign-in/username', {
		data: { username: user.username, password },
		headers: ownAddress()
	});
	expect(res.ok()).toBe(true);
	await page.goto('/');
	const layout = page.getByRole('group', { name: 'Layout' });
	await expect(layout.getByRole('button', { name: 'List' })).toHaveAttribute(
		'aria-pressed',
		'true'
	);
	const top = async (n: number) => (await cards(page).nth(n).boundingBox())!.y;
	expect(await top(1)).toBeGreaterThan(await top(0));

	await layout.getByRole('button', { name: 'Grid' }).click();
	await expect(layout.getByRole('button', { name: 'Grid' })).toHaveAttribute(
		'aria-pressed',
		'true'
	);
	// Side by side, wider than the list's column.
	await expect.poll(async () => (await top(1)) === (await top(0))).toBe(true);
	const list = (await page.getByRole('list', { name: /Items/ }).boundingBox())!;
	expect(list.width).toBeGreaterThan(1000);

	// The choice belongs to this device and is in place before the first paint.
	await page.reload();
	await expect(page.locator('html')).toHaveAttribute('data-stream-layout', 'grid');
	expect(await top(1)).toBe(await top(0));

	// g goes on to the masonry (SI-552), then back to the list.
	await page.keyboard.press('g');
	await expect(layout.getByRole('button', { name: 'Masonry' })).toHaveAttribute(
		'aria-pressed',
		'true'
	);
	await page.keyboard.press('g');
	await expect(layout.getByRole('button', { name: 'List' })).toHaveAttribute(
		'aria-pressed',
		'true'
	);
	await expect.poll(async () => (await top(1)) > (await top(0))).toBe(true);
});

test('new items show as a pill; mark all as read leaves them unread and reloads', async ({
	page
}) => {
	await logIn(page);
	await expect(cards(page).first()).toBeVisible();

	// Three items arrive after the page loaded, one dated a month back: it sorts below every
	// loaded card. A wake-up asks the server, like a live event does.
	deliver([item(100, 0), { ...item(101, 0), undated: true }, item(102, 60 * 24 * 30)]);
	await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
	const pill = page.getByRole('button', { name: '3 new items' });
	await expect(pill).toBeVisible();

	// Mark all as read covers only what had arrived when the page loaded.
	await page.getByRole('button', { name: 'Mark all as read' }).click();
	await page.getByRole('dialog').getByRole('button', { name: 'Mark as read' }).click();
	// The click doesn't wait for the server, so ask until it has marked them.
	await expect
		.poll(async () => (await client.stream({ unread: true })).items.map((i) => i.title).sort())
		.toEqual(['Stream item 100', 'Stream item 101', 'Stream item 102']);

	// Then the stream starts over: the read items are gone, the late ones are in.
	await expect(cards(page)).toHaveCount(3);
	await expect(page.getByText('3 unread', { exact: true })).toBeVisible();
	await expect(pill).toBeHidden();
	// An item without a date says when it was found, not when it was published.
	await expect(cards(page).filter({ hasText: 'Stream item 101' })).toContainText('Added just now');
});

test('a tag filters the stream, mark all as read stays inside it, and the header sticks', async ({
	page
}) => {
	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	let taggedSource: string;
	try {
		taggedSource = subscribe(db, userId, {
			type: 'rss',
			url: `https://stream.example.test/${run}/tagged`,
			title: 'Tagged feed',
			tags: ['Night reading']
		}).source.id;
		// A long tag name makes the tag filter as wide as it, which mustn't widen a phone's page.
		subscribe(db, userId, {
			type: 'rss',
			url: `https://stream.example.test/${run}/long-tag`,
			title: 'Long tag feed',
			tags: ['Typography, type design and the history of printing in Japan']
		});
	} finally {
		sqlite.close();
	}
	// Older than everything else, so the other tests' first cards stay theirs.
	deliver(
		Array.from({ length: 3 }, (_, i) => item(300 + i, 60 * 24 * 60 + i)),
		taggedSource
	);
	const otherUnread = (await client.stream({ unread: true, limit: 1 })).unreadCount - 3;

	await logIn(page);
	// (Retried: a choice made before hydration changes the select without navigating.)
	await expect(async () => {
		await page.getByLabel('Filter by tag').selectOption({ label: 'Night reading' });
		await expect(page).toHaveURL(/[?&]tag=/, { timeout: 1000 });
	}).toPass();
	await expect(page.getByText('3 unread in “Night reading”')).toBeVisible();
	await expect(cards(page)).toHaveCount(3);
	for (const card of await cards(page).all()) await expect(card).toContainText('Tagged feed');

	// All keeps the tag.
	await page.getByRole('link', { name: 'All', exact: true }).click();
	await expect(page).toHaveURL(/show=all.*tag=|tag=.*show=all/);
	await page.getByRole('link', { name: 'Unread', exact: true }).click();
	await expect(cards(page)).toHaveCount(3);

	await page.getByRole('button', { name: 'Mark all as read' }).click();
	await expect(page.getByRole('dialog')).toContainText('from the sources tagged “Night reading”');
	await page.getByRole('dialog').getByRole('button', { name: 'Mark as read' }).click();
	await expect(page.getByRole('heading', { name: 'All read' })).toBeVisible();
	await expect(cards(page)).toHaveCount(0);

	// The rest of the stream is untouched.
	await written(page);
	expect((await client.stream({ unread: true, limit: 1 })).unreadCount).toBe(otherUnread);
	await page.getByLabel('Filter by tag').selectOption({ label: 'All tags' });
	await expect(page).not.toHaveURL(/tag=/);
	await expect(page.getByText(`${otherUnread} unread`, { exact: true })).toBeVisible();
	// Unread offers only tags with unread items: "Night reading" has none left. All still has it.
	await expect(page.locator('option', { hasText: 'Night reading' })).toHaveCount(0);

	// The header with the filters and Mark all as read stays under the band while scrolling.
	await page.goto('/?show=all');
	await expect(cards(page).nth(10)).toBeVisible();
	const button = page.getByRole('button', { name: 'Mark all as read' });
	const band = await page.locator('.band').first().boundingBox();
	await page.evaluate(() => window.scrollTo(0, 2400));
	await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(1000);
	await expect(button).toBeInViewport();
	// The header sits right under the band, with the button in it. One row or two: the title and
	// controls share a row only when the lede is short.
	const head = await page.locator('.head').boundingBox();
	const box = await button.boundingBox();
	expect(Math.abs(head!.y - band!.height)).toBeLessThan(2);
	expect(box!.y).toBeGreaterThanOrEqual(head!.y);
	expect(box!.y + box!.height).toBeLessThanOrEqual(head!.y + head!.height);

	// On a phone the controls stay on one row inside the screen: the tag filter takes what's left.
	await page.setViewportSize({ width: 375, height: 812 });
	await page.goto('/?show=all');
	await expect(page.getByLabel('Filter by tag')).toBeVisible();
	await expect(page.locator('option', { hasText: 'Night reading' })).toHaveCount(1);
	expect(
		await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
	).toBeLessThanOrEqual(0);
	for (const control of [
		page.getByLabel('Filter by tag'),
		page.getByRole('navigation', { name: 'Show' }),
		page.getByRole('button', { name: 'Mark all as read' })
	]) {
		const bounds = await control.boundingBox();
		expect(bounds!.x).toBeGreaterThanOrEqual(0);
		expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(375);
	}
});

test('the stream API pages, counts and guards items', async ({ baseURL, request }) => {
	const first = await client.stream({ limit: 10 });
	expect(first.items).toHaveLength(10);
	expect(first.nextCursor).toBeTruthy();
	const next = await client.stream({ limit: 10, cursor: first.nextCursor });
	expect(next.items[0]!.publishedAt <= first.items.at(-1)!.publishedAt).toBe(true);
	expect(new Set([...first.items, ...next.items].map((i) => i.itemId)).size).toBe(20);

	const item = await client.item(first.items[0]!.itemId);
	expect(item.content).toContain('<p>');
	await expect(client.updateItem(item.itemId, { read: true })).resolves.toEqual({ updated: 1 });
	await expect(client.markRead([item.itemId], false)).resolves.toEqual({ updated: 1 });
	expect((await client.newItems(new Date(Date.now() + 60_000))).count).toBe(0);

	// Another user's view: the item isn't theirs.
	await expect(client.item('not-an-item')).rejects.toBeInstanceOf(HotaruApiError);
	const malformed = await request.get('/api/v1/stream?cursor=nope', {
		headers: { authorization: `Bearer ${token}` }
	});
	expect(malformed.status()).toBe(400);
	const badTag = await request.get('/api/v1/stream?tag=not%20a%20tag', {
		headers: { authorization: `Bearer ${token}` }
	});
	expect(badTag.status()).toBe(400);

	// The live channel answers as a server-sent event stream.
	const controller = new AbortController();
	const events = await fetch(`${baseURL}/api/v1/events`, {
		headers: { authorization: `Bearer ${token}` },
		signal: controller.signal
	});
	expect(events.headers.get('content-type')).toContain('text/event-stream');
	const reader = events.body!.getReader();
	const { value } = await reader.read();
	expect(new TextDecoder().decode(value)).toContain('retry: 5000');
	controller.abort();
});

test.describe('touch gestures', () => {
	test.use({ hasTouch: true, viewport: { width: 820, height: 1180 } });

	/** A finger pulls down by `distance` px from (x, y), in small steps, then lets go. */
	async function pull(page: Page, distance: number, { x = 420, y = 420 } = {}) {
		const cdp = await page.context().newCDPSession(page);
		const touch = (type: string, dy?: number) =>
			cdp.send('Input.dispatchTouchEvent', {
				type,
				touchPoints: dy === undefined ? [] : [{ x, y: y + dy }]
			});
		await touch('touchStart', 0);
		for (let dy = 10; dy <= distance; dy += 10) await touch('touchMove', dy);
		await touch('touchEnd');
		await cdp.detach();
	}

	test('pulling down at the top refreshes the stream', async ({ page }) => {
		await signIn(page);
		await page.goto('/');
		await expect(cards(page).first()).toBeVisible();
		const first = cards(page).first();
		const title = (await first.getByRole('heading').textContent())!.trim();
		const titled = cards(page).filter({
			has: page.getByRole('heading', { name: title, exact: true })
		});

		// Read elsewhere (another device, the API): the card stays until the pull.
		const { items } = await client.stream({ unread: true, limit: 1 });
		await client.updateItem(items[0]!.itemId, { read: true });
		await expect(first).toContainText(title);
		await pull(page, 260);
		await expect(titled).toHaveCount(0);
		await expect(cards(page).first()).toBeVisible();
		await expect(page.getByTestId('pull-indicator')).toBeHidden();

		// In All, a pull brings in new items.
		await page.goto('/?show=all');
		await expect(cards(page).first()).toBeVisible();
		const indicator = page.getByTestId('pull-indicator');

		// A short pull does nothing.
		deliver([item(200, 0)]);
		await pull(page, 60);
		await expect(indicator).toBeHidden();
		await expect(cards(page).first()).not.toContainText('Stream item 200');

		// A full pull loads it, without waiting for the pill.
		await pull(page, 260);
		await expect(cards(page).first()).toContainText('Stream item 200');

		// Not when scrolled down: the finger scrolls the page instead.
		deliver([item(201, 0)]);
		await page.evaluate(() => window.scrollTo(0, 600));
		await pull(page, 260);
		await expect(cards(page).first()).toContainText('Stream item 200');

		// A mouse drag is not a pull.
		await page.evaluate(() => window.scrollTo(0, 0));
		await page.mouse.move(420, 420);
		await page.mouse.down();
		await page.mouse.move(420, 700, { steps: 20 });
		await page.mouse.up();
		await expect(indicator).toBeHidden();
		await expect(cards(page).first()).toContainText('Stream item 200');

		// Not while a dialog is open.
		await page.keyboard.press('?');
		await expect(page.getByRole('dialog')).toBeVisible();
		await pull(page, 260, { y: 120 });
		await expect(indicator).toBeHidden();
	});

	test('pulling down at the top of an article goes back to the stream', async ({ page }) => {
		await signIn(page);
		await page.goto('/?show=all');
		await cards(page).nth(2).click();
		await expect(page).toHaveURL(/\/items\//);
		await expect(page.locator('.reader-layer')).toBeFocused();

		// A short pull stays.
		await pull(page, 60);
		await expect(page).toHaveURL(/\/items\//);

		await pull(page, 260);
		await expect(page).toHaveURL('/?show=all');
		await expect(page.getByRole('heading', { level: 1, name: 'Stream' })).toBeVisible();

		// The item page on its own goes back too.
		const { itemId } = (await client.stream({ limit: 1 })).items[0]!;
		await page.goto(`/items/${itemId}`);
		await expect(page.getByRole('button', { name: 'Mark as unread (m)' })).toBeVisible();
		await pull(page, 260);
		await expect(page).toHaveURL('/');
	});
});

// The owner's report: back from the reader or another view, the stream was at the top again.
test.describe('coming back to the stream', () => {
	// One sign-in for both tests, and a tab per case.
	let session: Awaited<ReturnType<BrowserContext['storageState']>>;
	test.beforeAll(async ({ browser }) => {
		const context = await browser.newContext();
		await signInEmail(context.request, user.email, password);
		session = await context.storageState();
		await context.close();
	});

	/** A stream scrolled past its first page, with a card 300px from the top of the window. */
	async function scrolledStream(page: Page, first: number) {
		deliver(Array.from({ length: 45 }, (_, i) => item(first + i, i)));
		await page.goto('/');
		// Past the first page (30 cards): coming back has to load the next one again.
		await page.getByRole('button', { name: 'Load more' }).scrollIntoViewIfNeeded();
		await expect(cards(page).nth(36)).toBeAttached();
		const card = cards(page).nth(36);
		const title = (await card.getByRole('heading').textContent())!.trim();
		const same = cards(page).filter({
			has: page.getByRole('heading', { name: title, exact: true })
		});
		await card.evaluate((el) => window.scrollBy(0, el.getBoundingClientRect().top - 300));
		const top = (timeout?: number) =>
			same.evaluate((el) => el.getBoundingClientRect().top, undefined, { timeout });
		const spot = await top();
		// How far the card is from its spot, so a failure says by how much. Within a pixel or two
		// passes: scroll offsets are whole pixels, card tops aren't. Infinity while the card's page
		// still loads: a poll goes on, where a throw would end it.
		return async () => Math.abs((await top(1000).catch(() => Infinity)) - spot);
	}

	test('by a link, back or a reload: on a desktop, a phone and in the grid', async ({
		browser
	}) => {
		test.setTimeout(90_000);
		const context = await browser.newContext({ storageState: session });
		const cases = [
			{ viewport: { width: 1280, height: 800 }, layout: 'list' },
			{ viewport: { width: 390, height: 844 }, layout: 'list' },
			// Grid cards off screen skip layout with a placeholder height (content-visibility).
			{ viewport: { width: 1280, height: 800 }, layout: 'grid' }
		];
		for (const [n, { viewport, layout }] of cases.entries()) {
			// Each case in a tab of its own: places are kept per tab.
			const page = await context.newPage();
			await page.setViewportSize(viewport);
			await page.addInitScript(
				(streamLayout) =>
					localStorage.setItem('hotaru:preferences', JSON.stringify({ streamLayout })),
				layout
			);
			// Unread items of their own: earlier tests read the others.
			const offPlace = await scrolledStream(
				page,
				10_000 * (n + 1) + test.info().repeatEachIndex * 100
			);
			const nav = page.getByRole('navigation', { name: 'Main' });
			const scrollY = () => page.evaluate(() => window.scrollY);

			// Another view by its link: the first visit starts at the top.
			await nav.getByRole('link', { name: 'Search' }).click();
			await expect(page).toHaveURL(/\/search/);
			expect(await scrollY()).toBe(0);
			// The Stream link comes back to the same card, in the same spot.
			await nav.getByRole('link', { name: 'Stream' }).click();
			await expect(page).toHaveURL('/');
			await expect.poll(offPlace).toBeLessThan(2);

			// Back from another view too.
			await nav.getByRole('link', { name: 'Search' }).click();
			await expect(page).toHaveURL(/\/search/);
			await page.goBack();
			await expect.poll(offPlace).toBeLessThan(2);

			// A reload (a new version, a phone discarding the app in the background).
			await page.reload();
			await expect.poll(offPlace).toBeLessThan(2);

			// Leaving again while the way back still loads: the other view stays at the top, and the
			// place is kept for next time.
			const slow = (url: URL) => url.pathname === '/api/v1/stream';
			await page.route(slow, async (route) => {
				await new Promise((done) => setTimeout(done, 1500));
				await route.continue();
			});
			await nav.getByRole('link', { name: 'Search' }).click();
			await expect(page).toHaveURL(/\/search/);
			await nav.getByRole('link', { name: 'Stream' }).click();
			await expect(page).toHaveURL('/');
			await nav.getByRole('link', { name: 'Search' }).click();
			await expect(page).toHaveURL(/\/search/);
			await page.waitForTimeout(2000);
			expect(await scrollY()).toBe(0);
			await page.unroute(slow);
			await nav.getByRole('link', { name: 'Stream' }).click();
			await expect.poll(offPlace).toBeLessThan(2);

			// The reader over the stream, then a reload while it's open, then closing it. The opened
			// item is read, so it's gone from Unread after the reload: it sits below the card, which
			// stays in its spot.
			const next = cards(page).nth(37);
			const nextTitle = (await next.getByRole('heading').textContent())!.trim();
			// A click event, not a pointer: Playwright would scroll the page to the link first.
			await next.getByRole('link', { name: nextTitle }).dispatchEvent('click');
			await expect(page).toHaveURL(/\/items\//);
			await page.reload();
			await expect(page.getByRole('heading', { level: 1, name: nextTitle })).toBeVisible();
			await hydrated(page);
			await page.goBack();
			await expect(page).toHaveURL('/');
			await expect(page.getByRole('heading', { level: 1, name: 'Stream' })).toBeVisible();
			await expect.poll(offPlace).toBeLessThan(2);

			// All is a stream of its own: never visited, it starts at the top.
			await page.getByRole('link', { name: 'All', exact: true }).click();
			await expect(page).toHaveURL('/?show=all');
			expect(await scrollY()).toBe(0);
			await page.close();
		}
		await context.close();
	});

	test('with “mark as read on scroll”, the jump back leaves unseen items unread', async ({
		browser
	}) => {
		const context = await browser.newContext({ storageState: session });
		const page = await context.newPage();
		await client.updatePreferences({ markReadOn: 'scroll' });
		try {
			const offPlace = await scrolledStream(page, 50_000);
			const nav = page.getByRole('navigation', { name: 'Main' });
			await nav.getByRole('link', { name: 'Search' }).click();
			await expect(page).toHaveURL(/\/search/);

			// Items arrive while the reader is elsewhere: they come in above the card.
			deliver([item(50_100, 0), item(50_101, 0), item(50_102, 0)]);
			await nav.getByRole('link', { name: 'Stream' }).click();
			await expect(page).toHaveURL('/');
			await expect.poll(offPlace).toBeLessThan(2);

			// Leaving sends the read marks; the new items were never on screen.
			await nav.getByRole('link', { name: 'Search' }).click();
			await expect(page).toHaveURL(/\/search/);
			await page.waitForTimeout(500);
			const unread = (await client.stream({ unread: true })).items.map((i) => i.title);
			expect(unread).toEqual(
				expect.arrayContaining(['Stream item 50100', 'Stream item 50101', 'Stream item 50102'])
			);
		} finally {
			await client.updatePreferences({ markReadOn: 'open' });
			await context.close();
		}
	});
});
