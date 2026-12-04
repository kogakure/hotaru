// The item pipeline's process side (SI-533): opens pi-durable on durable.db, queues new items,
// puts them into batches and creates a durable task per batch. One process runs it, the web
// server (ADR-0001). docs/pipeline.md
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { createModels, type Models } from '@earendil-works/pi-ai/models';
import {
	createRegistry,
	defineExtension,
	type Extension,
	Harness,
	MemoryStorage,
	SessionFailed,
	type Conversation,
	type Report,
	type Storage
} from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { withinBudget } from '../ai/ledger.ts';
import { OpenRouter, type AiClient } from '../ai/openrouter.ts';
import type { Db } from '../db/client.ts';
import { streamEvents } from '../events.ts';
import type { PipelineStage } from './stage.ts';
import { errorMessage } from './stage.ts';
import { PIPELINE_STAGES } from './stages.ts';
import {
	batchesWithoutTask,
	batchNeedsTask,
	batchOfTask,
	createBatches,
	enqueueArrivals,
	retryFailedItems,
	ensurePipelineEnabledSince,
	failBatch,
	finishBatch,
	liveBatchTasks,
	PIPELINE_BATCH_SIZE,
	PIPELINE_MAX_LIVE_BATCHES,
	setBatchTask
} from './store.ts';
import { BatchTasks, createPipelineTask, PIPELINE_TASK, type BatchInput } from './task.ts';

export interface PipelineOptions {
	/**
	 * Where pi-durable keeps its state: a file, or ':memory:' for tests. Default
	 * DURABLE_DATABASE_PATH, or durable.db next to hotaru.db (ADR-0002).
	 */
	durablePath?: string;
	/** The stages, in order. Default PIPELINE_STAGES. */
	stages?: readonly PipelineStage[];
	/**
	 * Whether a paid stage may run for a user. Default: while they are within their monthly AI
	 * budget (SI-534).
	 */
	allowPaid?: (userId: string, stage: PipelineStage) => boolean | Promise<boolean>;
	/** Model and jev calls for the stages. Default: OpenRouter with OPENROUTER_API_KEY. */
	ai?: AiClient;
	/** How often to look for new items and finished batches. Default 30 seconds. */
	tickMs?: number;
	batchSize?: number;
	maxLiveBatches?: number;
	now?: () => Date;
	log?: (message: string) => void;
	/** Opens pi-durable's storage, again after a failure. For tests; default from `durablePath`. */
	openStorage?: () => Promise<Storage>;
	/**
	 * The models pi-durable's own model turns call: the agent chat's (SI-547, agent/models.ts).
	 * The pipeline's stages don't use them. Called at each use, so a user's own key set later
	 * (SI-564) counts at once. Default: none.
	 */
	models?: () => Models;
	/** More pi-durable extensions for the harness: the agent chat's tools (SI-549). */
	extensions?: readonly Extension[];
}

const context = BACKGROUND_CONTEXT;

type LoopSettings = Required<
	Pick<PipelineOptions, 'tickMs' | 'batchSize' | 'maxLiveBatches' | 'now' | 'log'>
>;

/** durable.db next to the app database, unless DURABLE_DATABASE_PATH says otherwise. */
export function durablePathFor(databasePath: string): string {
	if (process.env.DURABLE_DATABASE_PATH) return process.env.DURABLE_DATABASE_PATH;
	return databasePath === ':memory:' ? ':memory:' : join(dirname(databasePath), 'durable.db');
}

/** What opens pi-durable: storage, then the harness on it. Kept to reopen after a failure. */
type OpenSession = () => Promise<{ harness: Harness; root: Conversation }>;

export class Pipeline {
	#harness: Harness;
	readonly stages: readonly PipelineStage[];
	readonly #db: Db;
	/** The stages' model calls, also for work a reader asks for, such as a claim check (SI-551). */
	readonly ai: AiClient;
	#root: Conversation;
	readonly #openSession: OpenSession;
	readonly #task: ReturnType<typeof createPipelineTask>;
	readonly #options: LoopSettings;
	#timer: NodeJS.Timeout | undefined;
	#soon: NodeJS.Timeout | undefined;
	#ticking: Promise<void> | undefined;
	#again = false;
	#closed = false;
	readonly #onItems = () => this.#tickSoon();
	// A finished batch frees a slot: items still queued go now, not up to a tick later (SI-591).
	readonly #onReady = () => void this.tick();

	private constructor(
		db: Db,
		session: { harness: Harness; root: Conversation },
		openSession: OpenSession,
		task: ReturnType<typeof createPipelineTask>,
		stages: readonly PipelineStage[],
		ai: AiClient,
		options: LoopSettings
	) {
		this.ai = ai;
		this.#db = db;
		this.#harness = session.harness;
		this.#root = session.root;
		this.#openSession = openSession;
		this.#task = task;
		this.stages = stages;
		this.#options = options;
	}

	/** pi-durable, on durable.db. A new one after the pipeline reopened it (reopen()). */
	get harness(): Harness {
		return this.#harness;
	}

	/**
	 * Opens durable.db and resumes the batches a previous process left. Call `start()` to begin
	 * queueing new items. Only one process may open a durable file (conventions.md).
	 */
	static async open(db: Db, options: PipelineOptions = {}): Promise<Pipeline> {
		const stages = options.stages ?? PIPELINE_STAGES;
		const now = options.now ?? (() => new Date());
		const log = options.log ?? ((message: string) => console.info(`[pipeline] ${message}`));
		const ai = options.ai ?? new OpenRouter({ db, now, log });
		const task = createPipelineTask({
			db,
			stages,
			allowPaid: options.allowPaid ?? ((userId) => withinBudget(db, userId, now())),
			ai,
			now
		});
		const registry = createRegistry();
		registry.install(defineExtension({ name: 'hotaru.pipeline', tasks: [task] }));
		for (const extension of options.extensions ?? []) registry.install(extension);

		const durablePath = options.durablePath ?? ':memory:';
		// In memory (tests), a reopen starts empty: only a file keeps what was committed.
		const openStorage =
			options.openStorage ??
			(async (): Promise<Storage> => {
				if (durablePath === ':memory:') return new MemoryStorage();
				mkdirSync(dirname(durablePath), { recursive: true });
				return openNodeSqliteStorage(durablePath);
			});

		// Reports can come during open, before the pipeline exists.
		const opened: { pipeline?: Pipeline } = {};
		const openSession: OpenSession = async () => {
			const harness = await Harness.open(
				await openStorage(),
				{
					// The pipeline's tasks call models through their stages, not through pi-durable's
					// generation. The agent chat (SI-547) brings its providers.
					models: options.models ?? createModels(),
					registry,
					identity: { attribution: { name: 'Hotaru', url: 'https://github.com/kogakure/hotaru' } },
					onReport: (report) =>
						opened.pipeline ? opened.pipeline.#report(report) : log(describeReport(report))
				},
				context
			);
			return { harness, root: await harness.root(context) };
		};
		const session = await openSession();
		const pipeline = new Pipeline(db, session, openSession, task, stages, ai, {
			tickMs: options.tickMs ?? 30_000,
			batchSize: options.batchSize ?? PIPELINE_BATCH_SIZE,
			maxLiveBatches: options.maxLiveBatches ?? PIPELINE_MAX_LIVE_BATCHES,
			now,
			log
		});
		opened.pipeline = pipeline;
		// Resume the batches a previous process left (they need the task registered first).
		session.harness.resume();
		return pipeline;
	}

	/**
	 * Starts the loop: a tick now, then every `tickMs`, soon after new items arrive, and when a
	 * batch finishes.
	 */
	start() {
		if (this.#timer || this.#closed) return;
		this.#timer = setInterval(() => void this.tick(), this.#options.tickMs);
		this.#timer.unref();
		streamEvents.on('items', this.#onItems);
		streamEvents.on('ready', this.#onReady);
		void this.tick();
	}

	/**
	 * One round: settle batches whose task ended, queue new items, form batches and create
	 * their tasks. Never rejects. Rounds don't overlap: a tick while one runs runs once after it.
	 */
	tick(): Promise<void> {
		if (this.#ticking) {
			this.#again = true;
			return this.#ticking;
		}
		this.#ticking = this.#round()
			.catch(async (error: unknown) => {
				this.#options.log(`tick failed: ${describeError(error)}`);
				if (error instanceof SessionFailed && !this.#closed) await this.reopen();
			})
			.finally(() => {
				this.#ticking = undefined;
				if (this.#again && !this.#closed) {
					this.#again = false;
					void this.tick();
				}
			});
		return this.#ticking;
	}

	/**
	 * Resolves once every queued item has been through the pipeline: ticks, waits for the batch
	 * tasks, and repeats until no batch is left. For tests and scripts. Batch tasks are
	 * background tasks, which `harness.waitForIdle()` doesn't wait for.
	 */
	async idle(): Promise<void> {
		for (;;) {
			await this.tick();
			const live = liveBatchTasks(this.#db);
			if (!live.length || this.#closed) return;
			await Promise.all(
				live.map((batch) => this.harness.waitForTask(batch.taskId as never, context))
			);
		}
	}

	/**
	 * Closes pi-durable and opens it again. After a storage error, pi-durable's session fails and
	 * refuses everything until it is reopened; reopening resumes from what was committed, so the
	 * batches that were running carry on, and their finished paid calls aren't made again. The
	 * loop calls it when a round fails that way. Returns whether it worked; when it didn't, the
	 * next round tries again.
	 */
	async reopen(): Promise<boolean> {
		try {
			await this.#harness.close(context);
		} catch (error) {
			// A failed session may not close cleanly. Its storage is let go either way.
			this.#options.log(`closing the failed durable.db: ${describeError(error)}`);
		}
		if (this.#closed) return false;
		try {
			const session = await this.#openSession();
			this.#harness = session.harness;
			this.#root = session.root;
			session.harness.resume();
			this.#options.log('reopened durable.db');
			this.#tickSoon();
			return true;
		} catch (error) {
			this.#options.log(`reopening durable.db failed: ${describeError(error)}`);
			return false;
		}
	}

	/** Stops the loop and closes durable.db. Running stages are interrupted and resume next time. */
	async close() {
		this.#closed = true;
		clearInterval(this.#timer);
		clearTimeout(this.#soon);
		this.#timer = undefined;
		streamEvents.off('items', this.#onItems);
		streamEvents.off('ready', this.#onReady);
		await this.#ticking;
		await this.#harness.close(context);
	}

	async #round() {
		if (this.#closed) return;
		const now = this.#options.now();
		await this.#settleEndedBatches();
		// Failed items whose pause is over run again by themselves (docs/pipeline.md).
		const retried = retryFailedItems(this.#db, now);
		if (retried) this.#options.log(`retrying ${retried} failed items`);
		if (this.stages.length) {
			const since = ensurePipelineEnabledSince(this.#db, now);
			const queued = enqueueArrivals(this.#db, { since });
			if (queued) this.#options.log(`queued ${queued} items`);
		}
		createBatches(this.#db, {
			size: this.#options.batchSize,
			maxLive: this.#options.maxLiveBatches
		});
		for (const batchId of batchesWithoutTask(this.#db)) {
			if (this.#closed) return;
			// A resumed task may have started (or finished) the batch since the list was read.
			if (!batchNeedsTask(this.#db, batchId)) continue;
			setBatchTask(this.#db, batchId, await this.#createTask(batchId));
		}
	}

	/** The batch's task, created once: a second call returns the first task (BatchTasks). */
	async #createTask(batchId: string): Promise<number> {
		const input: BatchInput = { batchId };
		const taskId = await this.#root.commit(async (tx) => {
			const entry = await tx.doc(BatchTasks, batchId, null);
			if (entry.taskId === null)
				entry.taskId = (await tx.createTask(this.#task, input, {
					ownership: { kind: 'conversation' },
					background: true
				})) as unknown as number;
			return entry.taskId;
		}, context);
		return taskId;
	}

	/**
	 * Batches whose task ended without finishing them: it faulted (a bug, or too many crashes in
	 * a row), or it is gone because durable.db was reset. Their items end failed and can be re-run.
	 */
	async #settleEndedBatches() {
		for (const batch of liveBatchTasks(this.#db)) {
			const task = await this.harness.getTask(batch.taskId as never, context);
			const ours =
				task?.kind === PIPELINE_TASK &&
				(task.input as unknown as BatchInput | undefined)?.batchId === batch.id;
			if (!ours) {
				failBatch(
					this.#db,
					batch.id,
					'The batch task is gone (durable.db was reset).',
					this.#options.now()
				);
				continue;
			}
			const state = task.state;
			if (state.status !== 'terminal') continue;
			const outcome = state.outcome;
			if (outcome.status === 'completed') finishBatch(this.#db, batch.id, this.#options.now());
			else
				failBatch(
					this.#db,
					batch.id,
					outcome.status === 'faulted' || outcome.status === 'failed'
						? outcome.error.message
						: `The batch ended ${outcome.status}.`,
					this.#options.now()
				);
		}
	}

	#report(report: Report) {
		this.#options.log(describeReport(report));
		// A batch task that can't run (its definition is missing or too old for the stored task,
		// after a deploy that changed it without `migrate`) would hold its batch, and with it a
		// slot of maxLiveBatches, forever. Fail the batch so its items can be re-run.
		if (
			(report.kind === 'task_outdated' || report.kind === 'migration_failed') &&
			'task' in report &&
			report.task?.kind === PIPELINE_TASK
		) {
			const batchId = batchOfTask(this.#db, report.task.id as unknown as number);
			if (batchId)
				failBatch(
					this.#db,
					batchId,
					`The batch task can't run: ${errorMessage(report.error)}`,
					this.#options.now()
				);
		}
		// A faulted batch: settle it now rather than at the next tick. A storage error fails the
		// session: the next round meets SessionFailed and reopens it.
		if (
			report.kind === 'task_faulted' ||
			report.kind === 'task_interrupted' ||
			report.kind === 'storage_failed'
		)
			this.#tickSoon();
	}

	#tickSoon() {
		if (this.#closed || this.#soon) return;
		this.#soon = setTimeout(() => {
			this.#soon = undefined;
			void this.tick();
		}, 1_000);
		this.#soon.unref();
	}
}

function describeReport(report: Report): string {
	const task =
		'task' in report && report.task ? ` (task ${report.task.id}, ${report.task.kind})` : '';
	return `${report.kind}${task}: ${describeError(report.error)}`;
}

/**
 * An error with its causes: "Session failed after a storage error; close and reopen it, caused by:
 * database is locked". pi-durable's SessionFailed only says what went wrong in its cause.
 */
export function describeError(error: unknown): string {
	const parts: string[] = [];
	let current: unknown = error;
	for (let depth = 0; current !== undefined && current !== null && depth < 5; depth++) {
		parts.push(errorMessage(current));
		current = current instanceof Error ? current.cause : undefined;
	}
	return parts.join(', caused by: ');
}
