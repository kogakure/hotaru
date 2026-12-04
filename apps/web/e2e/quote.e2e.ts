import { expect, test, type Page } from '@playwright/test';
import { addItems, openDatabase, schema, setPipelineStages, subscribe } from '@hotaru/core';
import { eq } from 'drizzle-orm';
import { E2E_DATABASE_PATH } from '../playwright.config.ts';
import { hydrated } from './hydrated.ts';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';

// Send to chat (SI-550): an item goes to the agent as a quote it can look up by ID. The fake
// OpenRouter answers "You said: <message>.", so the answer shows what the model got.
const password = 'e2e password long enough';
const user = { email: `quote-${run}@example.test`, username: `quote${run}` };
const title = `Quote test launch ${run}`;
const other = `Quote test essay ${run}`;

test.beforeAll(async () => {
	await userCli(
		['create', '--email', user.email, '--name', 'Quote', '--username', user.username, '--admin'],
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
			url: `https://quote.example.test/${run}/feed`,
			title: 'Quote test feed'
		});
		addItems(
			db,
			source.id,
			[title, other].map((t, n) => ({
				guid: `${run}-${n}`,
				url: `https://quote.example.test/${run}/${n}`,
				title: t,
				publishedAt: new Date(Date.now() - n * 60_000)
			}))
		);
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
	await page.getByRole('link', { name: 'All', exact: true }).click();
	await hydrated(page);
}

test('Send to chat opens the agent with the item, which goes out with the question (SI-550)', async ({
	page
}) => {
	await logIn(page);
	const card = page.getByRole('article').filter({ hasText: title });
	await card.getByRole('button', { name: 'Send to chat' }).click();

	const panel = page.getByRole('region', { name: 'Agent' });
	const chips = panel.getByRole('list', { name: 'Items to send' });
	await expect(chips).toContainText(title);
	const field = panel.getByLabel('Message to the agent');
	await expect(field).toBeFocused();
	await field.fill('Why is this here?');
	await field.press('Enter');

	const messages = panel.getByRole('list', { name: 'Messages' });
	const sent = messages.getByRole('list', { name: 'Items sent' });
	await expect(sent.getByRole('link', { name: title })).toBeVisible();
	await expect(sent).toContainText('Quote test feed');
	// The model got the item's ID with the question.
	await expect(messages).toContainText(/You said: > Item [\w-]+: “Quote test launch/);
	await expect(chips).toHaveCount(0);

	// `c` sends the selected item; a chip can be taken back.
	await page.locator('main').click({ position: { x: 5, y: 5 } });
	await page.keyboard.press('j');
	await page.keyboard.press('c');
	await expect(chips).toContainText(title);
	await chips.getByRole('button', { name: `Don’t send ${title}` }).click();
	await expect(chips).toHaveCount(0);
});

test('an item of another reader is refused (SI-550)', async ({ page }) => {
	await logIn(page);
	const res = await page.request.post('/api/v1/chat', {
		data: { text: 'What is this?', itemIds: ['not-my-item'] }
	});
	expect(res.status()).toBe(422);
});
