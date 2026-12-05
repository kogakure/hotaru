import { test as base, type Page, type Request, type Response } from '@playwright/test';

// Everything else as Playwright has it; `test` below takes the place of its `test`.
export * from '@playwright/test';

/**
 * Every spec imports `test` from here. It keeps a test from acting on a page that isn't ready:
 * the root layout sets `data-hydrated` on <html> once the page is hydrated and takes it off while
 * a client navigation loads. On a busy CI runner a click got in before then: on a server-rendered
 * button it did nothing, and during a navigation its result was overwritten by the page that
 * arrived.
 *
 * - `goto`, `reload`, `goBack` and `goForward` of every page (also those of `browser.newContext()`)
 *   return once the marker is set.
 * - Before they leave the page, they wait for the writes the page still has on the way (a PATCH
 *   after a click): a reload that overtook one showed the state from before it.
 * - Clicks, hovers and taps wait for the marker on their own, also after a load the test started
 *   with a click (a form, a Reload button): until the marker is set nothing takes pointer events,
 *   and Playwright retries an action whose target doesn't.
 *
 * - `page.keyboard.press` and `.type` wait for the marker too: the app's shortcuts are listeners
 *   that hydration adds.
 *
 * shortcut: `fill` and a locator's `press` after a load that a click started aren't held back;
 * such a test waits with `hydrated(page)` itself.
 */
const MARKER = 'html[data-hydrated]';

export async function hydrated(page: Page) {
	// Longer than an assertion's 5 s: the first load of a run compiles nothing, but a busy runner
	// has taken that long to hydrate.
	await page.locator(MARKER).waitFor({ state: 'attached', timeout: 20_000 });
}

function holdPointerUntilHydrated(app: string) {
	// The app's pages only: the extension's pages have no marker.
	if (!location.href.startsWith(app)) return;
	const sheet = new CSSStyleSheet();
	sheet.replaceSync('html:not([data-hydrated]) body { pointer-events: none !important }');
	document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
}

/**
 * The answer to the PATCH that changes one of these fields of an item. Not any PATCH of an item:
 * opening or selecting one sends a PATCH of its own, to mark it read, and a wait that took that
 * one for its answer went on before the change was saved.
 */
export const itemSaved = (page: Page, ...fields: string[]) =>
	page.waitForResponse((r) => {
		if (r.request().method() !== 'PATCH' || !r.url().includes('/items/')) return false;
		const body = (r.request().postDataJSON() as object | null) ?? {};
		return fields.some((field) => field in body);
	});

const guarded = new WeakSet<object>();
const writes = new WeakMap<Page, Set<Request>>();

/**
 * Waits until the page's own writes (not GET) have their answers. For a spec that reads the API
 * or the database after an action on the page: the page shows a change before the server has it.
 */
export async function written(page: Page) {
	let pending = writes.get(page);
	if (!pending) {
		const noted = (pending = new Set<Request>());
		writes.set(page, noted);
		page.on('request', (r) => r.method() !== 'GET' && noted.add(r));
		page.on('requestfinished', (r) => noted.delete(r));
		page.on('requestfailed', (r) => noted.delete(r));
	}
	const deadline = Date.now() + 10_000;
	while (pending.size) {
		if (Date.now() > deadline)
			throw new Error(
				`e2e/test.ts: no answer yet to ${[...pending].map((r) => `${r.method()} ${r.url()}`).join(', ')}`
			);
		await new Promise((done) => setTimeout(done, 20));
	}
}
let patched = false;

/** Patches the Page class, not one page: specs open pages of their own contexts too. */
function gate(page: Page, baseURL: string) {
	if (patched) return;
	patched = true;
	const proto = Object.getPrototypeOf(page) as Page;
	const app = (page: Page) => page.url().startsWith(baseURL);
	for (const name of ['goto', 'reload', 'goBack', 'goForward'] as const) {
		const original = proto[name] as (...args: unknown[]) => Promise<Response | null>;
		Object.assign(proto, {
			async [name](this: Page, ...args: unknown[]) {
				const context = this.context();
				if (!guarded.has(context)) {
					guarded.add(context);
					await context.addInitScript(holdPointerUntilHydrated, baseURL);
				}
				await written(this);
				const response = await original.apply(this, args);
				// The app's pages only: not its JSON or files, and not the extension's pages.
				const type = await response?.headerValue('content-type');
				if (app(this) && (!response || type?.includes('text/html'))) await hydrated(this);
				return response;
			}
		});
	}
	// shortcut: reads Playwright's private `_page`; if an upgrade renames it, every key press fails
	// with the error below and this needs its new name.
	const keyboard = Object.getPrototypeOf(page.keyboard) as Page['keyboard'];
	for (const name of ['press', 'type'] as const) {
		const original = keyboard[name] as (...args: unknown[]) => Promise<void>;
		Object.assign(keyboard, {
			async [name](this: { _page?: Page }, ...args: unknown[]) {
				if (!this._page) throw new Error('e2e/test.ts: the keyboard has no _page to wait for');
				if (app(this._page)) await hydrated(this._page);
				return original.apply(this, args);
			}
		});
	}
}

export const test = base.extend<object, { hydrationGate: void }>({
	hydrationGate: [
		async ({ browser }, use, workerInfo) => {
			const page = await browser.newPage();
			gate(page, workerInfo.project.use.baseURL!);
			await page.close();
			await use();
		},
		{ scope: 'worker', auto: true }
	]
});
