import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	discoverFeeds,
	DiscoveryError,
	feedLinks,
	normalizeInputUrl,
	sourceSiteUrl,
	youtubeFeeds
} from './discover.ts';
import { unrestrictedDispatcher } from './http.ts';
import { HostPool } from './pool.ts';
import { rss, testServer, type Route } from './test-server.ts';

const send =
	(body: string, type = 'text/html; charset=utf-8', status = 200): Route =>
	(_req, res) =>
		res.writeHead(status, { 'content-type': type }).end(body);

const page = (head: string) =>
	`<!doctype html><html><head><title>Blog</title>${head}</head><body><p>Hello</p></body></html>`;

const feed = rss([{ guid: '1', title: 'One', date: 'Tue, 10 Nov 2026 10:00:00 GMT' }]);
const atom = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Atom side</title><id>urn:x</id><updated>2026-11-10T10:00:00Z</updated></feed>`;

let server: Awaited<ReturnType<typeof testServer>>;
const options = {
	dispatcher: unrestrictedDispatcher(),
	pool: new HostPool({ hostSpacingMs: 0 }),
	timeoutMs: 2_000
};

beforeAll(async () => {
	server = await testServer({
		'/feed.xml': send(feed, 'application/rss+xml'),
		'/atom.xml': send(atom, 'application/atom+xml'),
		'/moved': (_req, res) => res.writeHead(301, { location: '/feed.xml' }).end(),
		'/blog': send(
			page(
				`<link rel="alternate" type="application/rss+xml" title="Posts" href="/feed.xml">
				 <link rel="alternate" type="application/rss+xml" href="/comments/feed.xml">
				 <link rel="alternate" type="application/atom+xml" href="atom.xml">
				 <link rel="alternate" type="application/rss+xml" href="/broken">`
			)
		),
		'/broken-links': send(page(`<link rel="alternate" type="application/rss+xml" href="/broken">`)),
		'/plain': send(page('')),
		'/broken': send('<html><body>nope</body></html>'),
		'/comments/feed.xml': send(feed, 'application/rss+xml')
	});
});
afterAll(() => server.close());

describe('normalizeInputUrl', () => {
	it('reads what people paste', () => {
		expect(normalizeInputUrl(' example.com/blog ')).toBe('https://example.com/blog');
		expect(normalizeInputUrl('http://example.com/feed#top')).toBe('http://example.com/feed');
		expect(normalizeInputUrl('feed://example.com/rss')).toBe('https://example.com/rss');
		expect(normalizeInputUrl('feed:https://example.com/rss')).toBe('https://example.com/rss');
	});

	it('rejects what isn’t a web address', () => {
		for (const input of ['', '   ', 'hello', 'ftp://example.com/feed', 'javascript:alert(1)']) {
			expect(() => normalizeInputUrl(input), input).toThrow(DiscoveryError);
		}
	});
});

describe('feedLinks', () => {
	it('finds alternate feed links in page order, comments last, relative to <base>', () => {
		const html = page(`
			<base href="https://cdn.example.test/blog/">
			<link rel="alternate" type="application/rss+xml" href="/comments/feed/">
			<link rel="stylesheet" href="style.css">
			<link rel="alternate" type="application/json+oembed" href="/oembed">
			<link rel="alternate" type="text/html" hreflang="de" href="/de/">
			<link rel="Alternate" type="application/atom+xml; charset=utf-8" href="atom.xml">
			<link rel="alternate" type="application/feed+json" href="feed.json">
			<link rel="alternate" type="application/feed+json" href="feed.json">`);
		expect(feedLinks(html, 'https://example.test/blog/post')).toEqual([
			'https://cdn.example.test/blog/atom.xml',
			'https://cdn.example.test/blog/feed.json',
			'https://cdn.example.test/comments/feed/'
		]);
	});

	it('ignores links in the body and non-http schemes', () => {
		const html = `<html><head><link rel="alternate" type="application/rss+xml" href="javascript:x"></head><body><link rel="alternate" type="application/rss+xml" href="/late.xml"></body></html>`;
		expect(feedLinks(html, 'https://example.test/')).toEqual([]);
	});
});

describe('sourceSiteUrl', () => {
	const id = 'UCexample000000000000000';
	const channelFeed = `https://www.youtube.com/feeds/videos.xml?channel_id=${id}`;

	it('derives the channel or playlist page of a YouTube feed without a real site', () => {
		const channel = `https://www.youtube.com/channel/${id}`;
		expect(sourceSiteUrl(channelFeed, null)).toBe(channel);
		expect(sourceSiteUrl(channelFeed, 'https://youtube.com/')).toBe(channel);
		expect(
			sourceSiteUrl('https://youtube.com/feeds/videos.xml?playlist_id=PLexample0123', null)
		).toBe('https://www.youtube.com/playlist?list=PLexample0123');
	});

	it('keeps a stored site and leaves other feeds alone', () => {
		const stored = 'https://www.youtube.com/@someone';
		expect(sourceSiteUrl(channelFeed, stored)).toBe(stored);
		expect(sourceSiteUrl('https://blog.test/feed', null)).toBeNull();
		expect(sourceSiteUrl('https://blog.test/feed', 'https://blog.test/')).toBe(
			'https://blog.test/'
		);
		expect(
			sourceSiteUrl('https://www.youtube.com/feeds/videos.xml?channel_id=bad', null)
		).toBeNull();
	});
});

describe('youtubeFeeds', () => {
	const feeds = 'https://www.youtube.com/feeds/videos.xml';
	const id = 'UCYO_jab_esuFRV4b17AJtAw';

	it('finds the channel in the URL, the canonical link or the page data', () => {
		expect(youtubeFeeds(`https://www.youtube.com/channel/${id}/videos`)).toEqual([
			`${feeds}?channel_id=${id}`
		]);
		expect(
			youtubeFeeds(
				'https://www.youtube.com/@3blue1brown?cbrd=1',
				`<link rel="canonical" href="https://www.youtube.com/channel/${id}">`
			)
		).toEqual([`${feeds}?channel_id=${id}`]);
		expect(youtubeFeeds('https://m.youtube.com/@x', `{"externalId":"${id}"}`)).toEqual([
			`${feeds}?channel_id=${id}`
		]);
	});

	it('offers the playlist first when the URL names one', () => {
		expect(
			youtubeFeeds(
				'https://www.youtube.com/playlist?list=PLZHQObOWTQDPD3MizzM2xVFitgF8hE_ab',
				`<meta itemprop="identifier" content="${id}">`
			)
		).toEqual([
			`${feeds}?playlist_id=PLZHQObOWTQDPD3MizzM2xVFitgF8hE_ab`,
			`${feeds}?channel_id=${id}`
		]);
	});

	it('ignores other sites and pages without a channel', () => {
		expect(youtubeFeeds('https://example.com/channel/' + id)).toEqual([]);
		expect(youtubeFeeds('https://www.youtube.com/@x', '<html></html>')).toEqual([]);
	});
});

describe('discoverFeeds', () => {
	it('returns a feed URL as it is, with its title and items', async () => {
		const [found, ...rest] = await discoverFeeds(server.url('/feed.xml'), options);
		expect(rest).toEqual([]);
		expect(found).toMatchObject({
			url: server.url('/feed.xml'),
			type: 'rss',
			format: 'rss',
			title: 'Test feed',
			siteUrl: 'https://site.test/',
			itemCount: 1
		});
		expect(found!.newestItemAt).toEqual(new Date('2026-11-10T10:00:00Z'));
	});

	it('follows a permanent move to the feed’s new address', async () => {
		const [found] = await discoverFeeds(server.url('/moved'), options);
		expect(found!.url).toBe(server.url('/feed.xml'));
	});

	it('lists the feeds a page links to, skipping those that aren’t feeds', async () => {
		const feeds = await discoverFeeds(server.url('/blog'), options);
		expect(feeds.map((f) => [f.url, f.title])).toEqual([
			[server.url('/feed.xml'), 'Test feed'],
			[server.url('/atom.xml'), 'Atom side'],
			[server.url('/comments/feed.xml'), 'Test feed']
		]);
	});

	it('tries the usual feed paths when a page links to none', async () => {
		const feeds = await discoverFeeds(server.url('/plain'), options);
		expect(feeds.map((f) => f.url)).toEqual([server.url('/feed.xml')]);
	});

	it('falls back to the usual paths when the linked feeds are broken', async () => {
		const feeds = await discoverFeeds(server.url('/broken-links'), options);
		expect(feeds.map((f) => f.url)).toEqual([server.url('/feed.xml')]);
	});

	it('explains when there is no feed', async () => {
		const empty = await testServer({
			'/': send(page('')),
			'/links': send(page(`<link rel="alternate" type="application/rss+xml" href="/gone">`))
		});
		try {
			await expect(discoverFeeds(empty.url('/'), options)).rejects.toThrow(
				/^No feed found at 127\.0\.0\.1:\d+\. Paste the feed’s own address/
			);
			await expect(discoverFeeds(empty.url('/links'), options)).rejects.toThrow(
				/links to feeds, but none of them could be read/
			);
		} finally {
			await empty.close();
		}
	});

	it('reports fetch errors as they are', async () => {
		await expect(discoverFeeds(server.url('/missing'), options)).rejects.toMatchObject({
			name: 'FeedFetchError',
			kind: 'http',
			httpStatus: 404
		});
	});

	it('never reaches a private address with the default dispatcher', async () => {
		await expect(discoverFeeds(server.url('/feed.xml'))).rejects.toMatchObject({
			kind: 'blocked'
		});
	});
});
