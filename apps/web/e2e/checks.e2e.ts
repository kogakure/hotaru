import { expect, test, type Page, written } from './test.ts';
import { addItems, openDatabase, subscribe } from '@hotaru/core';
import { createClient, HotaruApiError, type HotaruClient } from '@hotaru/sdk';
import { E2E_DATABASE_PATH } from '../playwright.config.ts';
import { signIn } from './sign-in.ts';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';

// Your own checks (SI-567), asked in the gate's jev call against the fake OpenRouter
// (fake-openrouter.ts): a yes/no is yes for a title with "Sponsored"; a scale is at its left end
// for "Left", its right end for "Right", the middle otherwise; a check doesn't apply to "Lenses".

const password = 'e2e password long enough';
const user = { email: `checks-${run}@example.test`, username: `ck${run}` };
const TEXT = '<p>A long enough article about cameras, politics and the night sky. '.repeat(3);
const TITLES = [
	'Sponsored gadget review',
	'Left wing op-ed',
	'Right wing op-ed',
	'Lenses compared'
];

let api: HotaruClient;
const ids: Record<string, string> = {};
let politics: string;
let sponsored: string;

test.describe.configure({ mode: 'serial' });

test.beforeAll(async ({ baseURL }) => {
	await userCli(
		['create', '--email', user.email, '--name', 'Checks', '--username', user.username, '--admin'],
		password + '\n'
	);
	const token = (await userCli(['token', '--email', user.email, '--name', 'E2E write', '--write']))
		.trim()
		.split('\n')
		.at(-1)!;
	api = createClient({ baseUrl: baseURL!, token });
	sponsored = (
		await api.createCheck({
			name: 'Sponsored',
			icon: 'badge-dollar-sign',
			type: 'yesno',
			question: 'Is this a sponsored post or an ad?'
		})
	).id;
	politics = (
		await api.createCheck({
			name: 'Politics',
			icon: 'landmark',
			type: 'scale',
			question: 'Does the item lean politically left or right?',
			low: 'Left',
			high: 'Right'
		})
	).id;
	const { user: me } = await api.me();
	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	try {
		const { source } = subscribe(db, me.id, {
			type: 'rss',
			url: `https://checks.example.test/${run}/feed`,
			title: 'Check feed'
		});
		addItems(
			db,
			source.id,
			TITLES.map((title, i) => ({
				guid: `item-${i}`,
				url: `https://checks.example.test/${run}/${i}`,
				title,
				content: TEXT,
				publishedAt: new Date(Date.now() - i * 60_000)
			}))
		);
	} finally {
		sqlite.close();
	}
	for (const item of (await api.stream()).items) ids[item.title] = item.itemId;
	for (const itemId of Object.values(ids))
		await api.rerunPipeline(itemId).catch((error: unknown) => {
			if (!(error instanceof HotaruApiError && error.status === 409)) throw error;
		});
	await expect
		.poll(
			async () => {
				const { items } = await api.stream();
				return items.length === 4 && items.every((item) => item.checks?.length === 2);
			},
			{ timeout: 30_000 }
		)
		.toBe(true);
});

async function logIn(page: Page) {
	await signIn(page.request, user.email, password);
}

const titles = (items: { title: string }[]) => items.map((item) => item.title);

test('the API returns the answers, filters and sorts by a check', async () => {
	const { items } = await api.stream();
	const answer = (title: string, checkId: string) =>
		items.find((item) => item.title === title)!.checks!.find((a) => a.checkId === checkId);
	expect(answer('Sponsored gadget review', sponsored)).toMatchObject({
		value: 0.92,
		applies: null
	});
	expect(answer('Left wing op-ed', politics)).toMatchObject({ value: 0, applies: 0.9 });
	expect(answer('Lenses compared', politics)).toMatchObject({ applies: 0.1 });

	const right = await api.stream({ check: politics, checkMin: 0.6 });
	expect(titles(right.items)).toEqual(['Right wing op-ed']);
	expect(right.unreadCount).toBe(1);
	expect((await api.newItems(0, { check: politics, checkMin: 0.6 })).count).toBe(1);
	expect(titles((await api.stream({ check: sponsored, checkMin: 0.5 })).items)).toEqual([
		'Sponsored gadget review'
	]);
	// Lowest first; the item the check doesn't apply to comes last.
	const low = await api.stream({ sort: 'check_low', check: politics });
	expect(titles(low.items)[0]).toBe('Left wing op-ed');
	expect(titles(low.items).at(-1)).toBe('Lenses compared');

	await expect(api.stream({ sort: 'check_high' })).rejects.toMatchObject({ status: 400 });
	await expect(api.stream({ check: 'nope', checkMin: 0.5 })).rejects.toMatchObject({
		status: 404
	});
	await expect(api.stream({ check: politics, checkChoice: 1 })).rejects.toMatchObject({
		status: 400
	});
});

test('cards show each answer as an icon, hidden where the check doesn’t apply', async ({
	page
}) => {
	await logIn(page);
	await page.goto('/');
	const card = (title: string) => page.getByRole('article').filter({ hasText: title });

	const left = card('Left wing op-ed').getByRole('button', { name: /^Politics:/ });
	await expect(left).toHaveAccessibleName('Politics: Clearly “Left” · 0 of 100');
	await expect(
		card('Sponsored gadget review').getByRole('button', { name: /^Sponsored:/ })
	).toHaveAccessibleName('Sponsored: Yes · 92 % Yes');
	await expect(card('Lenses compared').getByRole('button', { name: /^Politics:/ })).toHaveCount(0);
	await expect(card('Lenses compared').getByRole('button', { name: /^Sponsored:/ })).toHaveCount(1);

	// A tap shows the value in words, for touch screens.
	await left.click();
	await expect(left).toHaveAttribute('aria-expanded', 'true');
	await expect(card('Left wing op-ed')).toContainText(
		'Politics: Clearly “Left” · 0 of 100. Does the item lean politically left or right?'
	);
	await page.screenshot({ path: test.info().outputPath('cards.png') });
});

test('the order menu filters and sorts the stream by a check', async ({ page }) => {
	await logIn(page);
	await page.goto('/?show=all');
	await page.getByTitle('Sort and filter by score').click();
	const row = page.getByRole('navigation', { name: 'By your check Politics' });
	await row.getByRole('link', { name: 'Right', exact: true }).click();
	await expect(page).toHaveURL(new RegExp(`check=${politics}&checkMin=0.65`));
	await expect(page.getByRole('article')).toHaveCount(1);
	await expect(page.getByRole('article')).toContainText('Right wing op-ed');
	await expect(page.getByTitle('Sort and filter by score')).toContainText('Politics: Right');

	// The stream would open with the bound just chosen (it is kept per device): start without it.
	await page.evaluate(() => localStorage.removeItem('hotaru:stream-filters'));
	await page.goto('/?show=all');
	await page.getByTitle('Sort and filter by score').click();
	await page
		.getByRole('navigation', { name: 'By your check Politics' })
		.getByRole('link', { name: '“Left” first' })
		.click();
	await expect(page).toHaveURL(/sort=check_low/);
	await expect(page.getByRole('article').first()).toContainText('Left wing op-ed');
	await expect(page.getByTitle('Sort and filter by score')).toContainText(
		'Politics: most “Left” first'
	);
});

test('a check is tried on recent items, then added, edited and deleted in the settings', async ({
	page
}) => {
	await logIn(page);
	await page.goto('/settings/checks');
	await expect(page.getByRole('listitem', { name: 'Politics' })).toContainText(
		'Scale: Left to Right, 5 levels'
	);

	await page.getByLabel('Name', { exact: true }).fill('Camp');
	await page.getByText('Choice', { exact: true }).click();
	await page.getByLabel('Question', { exact: true }).fill('Which camp does the author belong to?');
	await page.getByLabel('Option 1').fill('Optimists');
	await page.getByLabel('Option 2').fill('Skeptics');
	await page.getByTitle('users').click();
	await page.getByRole('button', { name: 'Try on recent items' }).click();
	const answers = page.getByRole('list', { name: 'Answers on recent items' });
	await expect(answers.getByRole('listitem')).toHaveCount(4);
	await expect(answers.getByRole('listitem').filter({ hasText: 'Right wing op-ed' })).toContainText(
		'Optimists · 80 %'
	);
	await expect(answers.getByRole('listitem').filter({ hasText: 'Lenses compared' })).toContainText(
		'Doesn’t apply'
	);
	await page.screenshot({ path: test.info().outputPath('settings.png'), fullPage: true });

	await page.getByRole('button', { name: 'Add check' }).click();
	await expect(page.getByRole('status').filter({ hasText: 'Added “Camp”' })).toBeVisible();
	const camp = page.getByRole('listitem', { name: 'Camp' });
	await expect(camp).toContainText('Choice: Optimists, Skeptics');
	await written(page);
	expect((await api.checks()).map((c) => c.name)).toEqual(['Sponsored', 'Politics', 'Camp']);

	await camp.getByRole('button', { name: 'Move Camp up' }).click();
	await expect
		.poll(async () => (await api.checks()).map((c) => c.name))
		.toEqual(['Sponsored', 'Camp', 'Politics']);

	await page.getByRole('button', { name: 'Edit Camp' }).click();
	await page.getByLabel('Name', { exact: true }).fill('Camps');
	await page.getByRole('button', { name: 'Save check' }).click();
	await expect(page.getByRole('listitem', { name: 'Camps' })).toBeVisible();

	await page.getByRole('button', { name: 'Delete Camps' }).click();
	await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
	await expect(page.getByRole('listitem', { name: 'Camps' })).toHaveCount(0);
	await written(page);
	expect((await api.checks()).map((c) => c.name)).toEqual(['Sponsored', 'Politics']);
});

test('turning a check off hides its icons', async ({ page }) => {
	await api.updateCheck(sponsored, { enabled: false });
	await logIn(page);
	await page.goto('/?show=all');
	await expect(page.getByRole('button', { name: /^Sponsored:/ })).toHaveCount(0);
	await expect(page.getByRole('button', { name: /^Politics:/ }).first()).toBeVisible();
	await api.updateCheck(sponsored, { enabled: true });
});
