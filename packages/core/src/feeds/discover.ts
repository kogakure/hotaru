// Finding the feed behind an address the user pastes: the feed itself, or a page that links to
// one (SI-524). Writes nothing.
import { Parser } from 'htmlparser2';
import type { Dispatcher } from 'undici';
import type { SourceType } from '../db/schema.ts';
import { sourceTypeOf } from '../services/sources.ts';
import { FeedFetchError, fetchDocument } from './http.ts';
import {
	fetchGithubReleases,
	githubRepoOf,
	githubSourceUrl,
	type GithubOptions
} from './github.ts';
import { parseFeedDocument, type ParsedFeed, type SourceFormat } from './parse.ts';
import { HostPool } from './pool.ts';
import { fetchFeed, sharedPool } from './refresh.ts';

export interface DiscoveredFeed {
	/** The address to subscribe to: the feed's own, or where it moved permanently. */
	url: string;
	type: SourceType;
	format: SourceFormat;
	title?: string;
	siteUrl?: string;
	/** Entries the feed lists now. */
	itemCount: number;
	newestItemAt?: Date;
}

export interface DiscoverOptions {
	pool?: HostPool;
	dispatcher?: Dispatcher;
	signal?: AbortSignal;
	timeoutMs?: number;
	now?: () => Date;
	github?: GithubOptions;
}

/** The address the user entered isn't one Hotaru can fetch, or it leads to no feed. */
export class DiscoveryError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'DiscoveryError';
	}
}

/** Feeds a page links to, at most. A blog lists two or three; more is noise. */
const MAX_CANDIDATES = 8;
/** Where feeds usually live when a page doesn't link to its own. */
const COMMON_PATHS = [
	'/feed',
	'/rss',
	'/feed.xml',
	'/rss.xml',
	'/atom.xml',
	'/index.xml',
	'/feed.json'
];
/** Guesses are cheap misses; don't let one slow host hold up the answer. */
const GUESS_TIMEOUT_MS = 8_000;

const FEED_TYPES = new Set([
	'application/rss+xml',
	'application/atom+xml',
	'application/feed+json',
	'application/rdf+xml',
	'application/json',
	'application/xml',
	'text/xml'
]);

/**
 * The http(s) URL the user means: "example.com" gets https://, `feed:` and `feed://` links
 * (the old subscribe buttons) become https. Throws DiscoveryError for anything else.
 */
export function normalizeInputUrl(input: string): string {
	let text = input.trim();
	if (!text) throw new DiscoveryError('Enter the address of a site or feed.');
	text = text.replace(/^feed:(?:\/\/)?(?=https?:)/i, '').replace(/^feed:\/\//i, 'https://');
	if (!/^[a-z][a-z\d+.-]*:/i.test(text)) text = `https://${text}`;
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		throw new DiscoveryError(`“${input.trim()}” isn’t a web address.`);
	}
	if (url.protocol !== 'http:' && url.protocol !== 'https:') {
		throw new DiscoveryError('Only http and https addresses can be followed.');
	}
	if (!url.hostname.includes('.') && url.hostname !== 'localhost' && !url.hostname.includes(':')) {
		throw new DiscoveryError(`“${input.trim()}” isn’t a web address.`);
	}
	url.hash = '';
	return url.href;
}

/**
 * The feeds an HTML page announces with `<link rel="alternate" type="…rss+xml">` and kin,
 * as absolute URLs in page order. A `<base href>` is honored. Comment feeds come last.
 */
export function feedLinks(html: string, pageUrl: string): string[] {
	let base = pageUrl;
	const found: string[] = [];
	let done = false;
	const parser = new Parser(
		{
			onopentag(name, attrs) {
				if (done) return;
				if (name === 'base' && attrs.href) {
					try {
						base = new URL(attrs.href, pageUrl).href;
					} catch {
						// A broken base keeps the page's URL.
					}
				}
				if (name === 'body') done = true;
				if (done || name !== 'link' || !attrs.href) return;
				const rel = (attrs.rel ?? '').toLowerCase().split(/\s+/);
				const type = (attrs.type ?? '').toLowerCase().split(';')[0]!.trim();
				if (!rel.includes('alternate') || !FEED_TYPES.has(type)) return;
				try {
					found.push(new URL(attrs.href, base).href);
				} catch {
					// Skip unusable hrefs.
				}
			}
		},
		{ decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true }
	);
	// Feed links sit in the <head>; stop at the body instead of parsing the whole page.
	for (let i = 0; i < html.length && !done; i += 16_384) parser.write(html.slice(i, i + 16_384));
	parser.end();

	const unique = [...new Set(found.filter((url) => /^https?:/i.test(url)))];
	const isComments = (url: string) => /comments?/i.test(new URL(url).pathname);
	return [...unique.filter((u) => !isComments(u)), ...unique.filter(isComments)];
}

const YOUTUBE_FEEDS = 'https://www.youtube.com/feeds/videos.xml';

/**
 * The feeds of a YouTube page: the channel's videos, and the playlist's when the URL names one.
 * YouTube serves its pages without a feed link to clients outside a browser session (a consent
 * redirect), so the channel comes from the URL, the canonical link or the page's metadata.
 */
export function youtubeFeeds(pageUrl: string, html = ''): string[] {
	const url = new URL(pageUrl);
	if (!/(^|\.)youtube\.com$/.test(url.hostname)) return [];
	const feeds: string[] = [];
	const channel =
		/^\/channel\/(UC[\w-]{22})/.exec(url.pathname)?.[1] ??
		/<link rel="canonical" href="https?:\/\/(?:www\.)?youtube\.com\/channel\/(UC[\w-]{22})"/.exec(
			html
		)?.[1] ??
		/<meta itemprop="(?:channelId|identifier)" content="(UC[\w-]{22})"/.exec(html)?.[1] ??
		/"externalId":"(UC[\w-]{22})"/.exec(html)?.[1];
	const playlist = url.searchParams.get('list');
	if (playlist && /^[\w-]{10,64}$/.test(playlist))
		feeds.push(`${YOUTUBE_FEEDS}?playlist_id=${playlist}`);
	if (channel) feeds.push(`${YOUTUBE_FEEDS}?channel_id=${channel}`);
	return feeds;
}

/**
 * The site of a source: the stored one, or for a YouTube feed with none (never fetched, or an
 * import that gave only youtube.com) the channel or playlist page its feed URL names.
 */
export function sourceSiteUrl(feedUrl: string, siteUrl: string | null): string | null {
	let feed: URL;
	try {
		feed = new URL(feedUrl);
		if (siteUrl && new URL(siteUrl).pathname !== '/') return siteUrl;
	} catch {
		return siteUrl;
	}
	if (!/(^|\.)youtube\.com$/.test(feed.hostname) || feed.pathname !== '/feeds/videos.xml')
		return siteUrl;
	const channel = feed.searchParams.get('channel_id');
	if (channel && /^UC[\w-]{22}$/.test(channel)) return `https://www.youtube.com/channel/${channel}`;
	const playlist = feed.searchParams.get('playlist_id');
	if (playlist && /^[\w-]{10,64}$/.test(playlist))
		return `https://www.youtube.com/playlist?list=${playlist}`;
	return siteUrl;
}

function describe(url: string, feed: ParsedFeed): DiscoveredFeed {
	return {
		url,
		type: sourceTypeOf(url),
		format: feed.format,
		title: feed.title || undefined,
		siteUrl: feed.siteUrl,
		itemCount: feed.items.length,
		newestItemAt: feed.items[0]?.publishedAt
	};
}

/** Fetches candidate feed URLs at once and keeps those that are feeds, in their order. */
async function checkCandidates(
	urls: string[],
	options: DiscoverOptions & { pool: HostPool },
	timeoutMs?: number
): Promise<DiscoveredFeed[]> {
	const results = await Promise.all(
		urls.map(async (url) => {
			try {
				const result = await fetchFeed(url, {
					pool: options.pool,
					dispatcher: options.dispatcher,
					signal: options.signal,
					timeoutMs: timeoutMs ?? options.timeoutMs,
					now: options.now
				});
				// No validators were sent, so a 304 can't happen; treat it as "not a feed" anyway.
				return result.status === 'ok'
					? describe(result.permanentUrl ?? url, result.feed)
					: undefined;
			} catch (error) {
				if (options.signal?.aborted) throw error;
				return undefined;
			}
		})
	);
	const seen = new Set<string>();
	return results.filter((feed): feed is DiscoveredFeed => {
		if (!feed || seen.has(feed.url)) return false;
		seen.add(feed.url);
		return true;
	});
}

/**
 * The feeds at an address. A feed URL gives that feed, a GitHub repository its releases. A page gives the feeds it links to,
 * checked by fetching each one; a page that links to none is tried at the usual feed paths
 * (/feed, /rss.xml…). Throws DiscoveryError when there is no feed, FeedFetchError when the
 * address can't be fetched.
 */
export async function discoverFeeds(
	input: string,
	options: DiscoverOptions = {}
): Promise<DiscoveredFeed[]> {
	const url = normalizeInputUrl(input);
	const pool = options.pool ?? sharedPool();
	const opts = { ...options, pool };

	// A GitHub repository (not one of its .atom feeds) offers its releases (SI-557).
	const repo = /\.atom$/i.test(new URL(url).pathname) ? undefined : githubRepoOf(url);
	if (repo) {
		const sourceUrl = githubSourceUrl(repo);
		const result = await fetchGithubReleases({ url: sourceUrl, config: {} }, opts);
		if (result.status === 'ok') return [describe(sourceUrl, result.feed)];
	}

	const document = await pool.run(url, () =>
		fetchDocument(url, {
			signal: options.signal,
			timeoutMs: options.timeoutMs,
			dispatcher: options.dispatcher
		})
	);
	// No validators were sent, so the server has no reason to answer 304.
	if (document.status !== 'ok') throw new DiscoveryError(`${url} sent no content.`);

	try {
		const feed = parseFeedDocument(document.body, {
			feedUrl: document.finalUrl,
			fetchedAt: options.now?.() ?? new Date()
		});
		return [describe(document.permanentUrl ?? url, feed)];
	} catch (error) {
		if (!(error instanceof FeedFetchError) || error.kind !== 'not_feed') throw error;
	}

	const host = new URL(document.finalUrl).host;
	const linked = [
		...new Set([
			...feedLinks(document.body, document.finalUrl),
			...youtubeFeeds(document.finalUrl, document.body),
			// A consent redirect can lose the channel or playlist; the address entered still has it.
			...youtubeFeeds(url)
		])
	].slice(0, MAX_CANDIDATES);
	const feeds = linked.length ? await checkCandidates(linked, opts) : [];
	if (feeds.length) return feeds;

	const { origin } = new URL(document.finalUrl);
	const guessed = await checkCandidates(
		COMMON_PATHS.map((path) => new URL(path, origin).href),
		opts,
		GUESS_TIMEOUT_MS
	);
	if (guessed.length) return guessed.slice(0, 1);

	throw new DiscoveryError(
		linked.length
			? `${host} links to feeds, but none of them could be read.`
			: `No feed found at ${host}. Paste the feed’s own address if you know it.`
	);
}
