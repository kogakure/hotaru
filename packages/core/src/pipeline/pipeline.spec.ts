import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import type { Storage } from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase, runMigrations, type Db } from '../db/client.ts';
import { recordAiCall } from '../ai/ledger.ts';
import {
	aiCalls,
	itemPipeline,
	itemPipelineSteps,
	pipelineBatches,
	userItems
} from '../db/schema.ts';
import { deleteAccount } from '../services/accounts.ts';
import { addItems } from '../services/items.ts';
import { subscribe, unsubscribe } from '../services/sources.ts';
import { createUser, testDb } from '../services/test-db.ts';
import { loggingStage } from './fixtures/crash-worker.ts';
import { Pipeline, type PipelineOptions } from './pipeline.ts';
import { eachUnit, type PipelineStage, type StageUnit } from './stage.ts';
import {
	createBatches,
	decodeExecutionCursor,
	encodeExecutionCursor,
	enqueueArrivals,
	executionCounts,
	failBatch,
	startBatch,
	writeSteps,
	listExecutions,
	pipelineEnabledSince,
	rerunItem,
	setPipelineStages
} from './store.ts';

let db: Db;
let alice: string;
let bob: string;
let pipeline: Pipeline | undefined;
const dirs: string[] = [];

beforeEach(() => {
	({ db } = testDb());
	alice = createUser(db, 'alice', 'admin');
	bob = createUser(db, 'bob', 'admin');
});

afterEach(async () => {
	await pipeline?.close();
	pipeline = undefined;
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const EPOCH = () => new Date(0);
const silent = () => {};

/** `users` follow one feed with `n` items. Returns the item IDs. */
function feed(n: number, users: string[] = [alice], database: Db = db): string[] {
	let sourceId = '';
	for (const user of users)
		sourceId = subscribe(database, user, { type: 'rss', url: 'https://example.test/feed' }).source
			.id;
	addItems(
		database,
		sourceId,
		Array.from({ length: n }, (_, i) => ({
			guid: `item-${i + 1}`,
			url: `https://example.test/${i + 1}`,
			title: `Item ${i + 1}`,
			publishedAt: new Date(Date.UTC(2026, 10, i + 1))
		}))
	);
	return database
		.select({ id: userItems.itemId })
		.from(userItems)
		.where(eq(userItems.userId, users[0] as string))
		.all()
		.map((row) => row.id)
		.sort();
}

/** A stage that records every unit it is given. */
function recordingStage(
	name: string,
	overrides: Partial<PipelineStage> = {},
	calls: StageUnit[] = []
): PipelineStage & { calls: StageUnit[] } {
	return {
		name,
		label: name,
		scope: 'user',
		paid: false,
		defaultEnabled: true,
		run: async (_context, units) => {
			calls.push(...units);
			return units.map(() => ({ status: 'done', note: `${name} ok` }));
		},
		...overrides,
		calls
	};
}

async function open(options: PipelineOptions = {}) {
	pipeline = await Pipeline.open(db, { now: EPOCH, log: silent, ...options });
	return pipeline;
}

describe('the item pipeline', () => {
	it('queues nothing while there are no stages', async () => {
		feed(3);
		await (await open({ stages: [] })).idle();
		expect(db.select().from(itemPipeline).all()).toEqual([]);
		expect(pipelineEnabledSince(db)).toBeUndefined();
	});

	it('takes every new item through the stages, in order', async () => {
		const ids = feed(3, [alice, bob]);
		const order: string[] = [];
		const shared = recordingStage('extract', {
			scope: 'item',
			run: async (_c, units) => {
				order.push('extract');
				shared.calls.push(...units);
				return units.map(() => ({ status: 'done' as const }));
			}
		});
		const own = recordingStage('score', {
			run: async (_c, units) => {
				order.push('score');
				own.calls.push(...units);
				return units.map(() => ({ status: 'done' as const, note: '42' }));
			}
		});
		await (await open({ stages: [shared, own] })).idle();

		expect(order).toEqual(['extract', 'score']);
		// The item stage ran once per item, for both users.
		expect(shared.calls).toHaveLength(3);
		expect(shared.calls.every((unit) => unit.userIds.length === 2)).toBe(true);
		// The user stage ran once per user and item.
		expect(own.calls).toHaveLength(6);

		const executions = listExecutions(db, alice);
		expect(executions.map((e) => e.itemId).sort()).toEqual(ids);
		expect(executions.every((e) => e.status === 'done')).toBe(true);
		expect(executions[0]?.steps.map((s) => [s.stage, s.status, s.note])).toEqual([
			['extract', 'done', null],
			['score', 'done', '42']
		]);
		expect(executionCounts(db, bob)).toMatchObject({ done: 3, queued: 0, failed: 0 });
		expect(db.select({ status: pipelineBatches.status }).from(pipelineBatches).all()).toEqual([
			{ status: 'done' }
		]);
	});

	it('finishes a batch whose account is deleted while it runs (SI-563)', async () => {
		feed(2, [alice, bob]);
		const later = recordingStage('score');
		const first = recordingStage('extract', {
			scope: 'item',
			run: async (_c, units) => {
				// Alice deletes her account while the batch works on her items; a paid call that
				// was already running records its cost for the others only.
				deleteAccount(db, alice);
				recordAiCall(db, {
					callId: 'gen-1',
					userIds: [alice, bob],
					stage: 'extract',
					kind: 'model',
					model: 'm',
					tokensIn: 10,
					tokensOut: 10,
					costUsd: 0.02,
					at: new Date()
				});
				return units.map(() => ({ status: 'done' as const }));
			}
		});
		await (await open({ stages: [first, later] })).idle();

		expect(db.select({ status: pipelineBatches.status }).from(pipelineBatches).all()).toEqual([
			{ status: 'done' }
		]);
		// Only Bob's units reached the next stage, and he paid for the call.
		expect(later.calls.every((unit) => unit.userIds.every((id) => id === bob))).toBe(true);
		expect(executionCounts(db, bob)).toMatchObject({ done: 2, failed: 0 });
		expect(db.select().from(aiCalls).all()).toEqual([
			expect.objectContaining({ userId: bob, costUsd: 0.02 })
		]);
	});

	it('splits the items into batches', async () => {
		feed(5);
		const stage = recordingStage('score');
		const sizes: number[] = [];
		stage.run = async (_c, units) => {
			sizes.push(units.length);
			return units.map(() => ({ status: 'done' }));
		};
		await (await open({ stages: [stage], batchSize: 2, maxLiveBatches: 1 })).idle();
		expect(sizes).toEqual([2, 2, 1]);
		expect(executionCounts(db, alice).done).toBe(5);
	});

	it('forms the next batch as soon as one finishes, not at the next tick (SI-591)', async () => {
		feed(5);
		const stage = recordingStage('score');
		(await open({ stages: [stage], batchSize: 2, maxLiveBatches: 1, tickMs: 3_600_000 })).start();
		await vi.waitFor(() => expect(executionCounts(db, alice).done).toBe(5), { timeout: 5000 });
	});

	it('only queues items that arrived after it was turned on', async () => {
		feed(2);
		const stage = recordingStage('score');
		await (await open({ stages: [stage], now: () => new Date(Date.now() + 60_000) })).idle();
		expect(stage.calls).toEqual([]);
		expect(pipelineEnabledSince(db)).toBeDefined();
	});

	it('skips a stage a user turned off', async () => {
		feed(1, [alice, bob]);
		setPipelineStages(db, bob, { score: false });
		const stage = recordingStage('score');
		await (await open({ stages: [stage] })).idle();
		expect(stage.calls.map((unit) => unit.userIds)).toEqual([[alice]]);
		const [step] = listExecutions(db, bob)[0]?.steps ?? [];
		expect(step).toMatchObject({ stage: 'score', status: 'skipped', reason: 'disabled' });
		// Every stage skipped: the item counts as skipped.
		expect(listExecutions(db, bob)[0]?.status).toBe('skipped');
	});

	it('skips paid stages for a user over budget', async () => {
		feed(1, [alice, bob]);
		const stage = recordingStage('summarize', { paid: true, scope: 'item' });
		await (await open({ stages: [stage], allowPaid: (user) => user === alice })).idle();
		expect(stage.calls).toEqual([{ itemId: expect.any(String), userIds: [alice] }]);
		expect(listExecutions(db, bob)[0]?.steps[0]).toMatchObject({
			status: 'skipped',
			reason: 'budget'
		});
	});

	it('marks an item failed, and skips its later stages', async () => {
		const [bad] = feed(2);
		const gate = recordingStage('gate', {
			run: async (_c, units) =>
				units.map((unit) =>
					unit.itemId === bad ? { status: 'failed', error: 'jev timed out' } : { status: 'done' }
				)
		});
		const score = recordingStage('score');
		await (await open({ stages: [gate, score] })).idle();

		expect(score.calls.map((unit) => unit.itemId)).not.toContain(bad);
		const failed = listExecutions(db, alice, { status: 'failed' });
		expect(failed).toHaveLength(1);
		expect(failed[0]?.error).toBe('gate: jev timed out');
		expect(failed[0]?.steps.map((s) => [s.stage, s.status, s.reason])).toEqual([
			['gate', 'failed', null],
			['score', 'skipped', 'upstream_failed']
		]);
	});

	it('fails every unit of a stage that throws, and goes on', async () => {
		feed(2);
		const broken = recordingStage('extract', {
			run: async () => {
				throw new Error('boom');
			}
		});
		await (await open({ stages: [broken] })).idle();
		expect(executionCounts(db, alice).failed).toBe(2);
		expect(listExecutions(db, alice)[0]?.error).toBe('extract: boom');
	});

	it('runs an item again on request', async () => {
		const [first] = feed(1);
		const stage = recordingStage('score');
		const p = await open({ stages: [stage] });
		await p.idle();
		expect(stage.calls).toHaveLength(1);

		expect(rerunItem(db, alice, first as string)).toBe('queued');
		// Already queued: a second request changes nothing.
		expect(rerunItem(db, alice, first as string)).toBe('busy');
		expect(rerunItem(db, bob, first as string)).toBe('not_found');
		await p.idle();
		expect(stage.calls).toHaveLength(2);
		expect(listExecutions(db, alice)[0]).toMatchObject({ status: 'done', runs: 2 });
	});

	it('runs a failed item again by itself, after 2, 5 and 15 minutes, then gives up', async () => {
		const [item] = feed(1);
		let clock = new Date('2026-11-15T12:00:00Z');
		let failures = 10;
		const calls: StageUnit[] = [];
		const stage = recordingStage('keywords', {
			run: async (_c, units) => {
				calls.push(...units);
				return units.map(() =>
					failures-- > 0 ? { status: 'failed', error: 'no valid JSON' } : { status: 'done' }
				);
			}
		});
		const p = await open({ stages: [stage], now: () => clock });
		const at = (minutes: number) => new Date(clock.getTime() + minutes * 60_000);
		const execution = () => listExecutions(db, alice)[0]!;

		await p.idle();
		expect(execution()).toMatchObject({ status: 'failed', runs: 1, retries: 0 });
		expect(execution().retryAt).toEqual(at(2));

		// Not yet: a minute later nothing happens.
		clock = at(1);
		await p.idle();
		expect(calls).toHaveLength(1);

		for (const [minutes, retries] of [
			[1, 1],
			[5, 2],
			[15, 3]
		] as const) {
			clock = at(minutes);
			await p.idle();
			expect(execution()).toMatchObject({ status: 'failed', retries, runs: retries + 1 });
		}
		expect(calls).toHaveLength(4);
		// Retried enough: it stays failed.
		expect(execution().retryAt).toBeNull();
		clock = at(60);
		await p.idle();
		expect(calls).toHaveLength(4);

		// "Run again" starts the retries over.
		failures = 0;
		expect(rerunItem(db, alice, item as string)).toBe('queued');
		await p.idle();
		expect(execution()).toMatchObject({ status: 'done', runs: 5, retries: 0, retryAt: null });
	});

	it('a retry that works ends as done', async () => {
		feed(1);
		let clock = new Date('2026-11-15T12:00:00Z');
		let failures = 1;
		const stage = recordingStage('summarize', {
			run: async (_c, units) =>
				units.map(() =>
					failures-- > 0 ? { status: 'failed', error: 'timeout' } : { status: 'done' }
				)
		});
		const p = await open({ stages: [stage], now: () => clock });
		await p.idle();
		clock = new Date(clock.getTime() + 2 * 60_000);
		await p.idle();
		expect(listExecutions(db, alice)[0]).toMatchObject({
			status: 'done',
			runs: 2,
			retries: 1,
			error: null,
			retryAt: null
		});
	});

	it('runs a re-run for an item from before it was turned on', async () => {
		const [old] = feed(1);
		const stage = recordingStage('score');
		const p = await open({ stages: [stage], now: () => new Date(Date.now() + 60_000) });
		await p.idle();
		expect(stage.calls).toEqual([]);
		rerunItem(db, alice, old as string);
		await p.idle();
		expect(stage.calls.map((unit) => unit.itemId)).toEqual([old]);
	});
});

describe('after the review of SI-533', () => {
	it('pages through items that share their updatedAt', async () => {
		feed(5);
		// One statement queues them all: they share created_at and updated_at.
		enqueueArrivals(db, { since: new Date(0) });
		const seen: string[] = [];
		let before: ReturnType<typeof decodeExecutionCursor>;
		for (;;) {
			const page = listExecutions(db, alice, { limit: 2, before });
			seen.push(...page.map((e) => e.itemId));
			if (page.length < 2) break;
			before = decodeExecutionCursor(encodeExecutionCursor(page.at(-1)!));
		}
		expect(seen).toHaveLength(5);
		expect(new Set(seen).size).toBe(5);
	});

	it('drops the pipeline rows of items a user unsubscribes from', () => {
		const [item] = feed(2);
		enqueueArrivals(db, { since: new Date(0) });
		writeSteps(db, [{ userId: alice, itemId: item!, stage: 'x', status: 'done' }], new Date());
		const subscriptionId = subscribe(db, alice, { type: 'rss', url: 'https://example.test/feed' })
			.subscription.id;
		expect(unsubscribe(db, alice, subscriptionId)).toBe(true);
		expect(db.select().from(itemPipeline).all()).toEqual([]);
		expect(db.select().from(itemPipelineSteps).all()).toEqual([]);
	});

	it('keeps two users’ results apart in a user stage', async () => {
		feed(1, [alice, bob]);
		const calls: string[] = [];
		const stage = recordingStage('score', {
			run: (context, units) =>
				eachUnit(units, async (unit) => {
					const score = await context.once(unit, 'score', async () => {
						calls.push(unit.userIds[0]!);
						return unit.userIds[0] === alice ? 'alice-score' : 'bob-score';
					});
					return { status: 'done', note: score };
				})
		});
		await (await open({ stages: [stage] })).idle();
		expect(calls.sort()).toEqual([alice, bob].sort());
		expect(listExecutions(db, alice)[0]?.steps[0]?.note).toBe('alice-score');
		expect(listExecutions(db, bob)[0]?.steps[0]?.note).toBe('bob-score');
	});

	it('fails only the pair whose budget check throws', async () => {
		feed(1, [alice, bob]);
		const stage = recordingStage('summarize', { paid: true });
		await (
			await open({
				stages: [stage],
				allowPaid: (user) => {
					if (user === bob) throw new Error('ledger offline');
					return true;
				}
			})
		).idle();
		expect(listExecutions(db, alice)[0]?.status).toBe('done');
		expect(listExecutions(db, bob)[0]).toMatchObject({
			status: 'failed',
			error: 'summarize: Budget check failed: ledger offline'
		});
	});

	it('never restarts a finished batch, and drops steps of items that left it', () => {
		const [item] = feed(1);
		enqueueArrivals(db, { since: new Date(0) });
		const [batch] = createBatches(db);
		expect(startBatch(db, batch!.id, 7, new Date())).toBe(true);
		// Another task can't take it over.
		expect(startBatch(db, batch!.id, 8, new Date())).toBe(false);
		failBatch(db, batch!.id, 'stopped', new Date());
		expect(startBatch(db, batch!.id, 7, new Date())).toBe(false);

		db.delete(itemPipeline).run();
		writeSteps(db, [{ userId: alice, itemId: item!, stage: 'x', status: 'done' }], new Date());
		expect(db.select().from(itemPipelineSteps).all()).toEqual([]);
	});
});

describe('crash recovery', () => {
	function tempFiles() {
		const dir = mkdtempSync(join(tmpdir(), 'hotaru-pipeline-'));
		dirs.push(dir);
		return { hotaru: join(dir, 'hotaru.db'), durable: join(dir, 'durable.db') };
	}

	it('reopens durable.db after a storage error, and finishes the batch (SessionFailed)', async () => {
		feed(3);
		const files = tempFiles();
		let failNext = false;
		/** durable.db, whose next commit can be made to fail, as a locked file would. */
		const openStorage = async () => {
			const storage = await openNodeSqliteStorage(files.durable);
			return new Proxy(storage, {
				get(target, key) {
					const value = Reflect.get(target, key, target) as unknown;
					if (key === 'commit')
						return (...args: Parameters<Storage['commit']>) => {
							if (!failNext) return target.commit(...args);
							failNext = false;
							return Promise.reject(new Error('database is locked'));
						};
					return typeof value === 'function'
						? (value as (...args: unknown[]) => unknown).bind(target)
						: value;
				}
			});
		};
		const logs: string[] = [];
		const stage = recordingStage('extract');
		await open({ stages: [stage], openStorage, log: (message) => logs.push(message) });

		failNext = true;
		// The first round meets the storage error, and pi-durable fails its session. The next
		// round sees SessionFailed and reopens durable.db; the batch then runs.
		for (let round = 0; round < 3; round++) await pipeline!.tick();
		await pipeline!.idle();

		expect(logs).toContain('storage_failed: database is locked');
		expect(logs).toContain(
			'tick failed: Session failed after a storage error; close and reopen it, caused by: database is locked'
		);
		expect(logs).toContain('reopened durable.db');
		expect(stage.calls).toHaveLength(3);
		expect(
			db
				.select({ status: itemPipeline.status })
				.from(itemPipeline)
				.all()
				.map((r) => r.status)
		).toEqual(['done', 'done', 'done']);
	});

	it('resumes a stopped batch without repeating finished calls', async () => {
		const files = tempFiles();
		const first = openDatabase(files.hotaru);
		runMigrations(first.db);
		db = first.db;
		alice = createUser(db, 'alice', 'admin');
		const ids = feed(3);

		// Paid calls, by item. The first run finishes two, then hangs on the third until the
		// process "stops" (the pipeline closes, which aborts the running phase).
		const paid: string[] = [];
		let hang = true;
		const stage: PipelineStage = {
			name: 'summarize',
			label: 'Summarize',
			scope: 'item',
			paid: true,
			defaultEnabled: true,
			run: (context, units) =>
				eachUnit(
					units,
					async (unit) => {
						const summary = await context.once(unit, 'summary', async () => {
							paid.push(unit.itemId);
							if (hang && unit.itemId === ids[2]) await untilAborted(context.signal);
							return `summary of ${unit.itemId}`;
						});
						return { status: 'done', note: summary };
					},
					1
				)
		};

		const before = await Pipeline.open(db, {
			stages: [stage],
			durablePath: files.durable,
			now: EPOCH,
			log: silent
		});
		await before.tick();
		await until(() => paid.length === 3);
		await before.close();
		expect(paid).toEqual(ids);
		expect(executionCounts(db, alice).running).toBe(3);

		// A new process: the same files, the same stage.
		hang = false;
		pipeline = await Pipeline.open(db, {
			stages: [stage],
			durablePath: files.durable,
			now: EPOCH,
			log: silent
		});
		await pipeline.idle();

		// Items 1 and 2 were paid for once. Only the interrupted call for item 3 ran again.
		expect(paid).toEqual([...ids, ids[2]]);
		expect(executionCounts(db, alice)).toMatchObject({ done: 3, running: 0 });
		expect(
			listExecutions(db, alice)
				.map((e) => e.steps[0]?.note)
				.sort()
		).toEqual(ids.map((id) => `summary of ${id}`));
		first.sqlite.close();
	});

	it('resumes after the process is killed mid-batch, without repeating finished calls', async () => {
		const files = tempFiles();
		const log = join(files.hotaru, '..', 'calls.log');
		const first = openDatabase(files.hotaru);
		runMigrations(first.db);
		db = first.db;
		alice = createUser(db, 'alice', 'admin');
		const ids = feed(3);
		const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);

		const worker = spawn(
			process.execPath,
			[
				join(import.meta.dirname, 'fixtures', 'crash-worker.ts'),
				files.hotaru,
				files.durable,
				log,
				ids[2] as string
			],
			{ stdio: ['ignore', 'ignore', 'inherit'] }
		);
		const exited = new Promise((resolve) => worker.once('exit', resolve));
		try {
			await until(() => calls().length === 3, 15_000);
		} finally {
			worker.kill('SIGKILL');
		}
		await exited;
		expect(calls()).toEqual(ids);

		pipeline = await Pipeline.open(db, {
			stages: [loggingStage(log)],
			durablePath: files.durable,
			now: EPOCH,
			log: silent
		});
		await pipeline.idle();

		// Items 1 and 2 were paid for once. Only the call the kill cut off ran again.
		expect(calls()).toEqual([...ids, ids[2]]);
		expect(executionCounts(db, alice)).toMatchObject({ done: 3, running: 0, failed: 0 });
		first.sqlite.close();
	}, 30_000);
});

function untilAborted(signal: AbortSignal): Promise<never> {
	return new Promise((_, reject) => {
		if (signal.aborted) reject(signal.reason);
		signal.addEventListener('abort', () => reject(signal.reason), { once: true });
	});
}

async function until(condition: () => boolean, timeoutMs = 5_000) {
	const start = Date.now();
	while (!condition()) {
		if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for a condition.');
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}
