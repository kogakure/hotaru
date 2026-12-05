import { expect, test, type Page } from '@playwright/test';
import { hydrated } from './hydrated.ts';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';

// The agent chat (SI-547): one durable conversation, the same in every tab. The model is the fake
// OpenRouter's, which streams "You said: <message>." a word at a time. That it survives a restart
// is covered in packages/core/src/agent/chat.spec.ts.
const password = 'e2e password long enough';
const user = { email: `chat-${run}@example.test`, username: `chat${run}` };

test.beforeAll(async () => {
	await userCli(
		['create', '--email', user.email, '--name', 'Chat', '--username', user.username, '--admin'],
		password + '\n'
	);
});

async function logIn(page: Page) {
	await page.goto('/login');
	await page.getByLabel('Email or username').fill(user.username);
	await page.getByLabel('Password').fill(password);
	await page.getByRole('button', { name: 'Log in' }).click();
	await expect(page.getByRole('heading', { level: 1, name: 'Stream' })).toBeVisible();
	await hydrated(page);
}

const messages = (page: Page) => page.getByRole('list', { name: 'Messages' });

test('two tabs show the same conversation as the agent answers (SI-547)', async ({ page }) => {
	await logIn(page);
	const toggle = page.getByRole('button', { name: 'Agent', exact: true });
	await expect(toggle).toHaveAttribute('aria-pressed', 'false');
	await toggle.click();
	await expect(toggle).toHaveAttribute('aria-pressed', 'true');
	const panel = page.getByRole('region', { name: 'Agent' });
	await expect(panel.getByText('it changes keywords')).toBeVisible();

	// A second tab: the panel is open there too (the device remembers), on the same chat.
	const other = await page.context().newPage();
	await other.goto('/');
	await hydrated(other);
	await expect(other.getByRole('region', { name: 'Agent' })).toBeVisible();

	await panel.getByLabel('Message to the agent').fill('Hello fireflies');
	await panel.getByLabel('Message to the agent').press('Enter');
	await expect(panel.getByLabel('Message to the agent')).toHaveValue('');
	for (const tab of [page, other]) {
		await expect(messages(tab)).toContainText('Hello fireflies');
		await expect(messages(tab)).toContainText('You said: Hello fireflies.');
	}

	// The API has it too, once the answer is done (the tabs show it while it streams), and a
	// reload keeps it.
	await expect
		.poll(async () => {
			const chat = (await (await page.request.get('/api/v1/chat')).json()) as {
				messages: { role: string; text: string }[];
			};
			return chat.messages.map((m) => [m.role, m.text]);
		})
		.toEqual([
			['user', 'Hello fireflies'],
			['assistant', 'You said: Hello fireflies.']
		]);
	await other.reload();
	await expect(messages(other)).toContainText('You said: Hello fireflies.');

	// `a` closes it.
	await page.locator('main').click({ position: { x: 5, y: 5 } });
	await page.keyboard.press('a');
	await expect(toggle).toHaveAttribute('aria-pressed', 'false');
	await expect(panel).toHaveCount(0);
});

test('an empty message is refused over the API (SI-547)', async ({ page }) => {
	await logIn(page);
	const res = await page.request.post('/api/v1/chat', { data: { text: '   ' } });
	expect(res.status()).toBe(400);
});

test('an answer shows its Markdown formatted, your message as you wrote it (SI-584)', async ({
	page
}) => {
	await logIn(page);
	const toggle = page.getByRole('button', { name: 'Agent', exact: true });
	if ((await toggle.getAttribute('aria-pressed')) === 'false') await toggle.click();
	const panel = page.getByRole('region', { name: 'Agent' });
	const box = panel.getByLabel('Message to the agent');
	await box.fill(
		'Two **firefly** facts <img src=x onerror=alert(1)>:\n\n- They glow\n- They blink'
	);
	await box.press('Enter');

	// The fake model echoes it: "You said: Two **firefly** facts …".
	const answer = messages(page).locator('li.assistant').filter({ hasText: 'You said: Two' });
	await expect(answer.locator('strong')).toHaveText('firefly');
	await expect(answer.locator('ul > li')).toHaveText(['They glow', 'They blink.']);
	// HTML in an answer is text, not an element.
	await expect(answer).toContainText('<img src=x onerror=alert(1)>');
	await expect(answer.locator('img')).toHaveCount(0);

	const mine = messages(page).locator('li.user').filter({ hasText: 'Two **firefly** facts' });
	await expect(mine).toContainText('- They glow');
	await expect(mine.locator('strong, ul')).toHaveCount(0);
});
