import { expect, test, type Page } from '@playwright/test';
import { hydrated } from './hydrated.ts';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';

// The agent's tools (SI-549). The fake OpenRouter calls update_keyword for "Increase the weight of
// <X>" and delete_keyword for "Delete the keyword <X>", then answers "Done: <the tool's result>".
const password = 'e2e password long enough';

async function createUser(name: string) {
	const user = { email: `${name}-${run}@example.test`, username: `${name}${run}` };
	await userCli(
		['create', '--email', user.email, '--name', name, '--username', user.username, '--admin'],
		password + '\n'
	);
	return user;
}

async function logIn(page: Page, username: string) {
	await page.goto('/login');
	await page.getByLabel('Email or username').fill(username);
	await page.getByLabel('Password').fill(password);
	await page.getByRole('button', { name: 'Log in' }).click();
	await expect(page.getByRole('heading', { level: 1, name: 'Stream' })).toBeVisible();
	await hydrated(page);
}

async function openAgent(page: Page) {
	await page.getByRole('button', { name: 'Agent', exact: true }).click();
	return page.getByRole('region', { name: 'Agent' });
}

async function say(page: Page, text: string) {
	const panel = page.getByRole('region', { name: 'Agent' });
	await panel.getByLabel('Message to the agent').fill(text);
	await panel.getByLabel('Message to the agent').press('Enter');
}

const keywords = async (page: Page) =>
	(
		(await (await page.request.get('/api/v1/keywords')).json()) as {
			keywords: { name: string; weight: number }[];
		}
	).keywords.map((k) => [k.name, k.weight]);

test('“Increase the weight of Gemini” creates the keyword, and the change can be undone (SI-549)', async ({
	page
}) => {
	const user = await createUser('gemini');
	await logIn(page, user.username);
	const panel = await openAgent(page);
	await say(page, 'Increase the weight of Gemini');

	const messages = panel.getByRole('list', { name: 'Messages' });
	await expect(messages).toContainText('Done: Created the keyword Gemini with weight +25');
	// The tool call shows folded, with its result inside.
	const tool = messages.getByText('Update keyword');
	await expect(tool).toBeVisible();
	await tool.click();
	await expect(messages.getByText(/^Created the keyword Gemini with weight \+25/)).toBeVisible();
	expect(await keywords(page)).toEqual([['Gemini', 25]]);

	// Again: the existing keyword goes up.
	await say(page, 'Increase the weight of Gemini');
	await expect(messages).toContainText('Done: Gemini: weight +25 → +50.');
	expect(await keywords(page)).toEqual([['Gemini', 50]]);

	// Settings → Tools lists both changes; undo the newest.
	await page.goto('/settings/tools');
	await hydrated(page);
	const changes = page.getByRole('region', { name: 'Changes by the agent' });
	await expect(changes.getByText('Gemini: weight +25 → +50')).toBeVisible();
	await expect(changes.getByText('New keyword Gemini, weight +25')).toBeVisible();
	await changes.getByRole('listitem').first().getByRole('button', { name: 'Undo' }).click();
	await expect(changes.getByRole('listitem').first()).toContainText('Undone');
	expect(await keywords(page)).toEqual([['Gemini', 25]]);
});

test('deleting waits for Confirm in the panel (SI-549)', async ({ page }) => {
	const user = await createUser('confirm');
	await logIn(page, user.username);
	const created = await page.request.post('/api/v1/keywords', {
		data: { name: 'Crypto', weight: -40 }
	});
	expect(created.status()).toBe(201);

	const panel = await openAgent(page);
	await say(page, 'Delete the keyword Crypto');
	const pending = panel.getByRole('list', { name: 'Changes to confirm' });
	await expect(pending).toContainText('Delete the keyword Crypto (weight -40, 0 items)?');
	// Nothing happened yet.
	await expect(panel.getByRole('list', { name: 'Messages' })).toContainText(
		'Done: Waiting for the reader to confirm'
	);
	expect(await keywords(page)).toEqual([['Crypto', -40]]);

	await pending.getByRole('button', { name: 'Confirm' }).click();
	await expect(panel.getByRole('list', { name: 'Messages' })).toContainText(
		'Confirmed: Deleted the keyword Crypto.'
	);
	await expect(pending).toHaveCount(0);
	expect(await keywords(page)).toEqual([]);
});

test('Settings → Tools lists every tool with its description (SI-549)', async ({ page }) => {
	const user = await createUser('toollist');
	await logIn(page, user.username);
	await page.goto('/settings');
	// The Settings page's list, not the rail's link of the same name.
	await page.getByRole('main').getByRole('link', { name: /Tools/ }).click();
	await expect(page.getByRole('heading', { level: 1, name: 'Tools' })).toBeVisible();
	const tools = page.getByRole('region', { name: 'The agent’s tools' }).getByRole('listitem');
	await expect(tools).toHaveCount(17);
	await expect(tools.filter({ hasText: 'update_keyword' })).toContainText('Changes');
	await expect(tools.filter({ hasText: 'delete_keyword' })).toContainText('Asks first');
	await expect(tools.filter({ hasText: 'search_items' })).toContainText(
		'Search the reader’s items'
	);
	// Showing a view (SI-548) changes nothing.
	await expect(tools.filter({ hasText: 'show_view' })).toContainText('Show the reader a view');

	const api = (await (await page.request.get('/api/v1/agent/tools')).json()) as {
		tools: { name: string }[];
	};
	expect(api.tools).toHaveLength(17);
});
