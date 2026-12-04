import { expect, test } from '@playwright/test';
import { addItems, openDatabase, schema, setPipelineStages, subscribe } from '@hotaru/core';
import { eq } from 'drizzle-orm';
import { execFile } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { E2E_DATABASE_PATH } from '../playwright.config.ts';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';

// The CLI (SI-559) against the real server: each command with --json, the way a script or another
// agent runs it. The agent's model is the fake OpenRouter's, which answers "You said: <message>.".
const hotaru = fileURLToPath(new URL('../../cli/src/main.ts', import.meta.url));
const user = { email: `cli-${run}@example.test`, username: `cli${run}` };
const title = `Glowworm census ${run}`;
// A config of its own, never the one in your home folder.
const configDir = resolve(`test-results/cli-${run}`);
let token: string;
let baseUrl: string;

test.beforeAll(async ({ baseURL }) => {
	baseUrl = baseURL!;
	mkdirSync(configDir, { recursive: true });
	await userCli(
		['create', '--email', user.email, '--name', 'CLI', '--username', user.username, '--admin'],
		'e2e password long enough\n'
	);
	token = (await userCli(['token', '--email', user.email, '--name', 'E2E CLI', '--scope', 'write']))
		.trim()
		.split('\n')
		.at(-1)!;
	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	try {
		const me = db
			.select({ id: schema.users.id })
			.from(schema.users)
			.where(eq(schema.users.email, user.email))
			.get()!;
		setPipelineStages(db, me.id, { gate: false });
		const { source } = subscribe(db, me.id, {
			type: 'rss',
			url: `https://cli.example.test/${run}/feed`,
			title: 'CLI test feed'
		});
		addItems(db, source.id, [
			{
				guid: `${run}-1`,
				url: `https://cli.example.test/${run}/1`,
				title,
				content: '<p>Counting glowworms in the moss.</p>',
				publishedAt: new Date()
			}
		]);
	} finally {
		sqlite.close();
	}
});

/** Runs `hotaru … --json` and returns its exit code and the parsed output. */
async function cli(
	args: string[],
	options: { stdin?: string; viaEnv?: boolean; token?: string } = {}
) {
	const childEnv: NodeJS.ProcessEnv = {
		...process.env,
		HOTARU_CONFIG: `${configDir}/config.json`,
		...(options.viaEnv === false
			? {}
			: { HOTARU_URL: baseUrl, HOTARU_TOKEN: options.token ?? token })
	};
	const child = promisify(execFile)('node', [hotaru, ...args, '--json'], {
		env: childEnv,
		encoding: 'utf8'
	});
	if (options.stdin !== undefined) child.child.stdin!.end(options.stdin);
	try {
		const { stdout } = await child;
		return { code: 0, json: JSON.parse(stdout) };
	} catch (error) {
		const { code, stdout } = error as { code: number; stdout: string };
		return { code, json: JSON.parse(stdout) };
	}
}

test('a script reads the stream, stars, labels and chats with the agent (SI-559)', async () => {
	const status = await cli(['status']);
	expect(status.code).toBe(0);
	expect(status.json).toMatchObject({
		health: { status: 'ok' },
		user: { username: user.username },
		auth: { method: 'token', scope: 'write' },
		unread: 1
	});

	const feed = await cli(['feed', '--unread']);
	const item = (feed.json.items as { itemId: string; title: string }[]).find(
		(i) => i.title === title
	)!;
	expect(item).toBeDefined();

	expect((await cli(['search', 'glowworms'])).json.results).toEqual([
		expect.objectContaining({ itemId: item.itemId, title })
	]);

	expect((await cli(['star', item.itemId])).json).toEqual({
		starred: true,
		itemIds: [item.itemId]
	});
	expect((await cli(['feed', '--starred'])).json).toMatchObject({
		items: [{ itemId: item.itemId }],
		starredCount: 1
	});

	await cli(['label', item.itemId, 'signal', 'facts']);
	expect((await cli(['label', item.itemId])).json).toEqual({
		itemId: item.itemId,
		labels: ['signal', 'facts']
	});

	const send = await cli(['send', 'Hello from the CLI', '--item', item.itemId, '--timeout', '60']);
	expect(send.code).toBe(0);
	// The fake model repeats what it read: the quoted item, then the words.
	expect(send.json).toMatchObject({ failure: null });
	expect(send.json.reply).toMatch(
		new RegExp(`^You said: > Item ${item.itemId}: “${title}” .*\\n\\nHello from the CLI\\.$`, 's')
	);
});

test('doctor passes, and a configured server works like HOTARU_URL (SI-559)', async () => {
	const doctor = await cli(['doctor']);
	expect(doctor.code).toBe(0);
	expect(doctor.json.checks).toEqual([
		expect.objectContaining({ name: 'config', status: 'ok' }),
		expect.objectContaining({ name: 'server', status: 'ok' }),
		expect.objectContaining({ name: 'token', status: 'ok' }),
		expect.objectContaining({ name: 'api', status: 'ok' }),
		expect.objectContaining({ name: 'events', status: 'ok' })
	]);

	const add = await cli(['server', 'add', 'e2e', baseUrl, '--token-stdin'], {
		stdin: token,
		viaEnv: false
	});
	expect(add.json).toMatchObject({ name: 'e2e', token: true, default: true });
	const status = await cli(['status'], { viaEnv: false });
	expect(status.json).toMatchObject({ server: { name: 'e2e' }, user: { username: user.username } });

	// A wrong token, and a server the config doesn't know: errors, as JSON.
	expect(await cli(['feed'], { token: 'hotaru_wrong' })).toEqual({
		code: 1,
		json: { error: expect.objectContaining({ code: 'api', status: 401 }) }
	});
	const refused = await cli(['status', '--server', 'nope'], { viaEnv: false });
	expect(refused).toEqual({
		code: 1,
		json: { error: { code: 'config', message: expect.stringContaining('No server named "nope"') } }
	});
});

/** Runs `hotaru mcp` as an agent would: one JSON-RPC message per line, then stdin closes. */
async function mcp(messages: object[], args: string[] = []) {
	const child = promisify(execFile)('node', [hotaru, 'mcp', ...args], {
		env: {
			...process.env,
			HOTARU_CONFIG: `${configDir}/none.json`,
			HOTARU_URL: baseUrl,
			HOTARU_TOKEN: token
		},
		encoding: 'utf8'
	});
	child.child.stdin!.end(messages.map((m) => JSON.stringify({ jsonrpc: '2.0', ...m })).join('\n'));
	const { stdout } = await child;
	const answers = stdout
		.trim()
		.split('\n')
		.map((line) => JSON.parse(line) as { id: number; result: Record<string, unknown> });
	const text = (id: number) =>
		(answers.find((a) => a.id === id)!.result.content as { text: string }[])[0]!.text;
	return { answers, text };
}

test('a local agent searches, labels and weighs over MCP (SI-561)', async () => {
	const { answers, text } = await mcp([
		{
			id: 1,
			method: 'initialize',
			params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e' } }
		},
		{ method: 'notifications/initialized' },
		{ id: 2, method: 'tools/list' },
		{
			id: 3,
			method: 'tools/call',
			params: { name: 'search_items', arguments: { query: 'glowworm' } }
		}
	]);
	expect(answers.find((a) => a.id === 1)!.result).toMatchObject({
		protocolVersion: '2025-06-18',
		serverInfo: { name: 'hotaru' }
	});
	expect((answers.find((a) => a.id === 2)!.result.tools as unknown[]).length).toBe(12);
	const itemId = /\(item ([^)]+)\)/.exec(text(3))![1]!;
	expect(text(3)).toContain(`- ${title} (item ${itemId}) · CLI test feed`);

	const changes = await mcp([
		{
			id: 1,
			method: 'tools/call',
			params: { name: 'label_item', arguments: { item_id: itemId, labels: ['hype'] } }
		},
		{
			id: 2,
			method: 'tools/call',
			params: {
				name: 'update_keyword',
				arguments: { name: `Glowworms ${run}`, weight: 30, create_if_missing: true }
			}
		},
		{
			id: 3,
			method: 'tools/call',
			params: { name: 'update_source', arguments: { source: 'CLI test feed', weight: 1.5 } }
		},
		// Sent at once, run in order: the read sees the label, and both changes count.
		{
			id: 4,
			method: 'tools/call',
			params: { name: 'get_item', arguments: { item_id: itemId, full_text: true } }
		},
		{
			id: 5,
			method: 'tools/call',
			params: { name: 'update_keyword', arguments: { name: `Glowworms ${run}`, change: 10 } }
		},
		{
			id: 6,
			method: 'tools/call',
			params: { name: 'update_keyword', arguments: { name: `Glowworms ${run}`, change: 10 } }
		}
	]);
	expect(changes.text(1)).toBe(`Labeled item ${itemId}: hype.`);
	expect(changes.text(2)).toBe(`Created the keyword Glowworms ${run} with weight +30.`);
	expect(changes.text(3)).toBe('CLI test feed: weight 1× → 1.5×.');
	expect(changes.text(4)).toContain('The user’s labels: hype');
	expect(changes.text(4)).toContain('Text:\nCounting glowworms in the moss.\n>>>');
	expect(changes.text(5)).toBe(`Glowworms ${run}: weight +30 → +40.`);
	expect(changes.text(6)).toBe(`Glowworms ${run}: weight +40 → +50.`);
	// The server has them: the CLI reads them back.
	expect((await cli(['label', itemId])).json).toEqual({ itemId, labels: ['hype'] });

	// --read-only: only the tools that look.
	const looking = await mcp([{ id: 1, method: 'tools/list' }], ['--read-only']);
	expect((looking.answers[0]!.result.tools as { name: string }[]).map((t) => t.name)).toEqual([
		'get_stream',
		'search_items',
		'get_item',
		'get_story',
		'list_keywords',
		'list_sources'
	]);
});
