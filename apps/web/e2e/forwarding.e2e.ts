import { expect, test, type Page } from './test.ts';
import {
	addItems,
	openDatabase,
	schema,
	subscribe,
	type NewItem,
	setPipelineStages
} from '@hotaru/core';
import { createClient } from '@hotaru/sdk';
import { and, eq } from 'drizzle-orm';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { E2E_DATABASE_PATH, E2E_FORWARD_PORT } from '../playwright.config.ts';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';
import { ownAddress } from './sign-in.ts';

const password = 'e2e password long enough';
const user = { email: `forward-${run}@example.test`, username: `fw${run}` };
const READWISE_TOKEN = 'e2e-readwise-token';
const MYMIND_KEY = { keyId: 'e2e-kid', secret: Buffer.alloc(32, 3).toString('base64') };

const item = (n: number): NewItem => ({
	guid: `${run}-${n}`,
	url: `https://forward.example.test/${run}/${n}`,
	title: `Forward test item ${n}`,
	excerpt: `The excerpt of item ${n}.`,
	publishedAt: new Date(Date.now() - n * 60_000)
});

// The fake Readwise and MyMind APIs ---------------------------------------------------------------

const saved: { service: string; body: Record<string, unknown> }[] = [];
/** Status codes for the next save calls; then they succeed. */
const failures: number[] = [];
let server: Server;
let sourceId: string;
/** Item n's id is itemIds[n - 1]. */
let itemIds: string[] = [];

const reply = (res: ServerResponse, status: number, body: unknown) =>
	res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));

/** The key id of a MyMind JWT; the unit tests check the signature itself. */
const mymindKid = (req: IncomingMessage) => {
	const token = /^Bearer ([^.]+)\./.exec(req.headers.authorization ?? '')?.[1];
	return token ? JSON.parse(Buffer.from(token, 'base64url').toString()).kid : null;
};

async function handle(req: IncomingMessage, res: ServerResponse) {
	const path = new URL(req.url!, 'http://x').pathname;
	let raw = '';
	for await (const chunk of req) raw += chunk;
	const service = path.startsWith('/readwise') ? 'readwise' : 'mymind';
	const ok =
		service === 'readwise'
			? req.headers.authorization === `Token ${READWISE_TOKEN}`
			: mymindKid(req) === MYMIND_KEY.keyId;
	if (!ok) return reply(res, 401, { detail: 'Invalid token.' });
	if (path === '/readwise/v2/auth/') return res.writeHead(204).end();
	if (path === '/mymind/spaces')
		return reply(res, 200, [{ id: 'sp-1', name: 'Reading', color: '#fff', created: 'x' }]);
	if (path === '/readwise/v3/save/' || path === '/mymind/objects') {
		const failure = failures.shift();
		if (failure) return reply(res, failure, { detail: 'Oops.' });
		saved.push({ service, body: JSON.parse(raw) });
		return reply(res, 201, { id: `${service}-${saved.length}` });
	}
	reply(res, 404, { detail: 'Not found.' });
}

test.beforeAll(async ({ baseURL }) => {
	server = createServer((req, res) => void handle(req, res));
	await new Promise<void>((resolve) => server.listen(E2E_FORWARD_PORT, '127.0.0.1', resolve));

	await userCli(
		['create', '--email', user.email, '--name', 'Forward', '--username', user.username],
		password + '\n'
	);
	const token = (await userCli(['token', '--email', user.email, '--name', 'E2E read']))
		.trim()
		.split('\n')
		.at(-1)!;
	const client = createClient({ baseUrl: baseURL!, token });
	const { user: me } = await client.me();
	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	try {
		setPipelineStages(db, me.id, { gate: false });
		const { source } = subscribe(db, me.id, {
			type: 'rss',
			url: `https://forward.example.test/${run}/feed`,
			title: 'Forward test feed'
		});
		sourceId = source.id;
		addItems(db, source.id, [item(1), item(2)]);
	} finally {
		sqlite.close();
	}
	const { items } = await client.stream();
	itemIds = [1, 2].map((n) => items.find((i) => i.title === `Forward test item ${n}`)!.itemId);
});

test.afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

async function logIn(page: Page) {
	const res = await page.request.post('/api/auth/sign-in/username', {
		data: { username: user.username, password },
		headers: ownAddress()
	});
	expect(res.ok()).toBe(true);
}

/** The save rows of an item of this run, by service. */
function saveOf(n: number, kind: 'readwise' | 'mymind') {
	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	try {
		return db
			.select({
				status: schema.itemSaves.status,
				trigger: schema.itemSaves.trigger,
				format: schema.itemSaves.format,
				target: schema.itemSaves.target
			})
			.from(schema.itemSaves)
			.innerJoin(schema.items, eq(schema.items.id, schema.itemSaves.itemId))
			.where(
				and(
					eq(schema.items.guid, `${run}-${n}`),
					eq(schema.items.sourceId, sourceId),
					eq(schema.itemSaves.kind, kind)
				)
			)
			.get();
	} finally {
		sqlite.close();
	}
}

test('sends items on to Readwise Reader and MyMind: connect, route, send by hand, retry, rules', async ({
	page
}) => {
	await logIn(page);

	// Readwise Reader: a wrong token is refused, the right one kept.
	await page.goto('/settings/readwise');
	await expect(page.getByRole('heading', { level: 1, name: 'Readwise Reader' })).toBeVisible();
	await page.getByLabel('Access token').fill('wrong-token');
	await page.getByRole('button', { name: 'Connect' }).click();
	await expect(page.getByRole('alert')).toContainText('doesn’t accept this token');
	await page.getByLabel('Access token').fill(READWISE_TOKEN);
	await page.getByRole('button', { name: 'Connect' }).click();
	await expect(page.getByRole('heading', { name: 'Connected' })).toBeVisible();

	// The routing starts as the n8n chain's: Raindrop saves, long reads and videos.
	const onStar = page.getByRole('switch', { name: /You star an item/ });
	await expect(page.getByRole('switch', { name: /You save an item to Raindrop/ })).toBeChecked();
	await expect(onStar).not.toBeChecked();
	await expect(page.getByRole('switch', { name: /Long reads/ })).toBeChecked();
	await expect(page.getByRole('switch', { name: /Quick reads/ })).not.toBeChecked();
	// Routing rules are editable: stars too, quick reads too, into Later.
	await onStar.check();
	await page.getByRole('switch', { name: /Quick reads/ }).check();
	await page.getByLabel('Put new documents in').selectOption('later');
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(page.getByRole('status')).toContainText('Saved');
	await page.reload();
	await expect(onStar).toBeChecked();
	await expect(page.getByLabel('Put new documents in')).toHaveValue('later');

	// MyMind: an access key's ID and secret, and its spaces to choose from.
	await page.goto('/settings/mymind');
	await page.getByLabel('Key ID').fill(MYMIND_KEY.keyId);
	await page.getByLabel('Secret').fill(MYMIND_KEY.secret);
	await page.getByRole('button', { name: 'Connect' }).click();
	await expect(page.getByRole('heading', { name: 'Connected' })).toBeVisible();
	await expect(page.getByText(MYMIND_KEY.keyId)).toBeVisible();
	await page.getByLabel('Put items in the space').selectOption({ label: 'Reading' });
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(page.getByRole('status')).toContainText('Saved');

	// A star queues item 1 for Readwise (the scheduler, off in e2e, would send it). MyMind's
	// routing still waits for Raindrop saves. The format is null until the pipeline has extracted
	// the item's text, a quick read after: either may come first.
	await page.request.patch(`/api/v1/items/${itemIds[0]}`, { data: { starred: true } });
	const { format, ...save } = saveOf(1, 'readwise')!;
	expect(save).toEqual({ status: 'saving', trigger: 'star', target: null });
	expect([null, 'quick']).toContain(format);
	expect(saveOf(1, 'mymind')).toBeUndefined();

	// By hand from the reader: one button per service, showing where the item went.
	await page.goto(`/items/${itemIds[1]}`);
	const toMymind = page.getByRole('button', { name: 'Send to MyMind' });
	await toMymind.click();
	await expect(page.getByRole('button', { name: /Sent to MyMind/ })).toBeVisible();
	expect(saved.at(-1)).toEqual({
		service: 'mymind',
		body: {
			url: item(2).url,
			title: 'Forward test item 2',
			spaces: [{ id: 'sp-1' }]
		}
	});

	// A failure shows on the button, and a click tries again.
	failures.push(500);
	await page.getByRole('button', { name: 'Send to Readwise' }).click();
	await expect(page.getByRole('button', { name: /Sending to Readwise failed/ })).toBeVisible();
	await page.reload();
	await page.getByRole('button', { name: /Sending to Readwise failed/ }).click();
	await expect(page.getByRole('button', { name: /Sent to Readwise/ })).toBeVisible();
	expect(saved.at(-1)).toMatchObject({
		service: 'readwise',
		body: { url: item(2).url, location: 'later', category: 'article', saved_using: 'Hotaru' }
	});

	// On a phone the full toolbar doesn't fit: it scrolls on its own, the page stays as wide as
	// the screen.
	await page.setViewportSize({ width: 390, height: 844 });
	await expect(page.getByRole('button', { name: /Sent to MyMind/ })).toBeAttached();
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
	await page.setViewportSize({ width: 1280, height: 720 });

	// The settings list the latest sends with their status.
	await page.goto('/settings/readwise');
	const latest = page.locator('.recent');
	await expect(latest.getByText('Forward test item 2')).toBeVisible();
	// Item 1 waits for its text until the pipeline has extracted it, then it's queued: either may
	// come first.
	await expect(latest.getByText(/^(Waiting for the text|Queued)/)).toBeVisible();

	// A rule sends new items to MyMind, whatever the routing says.
	await page.goto('/settings/rules');
	await page.getByLabel('Words', { exact: true }).fill('lantern');
	await page.getByRole('switch', { name: /Send to MyMind/ }).check();
	await page.getByLabel('Space').selectOption({ label: 'Reading' });
	const sent = page.waitForRequest(
		(r) => r.url().endsWith('/api/v1/rules') && r.method() === 'POST'
	);
	await page.getByRole('button', { name: 'Add rule' }).click();
	expect((await sent).postDataJSON().actions).toEqual([{ type: 'mymind', spaceId: 'sp-1' }]);
	await expect(
		page.getByRole('listitem', { name: 'Send to MyMind: “lantern” anywhere' })
	).toBeVisible();

	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	try {
		addItems(db, sourceId, [{ ...item(3), title: `A lantern at dusk ${run}` }]);
	} finally {
		sqlite.close();
	}
	expect(saveOf(3, 'mymind')).toEqual({
		status: 'saving',
		trigger: 'rule',
		format: null,
		target: 'sp-1'
	});
});
