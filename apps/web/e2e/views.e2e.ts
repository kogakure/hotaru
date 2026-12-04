import { expect, test, type Page } from '@playwright/test';
import { addItems, openDatabase, schema, setPipelineStages, subscribe } from '@hotaru/core';
import { and, eq } from 'drizzle-orm';
import { E2E_DATABASE_PATH } from '../playwright.config.ts';
import { hydrated } from './hydrated.ts';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';

// Generative UI (SI-548). The fake OpenRouter calls show_view with a card list for "… top Signal
// items about <X>", and with a table whose row is one cell short for "… broken view".
const password = 'e2e password long enough';
const user = { email: `views-${run}@example.test`, username: `views${run}` };
const DAY = 86_400_000;

/** Title, days ago, Signal. The gate is off for this reader, so the scores stay as set. */
const ITEMS: [string, number, number][] = [
	[`AI chips get cheaper ${run}`, 2, 0.9],
	[`AI model beats a benchmark ${run}`, 1, 0.6],
	[`Gardening in November ${run}`, 1, 0.95],
	[`AI in the eighties ${run}`, 20, 1]
];

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
	await userCli(
		['create', '--email', user.email, '--name', 'Views', '--username', user.username, '--admin'],
		password + '\n'
	);
	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	try {
		const me = db
			.select({ id: schema.users.id })
			.from(schema.users)
			.where(eq(schema.users.email, user.email))
			.get()!;
		setPipelineStages(db, me.id, { gate: false });
		const { source } = subscribe(db, me.id, {
			type: 'rss',
			url: `https://views.example.test/${run}/feed`,
			title: 'Views test feed'
		});
		addItems(
			db,
			source.id,
			ITEMS.map(([title, days], n) => ({
				guid: `${run}-${n}`,
				url: `https://views.example.test/${run}/${n}`,
				title,
				publishedAt: new Date(Date.now() - days * DAY)
			}))
		);
		for (const [title, , signal] of ITEMS) {
			const item = db
				.select({ id: schema.items.id })
				.from(schema.items)
				.where(eq(schema.items.title, title))
				.get()!;
			db.update(schema.userItems)
				.set({ signal, facts: 0.5, hype: 0.1 })
				.where(and(eq(schema.userItems.userId, me.id), eq(schema.userItems.itemId, item.id)))
				.run();
		}
	} finally {
		sqlite.close();
	}
});

async function logIn(page: Page) {
	await page.goto('/login');
	await page.getByLabel('Email or username').fill(user.username);
	await page.getByLabel('Password').fill(password);
	await page.getByRole('button', { name: 'Log in' }).click();
	await expect(page.getByRole('heading', { level: 1, name: 'Stream' })).toBeVisible();
	await hydrated(page);
}

async function say(page: Page, text: string) {
	const panel = page.getByRole('region', { name: 'Agent' });
	await panel.getByLabel('Message to the agent').fill(text);
	await panel.getByLabel('Message to the agent').press('Enter');
}

test('“Show me this week’s top Signal items about AI” renders a card list, which can be pinned (SI-548)', async ({
	page
}) => {
	await logIn(page);
	await page.getByRole('button', { name: 'Agent', exact: true }).click();
	await say(page, 'Show me this week’s top Signal items about AI');

	// The view opens next to the chat, in the page.
	await expect(page).toHaveURL(/\/views\/chat\/\d+$/);
	const title = `This week’s top Signal items about AI`;
	await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
	// This week's, about AI, most Signal first: not the garden, not the one from 20 days ago.
	await expect(page.getByRole('article').getByRole('heading', { level: 3 })).toHaveText([
		ITEMS[0]![0],
		ITEMS[1]![0]
	]);
	await expect(page.getByText('Items that mention AI')).toBeVisible();
	const panel = page.getByRole('region', { name: 'Agent' });
	await expect(panel.getByRole('list', { name: 'Messages' })).toContainText(
		'Done: Showing “This week’s top Signal items about AI” next to the chat: a card list of 2 items'
	);
	await expect(panel.getByRole('link', { name: `Open “${title}”` })).toBeVisible();

	// Pinned, it's a saved view under Views.
	await hydrated(page);
	await page.getByRole('button', { name: 'Pin' }).click();
	await expect(page).toHaveURL(/\/views\/[\w-]+$/);
	await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
	await expect(page.getByRole('article')).toHaveCount(2);

	await page
		.getByRole('navigation', { name: 'Main' })
		.first()
		.getByRole('link', { name: 'Views' })
		.click();
	const pinned = page.getByRole('list', { name: 'Pinned views' });
	await expect(pinned.getByRole('link', { name: title })).toBeVisible();

	await pinned.getByRole('link', { name: title }).click();
	await hydrated(page);
	await page.getByRole('button', { name: 'Unpin' }).click();
	await expect(page).toHaveURL(/\/views$/);
	await expect(page.getByText('No pinned views yet.')).toBeVisible();
});

test('an invalid view fails safely: an error in the chat, and nothing is shown (SI-548)', async ({
	page
}) => {
	await logIn(page);
	const panel = page.getByRole('region', { name: 'Agent' });
	if (!(await panel.isVisible()))
		await page.getByRole('button', { name: 'Agent', exact: true }).click();
	await say(page, 'Show me a broken view');

	const messages = panel.getByRole('list', { name: 'Messages' });
	await expect(messages.getByText('Show view: failed').last()).toBeVisible();
	await expect(messages).toContainText('The view isn’t valid, nothing was shown');
	await expect(messages).toContainText('/blocks/0/rows/0: 1 cells, expected 2');
	// The page stays where it was.
	await expect(page).toHaveURL(/\/$/);

	// The API refuses an invalid spec the same way, with every problem.
	const response = await page.request.post('/api/v1/views/resolve', {
		data: { spec: { title: 'x', blocks: [{ type: 'iframe', src: 'https://evil.test' }] } }
	});
	expect(response.status()).toBe(422);
	const body = (await response.json()) as { error: string; problems: string[] };
	expect(body.error).toBe('invalid');
	expect(body.problems.join()).toContain('/blocks/0/type');
});

test('a filtered stream pins as a view, which can be edited by hand with a preview', async ({
	page
}) => {
	await logIn(page);
	await page.goto('/?show=all&sort=signal&minSignal=0.75');
	await hydrated(page);
	await page.getByRole('button', { name: 'Pin as view' }).click();

	await expect(page).toHaveURL(/\/views\/[\w-]+$/);
	await expect(
		page.getByRole('heading', { level: 1, name: 'Stream, most Signal first' })
	).toBeVisible();
	const titles = page.getByRole('article').getByRole('heading', { level: 3 });
	// Signal 75+, most first: the eighties, the garden, the chips.
	await expect(titles).toHaveText([ITEMS[3]![0], ITEMS[2]![0], ITEMS[0]![0]]);

	// Edit: about AI, this week. The preview follows before saving.
	await hydrated(page);
	await page.getByRole('button', { name: 'Edit' }).click();
	const editor = page.getByRole('region', { name: 'Edit view' });
	await expect(editor.getByLabel('Signal at least')).toHaveValue('75');
	await editor.getByLabel('Title').fill('AI picks');
	await editor.getByLabel(/^About/).fill('AI');
	await editor.getByLabel(/^Last days/).fill('7');
	await expect(page.getByText('Preview: not saved yet.')).toBeVisible();
	await expect(titles).toHaveText([ITEMS[0]![0]]);

	await page.getByRole('button', { name: 'Save' }).click();
	await expect(page.getByRole('heading', { level: 1, name: 'AI picks' })).toBeVisible();
	await expect(page.getByText('Pinned.')).toBeVisible();
	await page.reload();
	await expect(page.getByRole('heading', { level: 1, name: 'AI picks' })).toBeVisible();
	await expect(titles).toHaveText([ITEMS[0]![0]]);

	// Cancel leaves it as saved.
	await hydrated(page);
	await page.getByRole('button', { name: 'Edit' }).click();
	await page
		.getByRole('region', { name: 'Edit view' })
		.getByLabel(/^Last days/)
		.fill('');
	await page.getByRole('button', { name: 'Cancel' }).click();
	await expect(titles).toHaveText([ITEMS[0]![0]]);

	await page.getByRole('button', { name: 'Unpin' }).click();
	await expect(page.getByText('No pinned views yet.')).toBeVisible();
});
