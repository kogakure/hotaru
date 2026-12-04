// Push notifications and the app badge (SI-583). A fake push service on a local port takes the
// app's pushes and decrypts them with the browser key the test made, as a browser would.
import { expect, test, type Page } from '@playwright/test';
import { addItems, openDatabase, subscribe } from '@hotaru/core';
import { createClient, type HotaruClient } from '@hotaru/sdk';
import { execFileSync } from 'node:child_process';
import { createDecipheriv, createECDH, createHmac, randomBytes, type ECDH } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { fileURLToPath } from 'node:url';
import { E2E_DATABASE_PATH, E2E_PUSH_PORT } from '../playwright.config.ts';
import { hydrated } from './hydrated.ts';
import { signIn } from './sign-in.ts';
import { run } from './run.ts';

const cli = fileURLToPath(new URL('../../../packages/core/scripts/user.ts', import.meta.url));
const env = { ...process.env, DATABASE_PATH: E2E_DATABASE_PATH };
const password = 'e2e password long enough';
const user = { email: `notify-${run}@example.test`, username: `ntf${run}` };
const PUSH = `http://127.0.0.1:${E2E_PUSH_PORT}`;

// Notifications need the full Chromium: the headless shell has none (permission always
// "denied", nothing shown).
test.use({ channel: 'chromium' });

/** A browser's push keys: the server encrypts each push for them (RFC 8291). */
class BrowserKeys {
	readonly ecdh: ECDH = createECDH('prime256v1');
	readonly auth = randomBytes(16);
	constructor() {
		this.ecdh.generateKeys();
	}
	get json() {
		return {
			p256dh: this.ecdh.getPublicKey().toString('base64url'),
			auth: this.auth.toString('base64url')
		};
	}

	/** Decrypts an aes128gcm push body, as the browser does. */
	decrypt(body: Buffer): unknown {
		const hmac = (key: Buffer, data: Buffer) => createHmac('sha256', key).update(data).digest();
		const salt = body.subarray(0, 16);
		const idLength = body[20]!;
		const serverKey = body.subarray(21, 21 + idLength);
		const ciphertext = body.subarray(21 + idLength);
		const secret = this.ecdh.computeSecret(serverKey);
		const info = Buffer.concat([
			Buffer.from('WebPush: info\0'),
			this.ecdh.getPublicKey(),
			serverKey,
			Buffer.from([1])
		]);
		const ikm = hmac(hmac(this.auth, secret), info);
		const prk = hmac(salt, ikm);
		const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16);
		const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12);
		const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
		decipher.setAuthTag(ciphertext.subarray(-16));
		const plain = Buffer.concat([decipher.update(ciphertext.subarray(0, -16)), decipher.final()]);
		// The padding delimiter 0x02 ends the record.
		return JSON.parse(plain.subarray(0, plain.lastIndexOf(2)).toString('utf8'));
	}
}

interface Received {
	path: string;
	headers: Record<string, string | string[] | undefined>;
	body: Buffer;
}

let server: Server;
const received: Received[] = [];
let api: HotaruClient;
let userId: string;

test.beforeAll(async ({ baseURL }) => {
	// The fake push service: 201 for a live subscription, 410 for one that's gone.
	server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on('data', (chunk: Buffer) => chunks.push(chunk));
		req.on('end', () => {
			received.push({ path: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks) });
			res.writeHead(req.url?.startsWith('/gone/') ? 410 : 201).end();
		});
	});
	await new Promise<void>((resolve) => server.listen(E2E_PUSH_PORT, '127.0.0.1', resolve));

	execFileSync(
		'node',
		[cli, 'create', '--email', user.email, '--name', 'Notify', '--username', user.username],
		{ input: password + '\n', env }
	);
	const token = execFileSync(
		'node',
		[cli, 'token', '--email', user.email, '--name', 'E2E write', '--write'],
		{ env, encoding: 'utf8' }
	)
		.trim()
		.split('\n')
		.at(-1)!;
	api = createClient({ baseUrl: baseURL!, token });
	userId = (await api.me()).user.id;
});

test.afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

/** Waits for a push to the given path and returns it. */
async function pushTo(path: string, timeout = 60_000): Promise<Received> {
	await expect.poll(() => received.some((r) => r.path === path), { timeout }).toBe(true);
	return received.find((r) => r.path === path)!;
}

/**
 * A source the user has followed for an hour, with new items: a source's first fetch never
 * notifies. Written straight into the database, as the scheduler would.
 */
function followWithItems(name: string, titles: string[]) {
	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	try {
		const { subscription, source } = subscribe(db, userId, {
			type: 'rss',
			url: `https://${name}.example.test/${run}/feed`,
			title: `${name} ${run}`
		});
		sqlite
			.prepare('update subscriptions set created_at = ? where id = ?')
			.run(Date.now() - 60 * 60 * 1000, subscription.id);
		addItems(
			db,
			source.id,
			titles.map((title, i) => ({
				guid: `${run}-${name}-${i}`,
				url: `https://${name}.example.test/${run}/${i}`,
				title,
				publishedAt: new Date()
			}))
		);
		return subscription.id;
	} finally {
		sqlite.close();
	}
}

/**
 * The browser's push subscription, made up: headless Chromium has no push service. It keeps the
 * key it was made with across reloads, like a real one.
 */
async function fakePushManager(page: Page, endpoint: string, keys: BrowserKeys) {
	await page.addInitScript(
		({ endpoint, keys }) => {
			const STORE = 'e2e.fakePushKey';
			const make = (key: number[]) => ({
				endpoint,
				expirationTime: null,
				options: { userVisibleOnly: true, applicationServerKey: new Uint8Array(key).buffer },
				toJSON: () => ({ endpoint, expirationTime: null, keys }),
				unsubscribe: async () => {
					sessionStorage.removeItem(STORE);
					return true;
				}
			});
			PushManager.prototype.subscribe = async function (options?: PushSubscriptionOptionsInit) {
				const key = [...new Uint8Array(options!.applicationServerKey as ArrayBuffer)];
				sessionStorage.setItem(STORE, JSON.stringify(key));
				return make(key) as unknown as PushSubscription;
			};
			PushManager.prototype.getSubscription = async function () {
				const stored = sessionStorage.getItem(STORE);
				return stored ? (make(JSON.parse(stored)) as unknown as PushSubscription) : null;
			};
		},
		{ endpoint, keys: keys.json }
	);
}

test('the service worker and the deployed version are never served stale', async ({ request }) => {
	// A CDN that kept an old service worker left pushes delivered and dropped (SI-583).
	for (const path of ['/service-worker.js', '/_app/version.json']) {
		const res = await request.get(path);
		expect(res.ok(), path).toBe(true);
		expect(res.headers()['cache-control'], path).toBe('no-cache, no-store, must-revalidate');
		expect(res.headers()['cdn-cache-control'], path).toBe('no-store');
	}
	expect((await request.get('/service-worker.js')).headers()['content-type']).toMatch(/javascript/);
	const worker = await (await request.get('/service-worker.js')).text();
	expect(worker).toContain('showNotification');
});

test('settings: everything off at first, the badge and what notifies are saved', async ({
	page
}) => {
	await signIn(page.request, user.email, password);
	expect(await api.notificationSettings()).toMatchObject({
		badge: false,
		onlyChosenSources: false,
		minSignal: null
	});

	await page.goto('/settings');
	await page.getByRole('link', { name: /Notifications/ }).click();
	await expect(page.getByRole('heading', { level: 1, name: 'Notifications' })).toBeVisible();
	await hydrated(page);

	const badge = page.getByRole('switch', { name: /Unread count on the app icon/ });
	const chosen = page.getByRole('switch', { name: /Only for chosen sources/ });
	await expect(badge).not.toBeChecked();
	await expect(chosen).not.toBeChecked();

	await badge.check();
	await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();
	await chosen.check();
	await page.getByLabel(/Minimum Signal/).selectOption({ label: 'Signal 50 or more' });
	await expect.poll(async () => (await api.notificationSettings()).minSignal).toBe(0.5);

	await page.reload();
	await hydrated(page);
	await expect(badge).toBeChecked();
	await expect(chosen).toBeChecked();
	await expect(page.getByLabel(/Minimum Signal/)).toHaveValue('0.5');
	expect(await api.notificationSettings()).toMatchObject({
		badge: true,
		onlyChosenSources: true,
		minSignal: 0.5
	});

	await page.getByLabel(/Minimum Signal/).selectOption({ label: 'Any Signal' });
	await expect.poll(async () => (await api.notificationSettings()).minSignal).toBeNull();
	await chosen.uncheck();
	await badge.uncheck();
	await expect.poll(async () => (await api.notificationSettings()).badge).toBe(false);
});

test('a source’s “Notify me”, in the list and in its settings', async ({ page }) => {
	const subscriptionId = followWithItems('bells', []);
	await signIn(page.request, user.email, password);
	await page.goto('/sources');
	await hydrated(page);

	const bell = page.getByRole('button', { name: `Notify me about bells ${run}` });
	await expect(bell).toHaveAttribute('aria-pressed', 'false');
	await bell.click();
	await expect(bell).toHaveAttribute('aria-pressed', 'true');
	expect(
		(await api.subscriptions()).subscriptions.find((s) => s.id === subscriptionId)?.notify
	).toBe(true);

	await page.getByRole('button', { name: `Edit bells ${run}` }).click();
	const editor = page.getByRole('form', { name: `Edit bells ${run}` });
	const toggle = editor.getByRole('switch', { name: /Notify me/ });
	await expect(toggle).toBeChecked();
	await toggle.uncheck();
	await editor.getByRole('button', { name: 'Save' }).click();
	await expect(bell).toHaveAttribute('aria-pressed', 'false');
	expect(
		(await api.subscriptions()).subscriptions.find((s) => s.id === subscriptionId)?.notify
	).toBe(false);
});

test('new items from chosen sources arrive as one grouped, encrypted push', async () => {
	test.setTimeout(150_000);
	const keys = new BrowserKeys();
	const path = `/items/${run}`;
	const device = await api.registerPushDevice({
		endpoint: `${PUSH}${path}`,
		keys: keys.json,
		label: 'E2E phone'
	});
	await api.updateNotificationSettings({ onlyChosenSources: true, badge: true });
	const chosen = followWithItems('chosen', ['First firefly', 'Second firefly']);
	await api.updateSubscription(chosen, { notify: true });
	followWithItems('quiet', ['Not from a chosen source']);

	// The pipeline takes them, then the push waits a few seconds for more.
	const push = await pushTo(path, 120_000);
	const payload = keys.decrypt(push.body) as {
		count: number;
		items: { title: string }[];
		sourceTitle: string | null;
		url: string;
		badge?: number;
	};
	expect(payload).toMatchObject({
		kind: 'items',
		count: 2,
		sourceTitle: `chosen ${run}`,
		url: '/'
	});
	expect(payload.items.map((i) => i.title).sort()).toEqual(['First firefly', 'Second firefly']);
	expect(payload.badge).toBeGreaterThanOrEqual(2);
	expect(push.headers.topic).toBe('hotaru-items');
	expect((await api.pushDevices()).find((d) => d.id === device.id)?.lastUsedAt).not.toBeNull();
	await api.updateNotificationSettings({ onlyChosenSources: false, badge: false });
	await api.removePushDevice(device.id);
});

test('a device whose subscription is gone is removed', async () => {
	const device = await api.registerPushDevice({
		endpoint: `${PUSH}/gone/${run}`,
		keys: new BrowserKeys().json,
		label: 'Old laptop'
	});
	expect(await api.testPush(device.id)).toMatchObject({
		sent: 0,
		removed: 1,
		failed: 0,
		results: [{ deviceId: device.id, label: 'Old laptop', status: 'gone', httpStatus: 410 }]
	});
	expect((await api.pushDevices()).some((d) => d.id === device.id)).toBe(false);
});

test.describe('in the browser', () => {
	test('push on this device: register, list, test, remove', async ({ page, context, baseURL }) => {
		const keys = new BrowserKeys();
		const endpoint = `${PUSH}/browser/${run}`;
		await context.grantPermissions(['notifications'], { origin: baseURL });
		await fakePushManager(page, endpoint, keys);
		await signIn(page.request, user.email, password);
		await page.goto('/settings/notifications');
		await hydrated(page);

		const push = page.getByRole('switch', { name: /Push notifications on this device/ });
		await expect(push).not.toBeChecked();
		await push.check();
		await expect(page.getByRole('status').filter({ hasText: 'Push is on' })).toBeVisible();
		const devices = page.getByRole('list', { name: 'Devices' });
		await expect(devices.getByRole('listitem')).toHaveCount(1);
		await expect(devices).toContainText('This device');
		expect((await api.pushDevices()).map((d) => d.label)).toEqual([
			expect.stringContaining('Chrome')
		]);

		// Still on after a reload: the browser's subscription and the device match.
		await page.reload();
		await hydrated(page);
		await expect(push).toBeChecked();

		await page.getByRole('button', { name: 'Send a test notification' }).click();
		await expect(page.getByRole('status').filter({ hasText: 'Sent to one device' })).toBeVisible();
		const test = await pushTo(`/browser/${run}`);
		expect(test.headers['content-encoding']).toBe('aes128gcm');
		expect(String(test.headers.authorization)).toMatch(
			/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]+$/
		);
		expect(keys.decrypt(test.body)).toMatchObject({ kind: 'test', url: '/settings/notifications' });

		await push.uncheck();
		await expect(page.getByRole('status').filter({ hasText: 'Push is off' })).toBeVisible();
		await expect(devices).toHaveCount(0);
		expect(await api.pushDevices()).toEqual([]);
	});

	test('the service worker shows a pushed notification', async ({ page, context, baseURL }) => {
		await context.grantPermissions(['notifications'], { origin: baseURL });
		await signIn(page.request, user.email, password);
		const cdp = await context.newCDPSession(page);
		const registration = new Promise<string>((resolve) => {
			cdp.on('ServiceWorker.workerVersionUpdated', ({ versions }) => {
				const active = versions.find(
					(v: { status: string; scriptURL: string }) =>
						v.status === 'activated' && v.scriptURL.startsWith(baseURL!)
				);
				if (active) resolve(active.registrationId);
			});
		});
		await cdp.send('ServiceWorker.enable');
		await page.goto('/');
		await hydrated(page);
		const registrationId = await registration;

		const deliver = (payload: unknown) =>
			cdp.send('ServiceWorker.deliverPushMessage', {
				origin: new URL(baseURL!).origin,
				registrationId,
				data: JSON.stringify(payload)
			});
		const shown = () =>
			page.evaluate(async () =>
				(await (await navigator.serviceWorker.ready).getNotifications({ tag: 'hotaru-items' })).map(
					(n) => ({ title: n.title, body: n.body, url: (n.data as { url: string }).url })
				)
			);

		// The first push can come before the new worker takes the page (the page then reloads
		// once, SI-580): send it again until it shows. A second one would fold, so only while none is shown.
		const firstPush = {
			kind: 'items',
			count: 1,
			items: [{ id: 'one', title: 'A pushed firefly' }],
			sources: ['s1'],
			sourceTitle: 'Night Sky',
			url: '/items/one'
		};
		await expect
			.poll(async () => {
				if (!(await shown().catch(() => [])).length) await deliver(firstPush);
				return shown().catch(() => []);
			})
			.toEqual([{ title: 'A pushed firefly', body: 'Night Sky', url: '/items/one' }]);

		// A second push folds into the one on screen.
		await deliver({
			kind: 'items',
			count: 2,
			items: [
				{ id: 'two', title: 'Moths' },
				{ id: 'three', title: 'Glow worms' }
			],
			sources: ['s2'],
			sourceTitle: 'Insects',
			url: '/'
		});
		await expect
			.poll(shown)
			.toEqual([
				{ title: '3 new items from 2 sources', body: 'Moths\nGlow worms\nand 1 more', url: '/' }
			]);

		// A test push tells the open pages it was shown, and a garbled one still shows something.
		const told = page.evaluate(
			() =>
				new Promise<unknown>((resolve) =>
					navigator.serviceWorker.addEventListener('message', (event) => resolve(event.data), {
						once: true
					})
				)
		);
		await deliver({ kind: 'test', count: 0, items: [], sources: [], sourceTitle: null, url: '/' });
		expect(await told).toEqual({ type: 'hotaru:push-shown', kind: 'test' });
		await cdp.send('ServiceWorker.deliverPushMessage', {
			origin: new URL(baseURL!).origin,
			registrationId,
			data: 'not json'
		});
		await expect
			.poll(async () => (await shown()).map((n) => n.title))
			.toEqual(['New items in Hotaru']);
	});
});
