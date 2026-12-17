import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { IMMEDIATE, type Db } from '../db/client.ts';
import { sourceSiteUrl } from '../feeds/discover.ts';
import { sourceTypes, sourceTypeOfUrl } from '../feeds/source-types.ts';
import { carriedBy, carriedGuid, holdsCarriedCopy, notCarried } from './carried.ts';
import { muteSourceItems } from './filters.ts';
import { assertCanFollow, forgetQuotaUsage } from './quotas.ts';
import {
	actionRules,
	checkAnswers,
	filterRules,
	itemKeywords,
	itemPipeline,
	itemPipelineSteps,
	itemResearch,
	items,
	itemSaves,
	itemSummaries,
	sources,
	subscriptions,
	subscriptionTags,
	tags,
	userItems,
	type SourceType
} from '../db/schema.ts';
import { RECIPE_BROKEN, recipeOf, type WebRecipe } from '../feeds/web-page.ts';

/** How many existing items a new subscriber gets from a source others already follow. */
export const BACKFILL_ITEMS = 50;

export interface SubscribeInput {
	type: SourceType;
	url: string;
	/** Overrides the source's own title for this user. */
	title?: string;
	/** Tag names, created for the user if missing (Inoreader folders). */
	tags?: string[];
	/** Type-specific settings for a new source, such as a JSON API's mapping. */
	config?: Record<string, unknown>;
}

/**
 * The type of a followed URL: YouTube channel and playlist feeds are `youtube` (SI-526), GitHub
 * repository pages `github` (SI-557), everything else `rss` (feeds/source-types.ts).
 */
export function sourceTypeOf(url: string): SourceType {
	return sourceTypeOfUrl(url);
}

type DbOrTx = Db | Parameters<Parameters<Db['transaction']>[0]>[0];

/**
 * The source with this URL, or the one that moved away from it: a feed that redirected
 * permanently keeps its old URLs in `config.previousUrls`, so importing an old OPML file
 * finds it again instead of adding the old URL as a new source.
 */
export function findSource(db: DbOrTx, type: SourceType, url: string) {
	return (
		db
			.select()
			.from(sources)
			.where(and(eq(sources.type, type), eq(sources.url, url)))
			.get() ??
		db
			.select()
			.from(sources)
			.where(
				and(
					eq(sources.type, type),
					sql`exists (select 1 from json_each(${sources.config}, '$.previousUrls') where value = ${url})`
				)
			)
			.get()
	);
}

/**
 * Follows a source. The source row is shared: a URL another user already follows is not added
 * again. Subscribing twice returns the existing subscription.
 */
export function subscribe(db: Db, userId: string, input: SubscribeInput) {
	return db.transaction((tx) => {
		let source = findSource(tx, input.type, input.url);
		// A new subscription must fit the account's quota (SI-563). The links source is the
		// account's own; adding links checks the storage instead (links.ts).
		const followed =
			source &&
			tx
				.select({ id: subscriptions.id })
				.from(subscriptions)
				.where(and(eq(subscriptions.userId, userId), eq(subscriptions.sourceId, source.id)))
				.get();
		if (!followed && input.type !== 'link') assertCanFollow(tx, userId);
		if (!source) {
			tx.insert(sources)
				.values({ type: input.type, url: input.url, config: input.config ?? {} })
				.onConflictDoNothing()
				.run();
			source = findSource(tx, input.type, input.url)!;
		}

		tx.insert(subscriptions)
			.values({ userId, sourceId: source.id, title: input.title })
			.onConflictDoNothing()
			.run();
		const subscription = tx
			.select()
			.from(subscriptions)
			.where(and(eq(subscriptions.userId, userId), eq(subscriptions.sourceId, source.id)))
			.get()!;

		for (const name of normalizeTags(input.tags ?? [])) {
			tx.insert(subscriptionTags)
				.values({ subscriptionId: subscription.id, tagId: tagId(tx, userId, name) })
				.onConflictDoNothing()
				.run();
		}

		backfill(tx, userId, source);
		return { source, subscription };
	}, IMMEDIATE);
}

/**
 * A source others already follow has items: gives a new subscriber the latest ones, and the
 * user's filter rules (SI-554) mute what they match of them. Never someone's carried copies
 * (carried.ts), nor a post the user has as a copy of their own.
 */
function backfill(tx: DbOrTx, userId: string, source: { id: string; type: SourceType }) {
	const limit = sourceTypes[source.type]?.backfillItems ?? BACKFILL_ITEMS;
	tx.run(sql`
		insert into ${userItems} (user_id, item_id, published_at)
		select ${userId}, ${items.id}, ${items.publishedAt} from ${items}
		where ${items.sourceId} = ${source.id} and ${notCarried}
			and not ${holdsCarriedCopy(userId, source.id, sql`${items.guid}`, sql`${items.url}`)}
		order by ${items.publishedAt} desc
		limit ${limit}
		on conflict do nothing
	`);
	muteSourceItems(tx, userId, source.id);
}

export interface SubscriptionView {
	id: string;
	sourceId: string;
	type: SourceType;
	url: string;
	/** The human-facing site, from the feed. */
	siteUrl: string | null;
	/** The user's title if set, else the source's own, else the URL. */
	title: string;
	/** The user's own name for the source, if they gave one. */
	customTitle: string | null;
	/** The title the feed gives itself. Null until the first fetch. */
	sourceTitle: string | null;
	paused: boolean;
	weight: number;
	alwaysShow: boolean;
	/** Load the full article for new items (SI-568). */
	fullArticle: boolean;
	/** "Notify me" (SI-583): its new items push when push is limited to chosen sources. */
	notify: boolean;
	status: (typeof sources.$inferSelect)['status'];
	lastItemAt: Date | null;
	lastFetchedAt: Date | null;
	/** When the scheduler fetches the source next (SI-522). Null: never fetched, due now. */
	nextFetchAt: Date | null;
	/** The current polling interval, learned from how often the source posts. */
	fetchIntervalSeconds: number | null;
	consecutiveFailures: number;
	lastError: string | null;
	tags: string[];
	/** A web page source's recipe (feeds/web-page.ts); null for other types. */
	recipe: WebRecipe | null;
	/** Why a web page's recipe stopped finding posts, until a fetch works again. */
	recipeBroken: string | null;
}

export function listSubscriptions(db: Db, userId: string): SubscriptionView[] {
	return querySubscriptions(db, userId);
}

/** One of the user's subscriptions, or undefined if it doesn't exist or isn't theirs. */
export function getSubscription(
	db: Db,
	userId: string,
	subscriptionId: string
): SubscriptionView | undefined {
	return querySubscriptions(db, userId, subscriptionId)[0];
}

function querySubscriptions(db: Db, userId: string, subscriptionId?: string): SubscriptionView[] {
	const rows = db
		.select({
			id: subscriptions.id,
			sourceId: sources.id,
			type: sources.type,
			url: sources.url,
			siteUrl: sources.siteUrl,
			customTitle: subscriptions.title,
			sourceTitle: sources.title,
			paused: subscriptions.paused,
			weight: subscriptions.weight,
			alwaysShow: subscriptions.alwaysShow,
			fullArticle: subscriptions.fullArticle,
			notify: subscriptions.notify,
			status: sources.status,
			lastItemAt: sources.lastItemAt,
			lastFetchedAt: sources.lastFetchedAt,
			nextFetchAt: sources.nextFetchAt,
			fetchIntervalSeconds: sources.fetchIntervalSeconds,
			consecutiveFailures: sources.consecutiveFailures,
			lastError: sources.lastError,
			config: sources.config
		})
		.from(subscriptions)
		.innerJoin(sources, eq(sources.id, subscriptions.sourceId))
		.where(
			and(
				eq(subscriptions.userId, userId),
				subscriptionId ? eq(subscriptions.id, subscriptionId) : undefined
			)
		)
		.orderBy(asc(sql`lower(coalesce(${subscriptions.title}, ${sources.title}, ${sources.url}))`))
		.all();

	const tagRows = rows.length
		? db
				.select({ subscriptionId: subscriptionTags.subscriptionId, name: tags.name })
				.from(subscriptionTags)
				.innerJoin(tags, eq(tags.id, subscriptionTags.tagId))
				.where(
					and(
						eq(tags.userId, userId),
						inArray(
							subscriptionTags.subscriptionId,
							rows.map((r) => r.id)
						)
					)
				)
				.orderBy(asc(tags.name))
				.all()
		: [];

	return rows.map(({ config, ...row }) => {
		const broken = config[RECIPE_BROKEN];
		return {
			...row,
			siteUrl: sourceSiteUrl(row.url, row.siteUrl),
			title: row.customTitle ?? row.sourceTitle ?? row.url,
			tags: tagRows.filter((t) => t.subscriptionId === row.id).map((t) => t.name),
			recipe: row.type === 'web' ? (recipeOf(config) ?? null) : null,
			recipeBroken: row.type === 'web' && typeof broken === 'string' ? broken : null
		};
	});
}

export type SubscriptionPatch = Partial<
	Pick<
		typeof subscriptions.$inferInsert,
		'title' | 'paused' | 'weight' | 'alwaysShow' | 'fullArticle' | 'notify'
	>
>;

/** Changes the user's own subscription. Returns false if it doesn't exist or isn't theirs. */
export function updateSubscription(
	db: Db,
	userId: string,
	subscriptionId: string,
	patch: SubscriptionPatch
): boolean {
	const result = db
		.update(subscriptions)
		.set(patch)
		.where(and(eq(subscriptions.id, subscriptionId), eq(subscriptions.userId, userId)))
		.run();
	return result.changes > 0;
}

/** Longest tag name kept, and most tags on one subscription. */
export const MAX_TAG_LENGTH = 60;
export const MAX_TAGS = 20;

/**
 * Tag names as the user means them: trimmed, inner whitespace collapsed, empty ones and
 * duplicates (ignoring case) dropped, cut to MAX_TAG_LENGTH, at most MAX_TAGS.
 */
export function normalizeTags(names: Iterable<string>): string[] {
	const seen = new Map<string, string>();
	for (const raw of names) {
		const name = raw.replace(/\s+/g, ' ').trim().slice(0, MAX_TAG_LENGTH).trim();
		if (name && !seen.has(name.toLowerCase())) seen.set(name.toLowerCase(), name);
	}
	return [...seen.values()].slice(0, MAX_TAGS);
}

/**
 * The id of the user's tag with this name, created if missing. Case doesn't matter: "news"
 * finds an existing "News", which keeps its spelling.
 */
export function tagId(db: DbOrTx, userId: string, name: string): string {
	const find = () =>
		db
			.select({ id: tags.id })
			.from(tags)
			.where(and(eq(tags.userId, userId), sql`lower(${tags.name}) = lower(${name})`))
			.get();
	const existing = find();
	if (existing) return existing.id;
	db.insert(tags).values({ userId, name }).onConflictDoNothing().run();
	return find()!.id;
}

/** The names of every tag the user has, for suggestions. */
export function listTags(db: Db, userId: string): string[] {
	return db
		.select({ name: tags.name })
		.from(tags)
		.where(eq(tags.userId, userId))
		.orderBy(asc(sql`lower(${tags.name})`))
		.all()
		.map((t) => t.name);
}

export interface SubscriptionEdit {
	/** The user's name for the source. Null or empty: the source's own title again. */
	title?: string | null;
	/** Paused sources leave the stream; they are not fetched unless someone else follows them. */
	paused?: boolean;
	/** Replaces the subscription's tags. Tags no subscription uses any more are removed. */
	tags?: string[];
	/** Load the full article for new items of this source (SI-568). */
	fullArticle?: boolean;
	/** Items of this source skip the AI gate and are never filtered out (SI-539). */
	alwaysShow?: boolean;
	/** "Notify me" (SI-583): new items push when push is limited to chosen sources. */
	notify?: boolean;
	/** How much the source counts in ranking, MIN_WEIGHT–MAX_WEIGHT (SI-538). */
	weight?: number;
}

// Source weights (SI-538): how much a source counts when items are ranked (SI-542). 1 is
// neutral. docs/sources.md#weight

export const MIN_WEIGHT = 0.1;
export const MAX_WEIGHT = 2;
export const NEUTRAL_WEIGHT = 1;

/** A weight within range, rounded to two places, or undefined. */
export function validWeight(value: unknown): number | undefined {
	if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
	if (value < MIN_WEIGHT || value > MAX_WEIGHT) return undefined;
	return Math.round(value * 100) / 100;
}

/**
 * Changes the user's own subscription: title, paused, tags. Returns the subscription as it
 * is now, or undefined if it doesn't exist or isn't theirs.
 */
export function editSubscription(
	db: Db,
	userId: string,
	subscriptionId: string,
	edit: SubscriptionEdit
): SubscriptionView | undefined {
	const found = db.transaction((tx) => {
		const owned = tx
			.select({ id: subscriptions.id })
			.from(subscriptions)
			.where(and(eq(subscriptions.id, subscriptionId), eq(subscriptions.userId, userId)))
			.get();
		if (!owned) return false;

		const patch: SubscriptionPatch = {};
		if (edit.title !== undefined) patch.title = edit.title?.replace(/\s+/g, ' ').trim() || null;
		if (edit.paused !== undefined) patch.paused = edit.paused;
		if (edit.fullArticle !== undefined) patch.fullArticle = edit.fullArticle;
		if (edit.alwaysShow !== undefined) patch.alwaysShow = edit.alwaysShow;
		if (edit.notify !== undefined) patch.notify = edit.notify;
		if (edit.weight !== undefined) {
			const weight = validWeight(edit.weight);
			if (weight === undefined)
				throw new RangeError(`A weight is a number from ${MIN_WEIGHT} to ${MAX_WEIGHT}.`);
			patch.weight = weight;
		}
		if (Object.keys(patch).length) {
			tx.update(subscriptions).set(patch).where(eq(subscriptions.id, subscriptionId)).run();
		}

		if (edit.tags !== undefined) {
			tx.delete(subscriptionTags).where(eq(subscriptionTags.subscriptionId, subscriptionId)).run();
			for (const name of normalizeTags(edit.tags)) {
				tx.insert(subscriptionTags)
					.values({ subscriptionId, tagId: tagId(tx, userId, name) })
					.onConflictDoNothing()
					.run();
			}
			removeUnusedTags(tx, userId);
		}
		return true;
	}, IMMEDIATE);
	return found ? getSubscription(db, userId, subscriptionId) : undefined;
}

/** Tags exist only through the subscriptions that carry them. */
function removeUnusedTags(db: DbOrTx, userId: string) {
	db.delete(tags)
		.where(
			and(
				eq(tags.userId, userId),
				sql`not exists (select 1 from ${subscriptionTags} where ${subscriptionTags.tagId} = ${tags.id})`
			)
		)
		.run();
}

/**
 * Stops following a source. The user's items from it go too, except starred ones.
 * Returns false if the subscription doesn't exist or isn't theirs.
 */
export function unsubscribe(db: Db, userId: string, subscriptionId: string): boolean {
	return db.transaction((tx) => {
		const subscription = tx
			.select({ sourceId: subscriptions.sourceId })
			.from(subscriptions)
			.where(and(eq(subscriptions.id, subscriptionId), eq(subscriptions.userId, userId)))
			.get();
		if (!subscription) return false;
		dropSourceItems(tx, userId, subscription.sourceId);
		tx.delete(subscriptions).where(eq(subscriptions.id, subscriptionId)).run();
		removeUnusedTags(tx, userId);
		return true;
	}, IMMEDIATE);
}

/**
 * Takes a source's items out of the user's stream, except starred ones, and out of their AI
 * pipeline: what unfollowing a source does to them.
 */
function dropSourceItems(tx: DbOrTx, userId: string, sourceId: string) {
	// The text the account keeps may shrink: count it again on the next check (SI-563).
	forgetQuotaUsage(userId);
	tx.delete(userItems)
		.where(
			and(
				eq(userItems.userId, userId),
				isNull(userItems.starredAt),
				inArray(
					userItems.itemId,
					tx.select({ id: items.id }).from(items).where(eq(items.sourceId, sourceId))
				)
			)
		)
		.run();
	// The removed items leave the AI pipeline too, so no paid stage runs for them (SI-533).
	// A running batch skips them from its next stage on.
	tx.run(sql`delete from ${itemPipelineSteps} where ${itemPipelineSteps.userId} = ${userId}
		and ${itemPipelineSteps.itemId} in (select ${items.id} from ${items} where ${items.sourceId} = ${sourceId})
		and not exists (select 1 from ${userItems} where ${userItems.userId} = ${userId} and ${userItems.itemId} = ${itemPipelineSteps.itemId})`);
	tx.run(sql`delete from ${itemPipeline} where ${itemPipeline.userId} = ${userId}
		and ${itemPipeline.itemId} in (select ${items.id} from ${items} where ${items.sourceId} = ${sourceId})
		and not exists (select 1 from ${userItems} where ${userItems.userId} = ${userId} and ${userItems.itemId} = ${itemPipeline.itemId})`);
	// The user's carried copies (carried.ts) are theirs alone: gone with their stream row.
	tx.run(sql`delete from ${items} where ${items.sourceId} = ${sourceId}
		and ${carriedBy(userId, sql`${items.guid}`)}
		and not exists (select 1 from ${userItems} where ${userItems.itemId} = ${items.id})`);
}

/** The user's own rows about an item, which follow it to its copy. */
const PER_USER_ITEM_TABLES = [
	userItems,
	itemKeywords,
	itemSaves,
	itemPipeline,
	itemPipelineSteps,
	itemResearch,
	checkAnswers
];

/**
 * Takes the user's items of one source to another (SI-572). Items are shared by everyone who
 * follows a source, so each one the user has gets a copy of the user's own in the new source
 * (carried.ts): a guid that no fetch makes, no story, never given to another account. The
 * user's rows about the item (read, starred, saved, keywords, research, checks, pipeline) move
 * to the copy, and its summaries are copied, so no paid AI stage runs again for a finished
 * item; one still on its way through the pipeline starts over. The old items stay for whoever
 * else follows the old source.
 */
function carryItems(tx: DbOrTx, userId: string, from: string, to: string) {
	const owned = tx
		.select()
		.from(items)
		.innerJoin(userItems, eq(userItems.itemId, items.id))
		.where(and(eq(items.sourceId, from), eq(userItems.userId, userId)))
		.all()
		.map((row) => row.items);
	for (const item of owned) {
		// A fresh id and search row (the full-text trigger gives it one).
		const { id, sourceId, searchRowid, ...copy } = item;
		void sourceId;
		void searchRowid;
		const guid = carriedGuid(userId, item.guid);
		tx.insert(items)
			.values({
				...copy,
				guid,
				sourceId: to,
				storyId: null,
				storyMatch: null,
				storySame: null,
				storyJoinedAt: null
			})
			.onConflictDoNothing()
			.run();
		const target = tx
			.select({ id: items.id })
			.from(items)
			.where(and(eq(items.sourceId, to), eq(items.guid, guid)))
			.get()!;
		tx.run(sql`insert or ignore into ${itemSummaries}
			(item_id, language, summary, key_points, original_language, model, created_at)
			select ${target.id}, language, summary, key_points, original_language, model, created_at
			from ${itemSummaries} where item_id = ${id}`);
		for (const table of PER_USER_ITEM_TABLES) {
			tx.run(sql`update or ignore ${table} set item_id = ${target.id}
				where user_id = ${userId} and item_id = ${id}`);
			tx.run(sql`delete from ${table} where user_id = ${userId} and item_id = ${id}`);
		}
		// A batch that has the item holds the old id: the copy goes through the pipeline anew.
		tx.update(itemPipeline)
			.set({ status: 'queued', batchId: null })
			.where(
				and(
					eq(itemPipeline.userId, userId),
					eq(itemPipeline.itemId, target.id),
					inArray(itemPipeline.status, ['queued', 'running'])
				)
			)
			.run();
	}
}

/**
 * Moves the user's subscription to another source of the same kind, as a new recipe does
 * (SI-572): the subscription keeps its id, title, tags and settings, and the user's filter and
 * action rules that name the old source name the new one. The user's items go along
 * (carryItems()), read, starred and summarized as they were; the new source's latest items
 * arrive as for a new follower. The caller checks that the user doesn't follow the new source
 * already.
 */
export function moveSubscription(
	tx: DbOrTx,
	userId: string,
	subscriptionId: string,
	from: string,
	to: { id: string; type: SourceType }
) {
	carryItems(tx, userId, from, to.id);
	dropSourceItems(tx, userId, from);
	tx.update(subscriptions)
		.set({ sourceId: to.id })
		.where(and(eq(subscriptions.id, subscriptionId), eq(subscriptions.userId, userId)))
		.run();
	for (const table of [filterRules, actionRules]) {
		const named = tx
			.select({ id: table.id, conditions: table.conditions })
			.from(table)
			.where(
				and(
					eq(table.userId, userId),
					sql`exists (select 1 from json_each(${table.conditions}) where json_extract(value, '$.sourceId') = ${from})`
				)
			)
			.all();
		for (const rule of named) {
			const conditions = rule.conditions.map((c) =>
				c.type === 'source' && c.sourceId === from ? { ...c, sourceId: to.id } : c
			);
			tx.update(table).set({ conditions }).where(eq(table.id, rule.id)).run();
		}
	}
	backfill(tx, userId, to);
}

/**
 * Stops following the given sources that are dead (SI-555): the stats dashboard's clean-up.
 * Sources that aren't the user's, or that came back to life since the page showed them, stay.
 * Starred items stay, as with `unsubscribe`. Returns the titles of the sources removed.
 */
export function unsubscribeDead(db: Db, userId: string, subscriptionIds: string[]): string[] {
	const wanted = new Set(subscriptionIds);
	const dead = querySubscriptions(db, userId).filter(
		(s) => s.status === 'dead' && wanted.has(s.id)
	);
	return dead.filter((s) => unsubscribe(db, userId, s.id)).map((s) => s.title);
}

/** Unused sources (nobody follows them) are not fetched; removing them is up to retention. */
export function sourcesWithoutSubscribers(db: Db) {
	return db
		.select({ id: sources.id, url: sources.url })
		.from(sources)
		.leftJoin(subscriptions, eq(subscriptions.sourceId, sources.id))
		.where(isNull(subscriptions.id))
		.orderBy(desc(sources.createdAt))
		.all();
}
