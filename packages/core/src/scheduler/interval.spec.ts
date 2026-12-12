import { describe, expect, it } from 'vitest';
import {
	DEAD_AFTER_FAILURES,
	DEFAULT_LIMITS,
	limitsFromEnv,
	nextSchedule,
	pollInterval,
	type ScheduleInput
} from './interval.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const now = new Date('2026-11-12T12:00:00Z');
/** `count` posts, the newest `offset` ago, then one every `every`. */
const posts = (count: number, every: number, offset = 0) =>
	Array.from({ length: count }, (_, i) => new Date(now.getTime() - offset - i * every));
const interval = (dates: Date[]) => pollInterval(dates, now).intervalMs;
const schedule = (input: Partial<ScheduleInput>) =>
	nextSchedule({ now, postDates: [], consecutiveFailures: 0, random: () => 0, ...input });

describe('pollInterval', () => {
	it('checks three times per typical gap between posts', () => {
		expect(interval(posts(10, DAY))).toBe(8 * HOUR);
		expect(interval(posts(10, 6 * HOUR))).toBe(2 * HOUR);
	});

	it('never goes below the minimum or above a day', () => {
		expect(interval(posts(20, 5 * MINUTE))).toBe(DEFAULT_LIMITS.minMs);
		expect(interval(posts(5, 30 * DAY))).toBe(DAY);
		// One post a month, the last 10 days ago: still checked daily.
		expect(interval(posts(3, 30 * DAY, 10 * DAY))).toBe(DAY);
	});

	it('keeps the minimum from SCHEDULER_MIN_INTERVAL_MINUTES', () => {
		const limits = limitsFromEnv({ SCHEDULER_MIN_INTERVAL_MINUTES: '60' });
		expect(pollInterval(posts(20, 5 * MINUTE), now, limits).intervalMs).toBe(HOUR);
		expect(pollInterval(posts(5, 30 * DAY), now, limits).intervalMs).toBe(DAY);
	});

	it('slows down for a source that went quiet', () => {
		// Posted hourly, but nothing for 3 days: expect the next post in ~1.5 days, check twice a day.
		expect(interval(posts(10, HOUR, 3 * DAY))).toBe(12 * HOUR);
	});

	it('uses the median, so one long break does not dominate', () => {
		const dates = [...posts(9, 2 * HOUR), new Date(now.getTime() - 40 * DAY)];
		expect(interval(dates)).toBe(40 * MINUTE);
	});

	it('checks every 6 hours until a source has posted twice', () => {
		expect(interval([])).toBe(6 * HOUR);
		expect(interval(posts(1, DAY, HOUR))).toBe(6 * HOUR);
	});

	it('ignores dates in the future', () => {
		expect(interval([new Date(now.getTime() + DAY), ...posts(10, DAY)])).toBe(8 * HOUR);
	});

	it('lets a source hibernate after 90 days without a post', () => {
		expect(pollInterval(posts(10, DAY, 91 * DAY), now)).toEqual({
			intervalMs: 7 * DAY,
			hibernating: true
		});
		expect(pollInterval(posts(10, DAY, 89 * DAY), now).hibernating).toBe(false);
	});
});

describe('nextSchedule', () => {
	it('schedules a healthy source from its posting rate', () => {
		expect(schedule({ postDates: posts(10, DAY) })).toEqual({
			status: 'ok',
			intervalMs: 8 * HOUR,
			nextFetchAt: new Date(now.getTime() + 8 * HOUR)
		});
		expect(schedule({ postDates: posts(3, DAY, 100 * DAY) }).status).toBe('hibernating');
	});

	it('backs off after failures, doubling from the minimum up to a week', () => {
		const backoff = (failures: number) => schedule({ consecutiveFailures: failures }).intervalMs;
		expect(backoff(1)).toBe(15 * MINUTE);
		expect(backoff(2)).toBe(30 * MINUTE);
		expect(backoff(5)).toBe(4 * HOUR);
		expect(backoff(9)).toBe(64 * HOUR);
		expect(schedule({ consecutiveFailures: 3 }).status).toBe('failing');
	});

	it('declares a source dead after ten failures in a row, or at once on 410 Gone', () => {
		expect(schedule({ consecutiveFailures: DEAD_AFTER_FAILURES - 1 }).status).toBe('failing');
		expect(schedule({ consecutiveFailures: DEAD_AFTER_FAILURES })).toMatchObject({
			status: 'dead',
			intervalMs: 7 * DAY
		});
		expect(schedule({ consecutiveFailures: 1, httpStatus: 410 })).toMatchObject({
			status: 'dead',
			intervalMs: 7 * DAY
		});
	});

	it('waits at least as long as Retry-After asks', () => {
		expect(schedule({ consecutiveFailures: 1, retryAfterMs: 2 * HOUR }).intervalMs).toBe(2 * HOUR);
		expect(schedule({ consecutiveFailures: 1, retryAfterMs: 30 * DAY }).intervalMs).toBe(7 * DAY);
	});

	it('adds up to 20 % jitter, never less than the interval', () => {
		const at = (r: number) =>
			schedule({ postDates: posts(10, DAY), random: () => r }).nextFetchAt.getTime() -
			now.getTime();
		expect(at(0)).toBe(8 * HOUR);
		expect(at(0.5)).toBe(31_680_000); // 8.8 hours
		expect(at(0.999999)).toBeLessThanOrEqual(9.6 * HOUR);
	});
});

describe('limitsFromEnv', () => {
	it('reads the minimum interval, kept between 5 and 60 minutes', () => {
		expect(limitsFromEnv({})).toEqual(DEFAULT_LIMITS);
		expect(limitsFromEnv({ SCHEDULER_MIN_INTERVAL_MINUTES: '5' }).minMs).toBe(5 * MINUTE);
		expect(limitsFromEnv({ SCHEDULER_MIN_INTERVAL_MINUTES: '1' }).minMs).toBe(5 * MINUTE);
		expect(limitsFromEnv({ SCHEDULER_MIN_INTERVAL_MINUTES: '120' }).minMs).toBe(60 * MINUTE);
		expect(limitsFromEnv({ SCHEDULER_MIN_INTERVAL_MINUTES: 'soon' })).toEqual(DEFAULT_LIMITS);
	});
});
