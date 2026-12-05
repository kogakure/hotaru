import { expect, test } from './test.ts';

// e2e/test.ts holds every spec's pages back until the app is hydrated. This checks the pages a
// spec opens in a context of its own, which no fixture hands out.
test('goto returns on a hydrated page, also in a context of its own', async ({ browser }) => {
	const context = await browser.newContext();
	const page = await context.newPage();
	await page.goto('/login');
	// Read once, not waited for: goto has waited.
	expect(await page.locator('html').getAttribute('data-hydrated')).toBe('');
	// Until then, clicks were held back.
	expect(await page.evaluate(() => document.adoptedStyleSheets.length)).toBe(1);
	await context.close();
});
