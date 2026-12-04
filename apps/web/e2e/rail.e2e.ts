import { expect, test, type Page } from '@playwright/test';
import { hydrated } from './hydrated.ts';
import { signIn } from './sign-in.ts';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';

// The rail collapses to its icons on tablets and desktops, and the device remembers it.
const password = 'e2e password long enough';
const user = { email: `rail-${run}@example.test`, username: `ra${run}` };

test.beforeAll(async () => {
	await userCli(
		['create', '--email', user.email, '--name', 'Rail', '--username', user.username],
		password + '\n'
	);
});

const rail = (page: Page) => page.locator('nav#rail');

for (const [device, viewport] of [
	['desktop', { width: 1440, height: 900 }],
	['tablet', { width: 1024, height: 1366 }]
] as const) {
	test(`collapses to icons with tooltips on a ${device}, and stays so`, async ({ page }) => {
		await page.setViewportSize(viewport);
		await signIn(page.request, user.email, password);
		await page.goto('/sources');
		await hydrated(page);

		const nav = rail(page);
		const before = (await nav.boundingBox())!.width;
		const stream = nav.getByRole('link', { name: 'Stream' });
		await expect(stream).not.toHaveAttribute('title');

		await nav.getByRole('button', { name: 'Collapse sidebar' }).click();
		const toggle = nav.getByRole('button', { name: 'Expand sidebar' });
		await expect(toggle).toHaveAttribute('aria-expanded', 'false');
		await expect.poll(async () => (await nav.boundingBox())!.width).toBeLessThan(before);
		// Icons alone: the names are in tooltips, and still the links' accessible names.
		await expect(nav.getByText('Stream', { exact: true })).not.toBeInViewport();
		await expect(stream).toHaveAttribute('title', 'Stream');
		await expect(nav.getByRole('link', { name: 'Settings' })).toHaveAttribute('title', 'Settings');

		// The server renders the collapsed rail after a reload: the cookie is on the device.
		await page.reload();
		await hydrated(page);
		await expect(rail(page).getByRole('button', { name: 'Expand sidebar' })).toBeVisible();
		expect((await rail(page).boundingBox())!.width).toBeLessThan(before);

		await rail(page).getByRole('button', { name: 'Expand sidebar' }).click();
		await expect(rail(page).getByRole('link', { name: 'Stream' })).not.toHaveAttribute('title');
		await expect.poll(async () => (await rail(page).boundingBox())!.width).toBe(before);

		// `[` toggles it from the keyboard.
		await page.keyboard.press('[');
		await expect(rail(page).getByRole('button', { name: 'Expand sidebar' })).toBeVisible();
		await page.keyboard.press('[');
		await expect(rail(page).getByRole('button', { name: 'Collapse sidebar' })).toBeVisible();
	});
}

test('orders the rail, links only Settings, and every settings page leads back', async ({
	page
}) => {
	await page.setViewportSize({ width: 1440, height: 900 });
	await signIn(page.request, user.email, password);
	await page.goto('/');
	await hydrated(page);

	const nav = rail(page);
	await expect(nav.getByRole('link')).toHaveText([
		'Stream',
		'Search',
		'Sources',
		'Stats',
		'Stories',
		'Views',
		'Settings'
	]);
	// The settings themselves are on the Settings page, grouped.
	await expect(nav.getByRole('link', { name: 'Gate' })).toHaveCount(0);

	// The number keys follow the rail.
	await page.keyboard.press('3');
	await expect(page).toHaveURL(/\/stats$/);
	await page.keyboard.press('4');
	await expect(page).toHaveURL(/\/stories$/);
	await page.keyboard.press('5');
	await expect(page).toHaveURL(/\/views$/);
	await page.keyboard.press('6');
	await expect(page).toHaveURL(/\/settings$/);

	// Stories and Views are in the rail here, so the Settings page leaves them out.
	await expect(page.getByRole('heading', { name: 'Pages' })).toBeHidden();
	const stream = page.getByRole('list', { name: 'Stream' });
	await stream.getByRole('link', { name: /Gate/ }).click();
	await expect(page).toHaveURL(/\/settings\/gate$/);
	await expect(nav.getByRole('link', { name: 'Settings' })).toHaveAttribute('aria-current', 'page');

	await page
		.getByRole('navigation', { name: 'Breadcrumb' })
		.getByRole('link', { name: 'Settings' })
		.click();
	await expect(page).toHaveURL(/\/settings$/);
	await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible();
});

test('puts Stats in the tab bar on a phone, and Stories and Views under Settings', async ({
	page
}) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await signIn(page.request, user.email, password);
	await page.goto('/settings');

	await expect(page.locator('nav.tabs').getByRole('link')).toHaveText([
		'Stream',
		'Search',
		'Sources',
		'Stats',
		'Settings'
	]);
	const pages = page.getByRole('list', { name: 'Pages' });
	await expect(pages.getByRole('link', { name: /Stories/ })).toBeVisible();
	await expect(pages.getByRole('link', { name: /Views/ })).toBeVisible();
});

// The tab bar floats over the page: scrolled to the end, every page stops well above it.
test('keeps the end of every page clear of the tab bar on a phone', async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await signIn(page.request, user.email, password);
	for (const path of ['/stats', '/settings', '/sources']) {
		await page.goto(path);
		await hydrated(page);
		await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
		const main = (await page.locator('.page > main').boundingBox())!;
		const tabs = (await page.locator('nav.tabs').boundingBox())!;
		// space-7 (48px) of room between the page's last content and the bar, give or take a
		// subpixel; before, it was 31px.
		expect(tabs.y - (main.y + main.height), path).toBeGreaterThan(47);
	}
});
