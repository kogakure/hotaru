import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { hydrated } from './hydrated.ts';
import { run } from './run.ts';
import { signIn } from './sign-in.ts';
import { userCli } from './user-cli.ts';

// A deploy while the app is open (SI-581): the page offers the new version, and Reload brings it
// onto it, with the half-written chat message still there. The tests stand in for the deploy by
// answering SvelteKit's version check with another version. Playwright can't change the worker
// script the browser fetches for an update, so the new worker is the same file under another URL.
const password = 'e2e password long enough';
const email = `update-${run}@example.test`;

test.beforeAll(async () => {
	await userCli(
		['create', '--email', email, '--name', 'Update', '--username', `up${run}`, '--admin'],
		password + '\n'
	);
});

/** The prompt: a polite live region, so it's announced when it appears. */
const prompt = (page: Page) =>
	page.locator('[aria-live="polite"]').filter({ hasText: 'new version' });

const t0 = Date.now();
const log = (...a: unknown[]) => console.log('DBG', Date.now() - t0, ...a);
async function open(page: Page, cookies: Parameters<BrowserContext['addCookies']>[0] = []) {
	const ctx = page.context();
	const tag = (r: { url(): string }) => r.url().includes('version.json');
	ctx.on(
		'request',
		(r) => tag(r) && log('ctx req', !!r.serviceWorker(), r.frame?.() ? 'frame' : 'noframe')
	);
	ctx.on(
		'response',
		(r) =>
			tag(r) && log('ctx res', r.status(), r.fromServiceWorker(), !!r.request().serviceWorker())
	);
	ctx.on('requestfailed', (r) => tag(r) && log('ctx failed', r.failure()?.errorText));
	page.on('request', (r) => tag(r) && log('page req'));
	page.on('response', (r) => tag(r) && log('page res', r.status()));
	page.on('framenavigated', (f) => f === page.mainFrame() && log('nav', f.url()));
	page.on('load', () => log('load'));
	page.on('console', (m) => m.text().startsWith('EV') && log(m.text()));
	await page.addInitScript(() => {
		for (const t of ['focus', 'blur'])
			addEventListener(t, (e) => console.log('EV', t, e.isTrusted));
		document.addEventListener('visibilitychange', () =>
			console.log('EV vis', document.visibilityState)
		);
		navigator.serviceWorker?.addEventListener('controllerchange', () =>
			console.log('EV controllerchange')
		);
	});
	await signIn(page.request, email, password);
	// After signing in: Better Auth checks the origin of a sign-in that carries cookies.
	await page.context().addCookies(cookies);
	await page.goto('/');
	await hydrated(page);
}

/** What SvelteKit does when the tab comes back into view: ask for the deployed version. */
async function comeBack(page: Page) {
	log('comeBack');
	const asked = page.waitForResponse((res) => res.url().endsWith('/_app/version.json'), {
		timeout: 15_000
	});
	await page.evaluate(() => window.dispatchEvent(new Event('focus')));
	try {
		return await asked;
	} catch (e) {
		log(
			'HANG',
			await page.evaluate(async () => {
				const reg = await navigator.serviceWorker.getRegistration();
				return JSON.stringify({
					controller: navigator.serviceWorker.controller?.state,
					active: reg?.active?.state,
					installing: reg?.installing?.state,
					waiting: reg?.waiting?.state,
					vis: document.visibilityState,
					focus: document.hasFocus()
				});
			})
		);
		const again = page
			.waitForResponse((res) => res.url().endsWith('/_app/version.json'), {
				timeout: 15_000
			})
			.then(
				() => 'got',
				() => 'none'
			);
		await page.evaluate(() => window.dispatchEvent(new Event('focus')));
		log('HANG second focus', await again);
		const direct = await page.evaluate(() =>
			fetch('/_app/version.json').then(
				(r) => r.status,
				(e) => String(e)
			)
		);
		log('HANG direct fetch', direct);
		throw e;
	}
}

/** The deploy, as far as this page can tell: the server has another version. */
const deploy = (page: Page) =>
	page.route('**/_app/version.json', (route) => route.fulfill({ json: { version: 'next' } }));

test('no prompt while the deployed version is the one running (SI-581)', async ({ page }) => {
	await open(page);
	const asked = await comeBack(page);
	expect(asked.ok()).toBe(true);
	await page.waitForTimeout(300);
	await expect(prompt(page)).toHaveCount(0);
});

test('a deploy shows the prompt, and Reload reloads once with the draft kept, worker unchanged (SI-581)', async ({
	page,
	baseURL
}) => {
	// The agent panel open, as the reader left it.
	await open(page, [{ name: 'hotaru-agent', value: 'open', url: baseURL! }]);
	await expect
		.poll(() => page.evaluate(() => navigator.serviceWorker.controller?.scriptURL ?? null))
		.toContain('/service-worker.js');

	const message = page.getByLabel('Message to the agent');
	await message.fill('A question I was halfway through');

	await deploy(page);
	await comeBack(page);
	await expect(prompt(page)).toContainText('A new version of Hotaru is available.');
	// It doesn't take the focus from what's being typed.
	await expect(message).toBeFocused();

	// Notes that Reload asked the browser for the new service worker; the note outlives the reload.
	await page.evaluate(() => {
		const update = ServiceWorkerRegistration.prototype.update;
		ServiceWorkerRegistration.prototype.update = function () {
			sessionStorage.setItem('e2e:worker-update', 'asked');
			return update.call(this);
		};
	});
	// After the reload the page runs the version the server has.
	await page.unroute('**/_app/version.json');
	let loads = 0;
	page.on('load', () => loads++);
	await prompt(page).getByRole('button', { name: 'Reload' }).click();

	await expect.poll(() => loads).toBe(1);
	await hydrated(page);
	expect(await page.evaluate(() => sessionStorage.getItem('e2e:worker-update'))).toBe('asked');
	await expect(page.getByLabel('Message to the agent')).toHaveValue(
		'A question I was halfway through'
	);
	await comeBack(page);
	await expect(prompt(page)).toHaveCount(0);
	// One reload, not one from app.html and another from the prompt.
	await page.waitForTimeout(1000);
	expect(loads).toBe(1);
});

// app.html reloads a page that loaded under a worker when a new one takes over; a page opened
// on the first visit has the prompt reload it.
for (const start of ['loaded under a worker', 'opened on the first visit']) {
	test(`Reload hands a page ${start} to the new service worker, with one reload and the draft kept (SI-581)`, async ({
		page,
		baseURL
	}) => {
		// Once deployed, the page registers the new worker, as SvelteKit does on every load.
		await page.addInitScript(() => {
			if (!sessionStorage.getItem('e2e:deployed')) return;
			const register = ServiceWorkerContainer.prototype.register;
			ServiceWorkerContainer.prototype.register = function (url, options) {
				return register.call(this, `${url}?next`, options);
			};
		});
		await open(page, [{ name: 'hotaru-agent', value: 'open', url: baseURL! }]);
		await expect
			.poll(() => page.evaluate(() => navigator.serviceWorker.controller?.scriptURL ?? null))
			.toMatch(/\/service-worker\.js$/);
		if (start === 'loaded under a worker') {
			await page.reload();
			await hydrated(page);
		}
		await expect(page.locator('html[data-reloads-on-takeover]')).toHaveCount(
			start === 'loaded under a worker' ? 1 : 0
		);
		const message = page.getByLabel('Message to the agent');
		await message.fill('Still here after the new worker');

		await deploy(page);
		// The browser's update check finds the new worker.
		await page.evaluate(() => {
			sessionStorage.setItem('e2e:deployed', 'yes');
			ServiceWorkerRegistration.prototype.update = async function () {
				// As SvelteKit registers it.
				await navigator.serviceWorker.register('/service-worker.js?next', { type: 'module' });
			};
		});
		await comeBack(page);
		await page.unroute('**/_app/version.json');
		let loads = 0;
		page.on('load', () => loads++);
		await prompt(page).getByRole('button', { name: 'Reload' }).click();

		await expect.poll(() => loads).toBe(1);
		await hydrated(page);
		await expect
			.poll(() => page.evaluate(() => navigator.serviceWorker.controller?.scriptURL ?? null))
			.toMatch(/\/service-worker\.js\?next$/);
		await expect(page.getByLabel('Message to the agent')).toHaveValue(
			'Still here after the new worker'
		);
		await expect(prompt(page)).toHaveCount(0);
		// app.html did the one reload; the prompt didn't add another.
		await page.waitForTimeout(6000);
		expect(loads).toBe(1);
	});
}

test('Later hides the prompt, also with Escape (SI-581)', async ({ page }) => {
	await open(page);
	await deploy(page);
	await comeBack(page);
	const later = prompt(page).getByRole('button', { name: 'Later' });
	await later.click();
	await expect(prompt(page)).toHaveCount(0);

	// The same with the keyboard, on the next deploy check after a reload.
	await page.reload();
	await hydrated(page);
	await comeBack(page);
	await expect(later).toBeVisible();
	await later.focus();
	await page.keyboard.press('Escape');
	await expect(prompt(page)).toHaveCount(0);
});
