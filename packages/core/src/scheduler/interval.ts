// When to fetch a source next: from how often it posts, and how often it fails.
import type { SourceStatus } from '../db/schema.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export interface ScheduleLimits {
	/** Most often a source is fetched. Default 15 minutes (SCHEDULER_MIN_INTERVAL_MINUTES). */
	minMs: number;
	/** Least often: once a week, for hibernating, failing and dead sources. */
	maxMs: number;
}

export const DEFAULT_LIMITS: ScheduleLimits = { minMs: 15 * MINUTE, maxMs: 7 * DAY };
/** An active (`ok`) source is checked at least once a day, however rarely it posts. */
export const ACTIVE_MAX_MS = DAY;

/** No post for this long: the source hibernates and is checked once a week. */
export const HIBERNATE_AFTER_MS = 90 * DAY;
/** This many failures in a row (about ten days with the backoff) and a source counts as dead. */
export const DEAD_AFTER_FAILURES = 10;
/** Checks per expected gap between two posts. Higher: new posts show up sooner, more requests. */
export const CHECKS_PER_POST = 3;
/** Posts that count for the posting rate: the most recent ones within the hibernation window. */
const RATE_SAMPLE = 20;
/** Until a source has posted twice, it's checked this often. */
const UNKNOWN_RATE_MS = 6 * HOUR;
/** Up to 20 % later, so sources added together don't stay in step. Never earlier: the minimum holds. */
const JITTER = 0.2;

export interface ScheduleInput {
	now: Date;
	/** Publish dates of the source's recent items, any order. */
	postDates: Date[];
	/** Failures in a row, including this fetch. 0 after a successful fetch. */
	consecutiveFailures: number;
	/** HTTP status of this fetch's failure, if it failed. */
	httpStatus?: number;
	/** The source asked to wait this long (Retry-After). */
	retryAfterMs?: number;
	limits?: ScheduleLimits;
	/** For tests: a number in [0, 1). */
	random?: () => number;
}

export interface Schedule {
	status: SourceStatus;
	/** The interval before jitter (the next fetch is up to 20 % later). */
	intervalMs: number;
	nextFetchAt: Date;
}

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

function median(values: number[]): number {
	const sorted = [...values].sort((a, b) => a - b);
	const middle = sorted.length >> 1;
	return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/**
 * How long to wait before checking a source that just fetched fine.
 *
 * The expected gap between posts is the median gap of its recent posts, or half the time
 * since its last post if that is longer (a source that went quiet is checked less often).
 * The source is checked CHECKS_PER_POST times per expected gap, within the limits, and at
 * least once a day (ACTIVE_MAX_MS) unless it hibernates.
 */
export function pollInterval(
	postDates: Date[],
	now: Date,
	limits: ScheduleLimits = DEFAULT_LIMITS
): { intervalMs: number; hibernating: boolean } {
	const times = postDates
		.map((d) => d.getTime())
		.filter((t) => t <= now.getTime())
		.sort((a, b) => b - a);
	const newest = times[0];
	const activeMax = Math.min(limits.maxMs, ACTIVE_MAX_MS);
	if (newest === undefined)
		return { intervalMs: clamp(UNKNOWN_RATE_MS, limits.minMs, activeMax), hibernating: false };

	const silentFor = now.getTime() - newest;
	if (silentFor > HIBERNATE_AFTER_MS) return { intervalMs: limits.maxMs, hibernating: true };

	const recent = times.filter((t) => now.getTime() - t <= HIBERNATE_AFTER_MS).slice(0, RATE_SAMPLE);
	const gaps = recent.slice(1).map((t, i) => recent[i]! - t);
	const typicalGap = gaps.length ? median(gaps) : UNKNOWN_RATE_MS * CHECKS_PER_POST;
	const expectedGap = Math.max(typicalGap, silentFor / 2);
	return {
		intervalMs: clamp(expectedGap / CHECKS_PER_POST, limits.minMs, activeMax),
		hibernating: false
	};
}

/**
 * The status and next fetch time of a source after a fetch.
 *
 * - Fetched fine (or 304): `ok`, or `hibernating` after 90 days without a post. Interval from
 *   the posting rate (pollInterval).
 * - Failed: `failing`. Retries back off from the minimum interval, doubling per failure, up to
 *   a week. After DEAD_AFTER_FAILURES in a row, or at once on 410 Gone, `dead`: checked weekly,
 *   so it comes back by itself if the feed does. A Retry-After is respected.
 */
export function nextSchedule(input: ScheduleInput): Schedule {
	const limits = input.limits ?? DEFAULT_LIMITS;
	const random = input.random ?? Math.random;
	let status: SourceStatus;
	let intervalMs: number;

	if (input.consecutiveFailures > 0) {
		const dead = input.httpStatus === 410 || input.consecutiveFailures >= DEAD_AFTER_FAILURES;
		status = dead ? 'dead' : 'failing';
		intervalMs = dead
			? limits.maxMs
			: clamp(limits.minMs * 2 ** (input.consecutiveFailures - 1), limits.minMs, limits.maxMs);
		if (input.retryAfterMs)
			intervalMs = clamp(Math.max(intervalMs, input.retryAfterMs), limits.minMs, limits.maxMs);
	} else {
		const poll = pollInterval(input.postDates, input.now, limits);
		status = poll.hibernating ? 'hibernating' : 'ok';
		intervalMs = poll.intervalMs;
	}

	const jitter = 1 + random() * JITTER;
	return {
		status,
		intervalMs,
		nextFetchAt: new Date(input.now.getTime() + Math.round(intervalMs * jitter))
	};
}

/** The limits from the environment: SCHEDULER_MIN_INTERVAL_MINUTES (5–60, default 15). */
export function limitsFromEnv(
	env: Record<string, string | undefined> = process.env
): ScheduleLimits {
	const minutes = Number(env.SCHEDULER_MIN_INTERVAL_MINUTES);
	if (!env.SCHEDULER_MIN_INTERVAL_MINUTES || !Number.isFinite(minutes)) return DEFAULT_LIMITS;
	return { ...DEFAULT_LIMITS, minMs: clamp(minutes, 5, 60) * MINUTE };
}
