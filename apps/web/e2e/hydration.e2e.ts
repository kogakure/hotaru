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

test('the marker is off while a client navigation loads, and clicks wait for it', async ({
	page
}) => {
	await page.goto('/login');
	// The next page's data takes a while.
	let answer = () => {};
	const held = new Promise<void>((done) => (answer = done));
	await page.route('**/forgot-password/__data.json*', async (route) => {
		await held;
		await route.continue();
	});
	await page.getByRole('link', { name: 'Forgot your password?' }).click();
	await expect(page.locator('html:not([data-hydrated])')).toBeAttached();
	// A click doesn't get through to the page that is about to go.
	const click = page.getByLabel('Password').click({ timeout: 1000 });
	await expect(click).rejects.toThrow(/intercepts pointer events/);

	answer();
	await expect(page).toHaveURL(/\/forgot-password$/);
	await expect(page.locator('html[data-hydrated]')).toBeAttached();
});
