import { expect, test, type Page } from '@playwright/test';
import { hydrated } from './hydrated.ts';
import { run } from './run.ts';
import { signIn } from './sign-in.ts';
import { userCli } from './user-cli.ts';

// The agent panel always closes (SI-580), whatever the reader's AI access (SI-578), also when it
// was left open before a deploy: the device's cookie says open, and the app starts with it open.
const password = 'e2e password long enough';
const readers = [
	{ role: 'an admin', email: `panel-admin-${run}@example.test`, username: `pa${run}`, admin: true },
	{
		role: 'a user without a key',
		email: `panel-user-${run}@example.test`,
		username: `pu${run}`,
		admin: false
	}
];

test.beforeAll(async () => {
	for (const reader of readers)
		await userCli(
			[
				'create',
				'--email',
				reader.email,
				'--name',
				'Panel',
				'--username',
				reader.username,
				...(reader.admin ? ['--admin'] : [])
			],
			password + '\n'
		);
});

const agentCookie = async (page: Page) =>
	(await page.context().cookies()).find((c) => c.name === 'hotaru-agent')?.value;

for (const reader of readers) {
	test(`the panel left open before a deploy closes for ${reader.role} (SI-580)`, async ({
		page,
		baseURL
	}) => {
		await signIn(page.request, reader.email, password);
		// What the version before SI-578 left on the device: the panel open. After signing in:
		// Better Auth checks the origin of a sign-in that carries cookies.
		await page.context().addCookies([{ name: 'hotaru-agent', value: 'open', url: baseURL! }]);
		await page.goto('/');
		await hydrated(page);

		const panel = page.getByRole('region', { name: 'Agent' });
		const toggle = page.getByRole('button', { name: 'Agent', exact: true });
		await expect(panel).toBeVisible();
		await expect(toggle).toHaveAttribute('aria-pressed', 'true');
		// The panel started: its chat loaded, and it shows the reader's access.
		await expect(panel.getByText('it changes keywords')).toBeVisible();
		if (reader.admin) await expect(panel.getByLabel('Message to the agent')).toBeVisible();
		else await expect(panel.getByRole('note')).toContainText('The agent is off.');

		await panel.getByRole('button', { name: 'Close the agent' }).click();
		await expect(panel).toHaveCount(0);
		await expect(toggle).toHaveAttribute('aria-pressed', 'false');
		expect(await agentCookie(page)).toBeUndefined();

		// It stays closed after a reload, and opens and closes again.
		await page.reload();
		await hydrated(page);
		await expect(panel).toHaveCount(0);
		await toggle.click();
		await expect(panel).toBeVisible();
		await panel.getByRole('button', { name: 'Close the agent' }).click();
		await expect(panel).toHaveCount(0);
	});
}

test('the service worker takes the page over on the first visit, without a reload (SI-580)', async ({
	page
}) => {
	let loads = 0;
	page.on('load', () => loads++);
	// The login page: the worker is the same on every page, and no sign-in is used up.
	await page.goto('/login');
	// A new worker doesn't wait for old tabs to close: it controls this page right away.
	await expect
		.poll(() => page.evaluate(() => navigator.serviceWorker.controller?.scriptURL ?? null))
		.toContain('/service-worker.js');
	// app.html reloads a page only when a worker replaces another one, not on the first visit.
	await page.waitForTimeout(1000);
	expect(loads).toBe(1);
});
