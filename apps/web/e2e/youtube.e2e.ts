import { expect, test, type Page } from './test.ts';
import {
	addItems,
	channelFeedUrl,
	openDatabase,
	schema,
	setPipelineStages,
	subscribe,
	type NewItem
} from '@hotaru/core';
import { eq } from 'drizzle-orm';
import { createClient } from '@hotaru/sdk';
import { E2E_DATABASE_PATH } from '../playwright.config.ts';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';

const password = 'e2e password long enough';
const user = { email: `youtube-${run}@example.test`, username: `yt${run}` };
let client: ReturnType<typeof createClient>;
// A channel ID that is unique per run: UC + 22 characters.
const channelId = `UC${run.padEnd(22, 'x').slice(0, 22)}`;

/** A video ID that is unique per run: 11 characters, like YouTube's. */
const videoId = (n: number) => `${run}${n}`.padEnd(11, '_').slice(-11);

const video = (n: number, videoKind: NewItem['videoKind'], durationSeconds?: number): NewItem => ({
	guid: `yt:video:${videoId(n)}`,
	url:
		videoKind === 'short'
			? `https://www.youtube.com/shorts/${videoId(n)}`
			: `https://www.youtube.com/watch?v=${videoId(n)}`,
	title: `YouTube ${videoKind} ${n}`,
	imageUrl: null,
	media: durationSeconds
		? [{ type: 'video', url: `https://www.youtube.com/watch?v=${videoId(n)}`, durationSeconds }]
		: null,
	publishedAt: new Date(Date.now() - n * 60_000),
	videoKind
});

test.beforeAll(async ({ baseURL }) => {
	await userCli(
		['create', '--email', user.email, '--name', 'YouTube', '--username', user.username],
		password + '\n'
	);
	const token = (await userCli(['token', '--email', user.email, '--name', 'E2E', '--write']))
		.trim()
		.split('\n')
		.at(-1)!;
	client = createClient({ baseUrl: baseURL!, token });
	const { user: me } = await client.me();
	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	try {
		// The extract stage would look for the videos' transcripts, find none, and might store that
		// after the transcript below is in place.
		setPipelineStages(db, me.id, { extract: false });
		const { source } = subscribe(db, me.id, {
			type: 'youtube',
			url: `https://www.youtube.com/feeds/videos.xml?channel_id=UCe2e${run}`,
			title: 'E2E channel'
		});
		addItems(db, source.id, [video(1, 'video', 754), video(2, 'short', 41), video(3, 'live')]);
		// The extract stage stored video 1's transcript (SI-535): one long run of caption lines.
		db.update(schema.items)
			.set({
				text: 'Welcome to the channel. '.repeat(40) + 'Thanks for watching.',
				textSource: 'transcript',
				wordCount: 163
			})
			.where(eq(schema.items.guid, `yt:video:${videoId(1)}`))
			.run();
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

const card = (page: Page, title: string) => page.getByRole('article').filter({ hasText: title });

test('the reader plays a video only on a click, from youtube-nocookie.com', async ({ page }) => {
	// Never YouTube itself: the test checks the player's address, not that YouTube answers.
	const requests: string[] = [];
	await page.route(/^https:\/\/([^/]+\.)?(youtube(-nocookie)?\.com|ytimg\.com)\//, (route) => {
		requests.push(route.request().url());
		return route.fulfill({ contentType: 'text/html', body: '<p>Player</p>' });
	});
	await logIn(page);

	const response = await page.request.get('/');
	expect(response.headers()['content-security-policy']).toBe(
		'frame-src https://www.youtube-nocookie.com https://player.vimeo.com'
	);

	await page.getByRole('link', { name: 'YouTube video 1' }).click();
	const reader = page.getByRole('article', { name: 'YouTube video 1' });
	const play = reader.getByRole('button', { name: 'Play the video: YouTube video 1' });
	await expect(play).toBeVisible();
	await expect(reader.locator('iframe')).toHaveCount(0);
	// A video's page has no article to load.
	await expect(reader.getByRole('button', { name: /full article/ })).toHaveCount(0);
	expect(requests).toEqual([]);

	// Its transcript, on request, in paragraphs.
	const showTranscript = reader.getByRole('button', { name: 'Show transcript' });
	await expect(showTranscript).toHaveAttribute('aria-expanded', 'false');
	await showTranscript.click();
	const transcript = reader.getByRole('region', { name: /Transcript/ });
	await expect(transcript.getByRole('heading')).toHaveText('Transcript · 163 words');
	await expect(transcript.locator('p')).toHaveCount(2);
	await expect(transcript).toContainText('Thanks for watching.');
	await reader.getByRole('button', { name: 'Hide transcript' }).click();
	await expect(transcript).toHaveCount(0);

	await play.click();
	const player = reader.locator('iframe');
	await expect(player).toHaveAttribute(
		'src',
		`https://www.youtube-nocookie.com/embed/${videoId(1)}?autoplay=1&rel=0&playsinline=1`
	);
	await expect(player).toHaveAttribute('title', 'YouTube video: YouTube video 1');
	await expect(player).toHaveAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
	await expect(player).toHaveAttribute('allow', /fullscreen/);
	await expect(player).toBeFocused();
	const { width, height } = (await player.boundingBox())!;
	expect(width / height).toBeCloseTo(16 / 9, 1);

	// A Short plays in a portrait frame. (Escape would go to the focused player.)
	await reader.getByRole('button', { name: 'Stream' }).click();
	await page.getByRole('link', { name: 'YouTube short 2' }).click();
	await page.getByRole('button', { name: 'Play the video: YouTube short 2' }).click();
	const short = page.getByRole('article', { name: 'YouTube short 2' }).locator('iframe');
	await expect(short).toHaveAttribute('src', new RegExp(`/embed/${videoId(2)}\\?`));
	const portrait = (await short.boundingBox())!;
	expect(portrait.width / portrait.height).toBeCloseTo(9 / 16, 1);

	// Unread again, for the tests below that look at the Unread stream.
	const { items } = await client.stream();
	await client.markRead(
		items.filter((item) => /YouTube (video 1|short 2)/.test(item.title)).map((item) => item.itemId),
		false
	);
});

test('videos show their kind and duration, and Shorts and live streams can be hidden', async ({
	page
}) => {
	await logIn(page);
	await expect(card(page, 'YouTube video 1')).toContainText('12:34');
	await expect(card(page, 'YouTube short 2')).toContainText('Short · 0:41');
	await expect(card(page, 'YouTube live 3')).toContainText('Live');
	await expect(page.getByText('3 unread', { exact: true })).toBeVisible();

	await page.goto('/settings/appearance');
	await page.getByRole('switch', { name: /Hide Shorts/ }).check();
	await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();

	await page.goto('/');
	await expect(card(page, 'YouTube video 1')).toBeVisible();
	await expect(card(page, 'YouTube short 2')).toHaveCount(0);
	await expect(page.getByText('2 unread', { exact: true })).toBeVisible();

	await page.goto('/settings/appearance');
	await expect(page.getByRole('switch', { name: /Hide Shorts/ })).toBeChecked();
	await page.getByRole('switch', { name: /Hide live streams/ }).check();
	await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();
	await page.goto('/');
	await expect(card(page, 'YouTube live 3')).toHaveCount(0);
	await expect(page.getByText('1 unread', { exact: true })).toBeVisible();
});

test('YouTube subscriptions import from a Google Takeout CSV', async ({ page }) => {
	// Through the API, without the first fetch: in the app it would reach YouTube.
	const job = await client.importOpml(
		`Channel Id,Channel Url,Channel Title\n${channelId},http://www.youtube.com/channel/${channelId},"Takeout, the channel"\n`,
		{ fetch: false }
	);
	expect(job).toMatchObject({ feeds: 1, added: 1 });

	await logIn(page);
	await page.goto('/sources');
	await expect(page.getByRole('row', { name: /Takeout, the channel/ })).toBeVisible();
	const { subscriptions } = await client.subscriptions();
	expect(subscriptions.find((s) => s.url === channelFeedUrl(channelId))).toMatchObject({
		type: 'youtube'
	});
});
