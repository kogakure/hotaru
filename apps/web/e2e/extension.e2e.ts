import { chromium, expect, test, type BrowserContext } from '@playwright/test';
import { execFile } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';

// The browser extension (SI-570) in Chromium against the real server: settings, the connection
// test, and the popup asking the server for a page's feeds. Firefox loads the same code; only the
// manifest differs (apps/extension/src/manifest.spec.ts).
const extensionRoot = fileURLToPath(new URL('../../extension', import.meta.url));
const user = { email: `ext-${run}@example.test`, name: `Extension ${run}` };
const outDir = resolve(`test-results/extension-${run}`);
const extensionPath = join(outDir, 'chrome-mv3');

/** The extension API, as far as these tests use it. */
declare const chrome: {
	storage: Record<
		'local' | 'sync',
		{ get(keys: null): Promise<unknown>; set(items: object): Promise<void> }
	>;
};

let token: string;
let context: BrowserContext;
let extensionId: string;

/** WXT's build in a Node of its own, with its log quiet. */
const BUILD = `
import { build } from 'wxt';
const [root, outDir] = process.argv.slice(1);
const noop = () => {};
const logger = { debug: noop, log: noop, info: noop, success: noop, warn: console.warn, error: console.error, fatal: console.error };
await build({ root, outDir, browser: 'chrome', logger });
`;

test.beforeAll(async ({ baseURL }) => {
	await userCli(
		['create', '--email', user.email, '--name', user.name],
		'e2e password long enough\n'
	);
	token = (
		await userCli(['token', '--email', user.email, '--name', 'E2E extension', '--scope', 'write'])
	)
		.trim()
		.split('\n')
		.at(-1)!;

	await promisify(execFile)(
		process.execPath,
		['--input-type=module', '-e', BUILD, extensionRoot, outDir],
		{ cwd: extensionRoot }
	);
	// The browser's permission prompt can't be clicked from a test, so this copy of the extension
	// has the test server's host already. The shipped manifest asks for it on save.
	const manifestPath = join(extensionPath, 'manifest.json');
	const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
	manifest.host_permissions = [`${new URL(baseURL!).origin.replace(/:\d+$/, '')}/*`];
	await writeFile(manifestPath, JSON.stringify(manifest));

	context = await chromium.launchPersistentContext('', {
		channel: 'chromium',
		args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`]
	});
	const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
	extensionId = new URL(worker.url()).host;
});

test.afterAll(async () => {
	await context?.close();
	await rm(outDir, { recursive: true, force: true });
});

test('saves the settings, tests the connection and shows the server’s answer (SI-570)', async ({
	baseURL
}) => {
	const options = await context.newPage();
	await options.goto(`chrome-extension://${extensionId}/options.html`);
	// The trailing slash is dropped when saved.
	await options.getByLabel('Address').fill(`${baseURL}/`);
	await options.getByLabel('API token').fill('hotaru_wrong');
	await options.getByRole('button', { name: 'Test connection' }).click();
	await expect(options.getByRole('alert')).toContainText('doesn’t know this token');

	await options.getByLabel('API token').fill(token);
	await options.getByRole('button', { name: 'Save' }).click();
	await expect(options.getByRole('status')).toHaveText(
		`Saved. Connected as ${user.name} (${user.email}).`
	);
	// The token is kept in storage.local, and only there.
	const stored = await options.evaluate(async () => ({
		local: await chrome.storage.local.get(null),
		sync: await chrome.storage.sync.get(null)
	}));
	expect(stored).toEqual({
		local: { settings: { url: baseURL, token, badge: false } },
		sync: {}
	});

	// The server finds nothing it may fetch at a private address, and says why.
	const popup = await context.newPage();
	await popup.goto(
		`chrome-extension://${extensionId}/popup.html?url=${encodeURIComponent('http://127.0.0.1:9/')}`
	);
	await expect(popup.getByRole('alert')).toHaveText(
		'That address points to a private network, which Hotaru doesn’t fetch.'
	);
	await options.close();
	await popup.close();
});

test('lists the feeds, marks followed ones and follows with a name and tags (SI-570)', async ({
	baseURL
}) => {
	// Discover and subscribe fetch the feed, and the server fetches no private address, so these
	// two answers come from the test. The settings, tags and messaging are real.
	const feeds = [
		{
			url: `https://ext.example.test/${run}/feed`,
			type: 'rss',
			format: 'rss',
			title: 'Glowworm notes',
			itemCount: 24,
			newestItemAt: new Date().toISOString(),
			subscriptionId: null
		},
		{
			url: `https://ext.example.test/${run}/comments`,
			type: 'rss',
			format: 'atom',
			title: 'Comments',
			itemCount: 0,
			subscriptionId: 'sub-followed'
		}
	];
	const subscribed: unknown[] = [];
	await context.route(`${baseURL}/api/v1/sources/discover`, (route) =>
		route.fulfill({ json: { feeds } })
	);
	await context.route(`${baseURL}/api/v1/subscriptions`, (route) => {
		const body = route.request().postDataJSON();
		subscribed.push(body);
		return route.fulfill({
			status: 201,
			json: {
				created: true,
				subscription: {
					id: 'sub-new',
					sourceId: 'src-new',
					type: 'rss',
					url: body.url,
					siteUrl: null,
					title: body.title,
					customTitle: body.title,
					sourceTitle: 'Glowworm notes',
					paused: false,
					weight: 1,
					alwaysShow: false,
					fullArticle: false,
					notify: false,
					status: 'ok',
					tags: body.tags,
					lastItemAt: null,
					lastFetchedAt: null,
					nextFetchAt: null,
					fetchIntervalSeconds: null,
					consecutiveFailures: 0,
					lastError: null
				}
			}
		});
	});

	const popup = await context.newPage();
	// Set up as the first test does through the form.
	await popup.goto(`chrome-extension://${extensionId}/popup.html`);
	await popup.evaluate((settings) => chrome.storage.local.set({ settings }), {
		url: baseURL!,
		token,
		badge: false
	});
	await popup.goto(
		`chrome-extension://${extensionId}/popup.html?url=${encodeURIComponent(`https://ext.example.test/${run}/`)}`
	);
	await expect(popup.getByText('2 feeds at')).toBeVisible();

	const followed = popup.getByRole('article', { name: 'Comments' });
	await expect(followed.getByText('Following')).toBeVisible();
	await expect(followed.getByText('No posts yet')).toBeVisible();
	await expect(followed.getByRole('link', { name: 'Open in Hotaru' })).toHaveAttribute(
		'href',
		`${baseURL}/sources?edit=sub-followed`
	);

	const feed = popup.getByRole('article', { name: 'Glowworm notes' });
	await expect(feed.getByText('RSS · 24 items')).toBeVisible();
	await feed.getByRole('button', { name: 'Follow Glowworm notes …' }).click();
	await feed.getByLabel('Name').fill('Glowworms');
	await feed.getByLabel('Tags').fill('Nature');
	await feed.getByLabel('Tags').press('Enter');
	await feed.getByRole('button', { name: 'Follow', exact: true }).click();

	await expect(feed.getByText('Following')).toBeVisible();
	await expect(feed.getByRole('link', { name: 'Open in Hotaru' })).toHaveAttribute(
		'href',
		`${baseURL}/sources?edit=sub-new`
	);
	expect(subscribed).toEqual([{ url: feeds[0]!.url, title: 'Glowworms', tags: ['Nature'] }]);
	await popup.close();
});
