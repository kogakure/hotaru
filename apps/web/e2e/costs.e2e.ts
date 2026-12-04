import { expect, test, type Page } from '@playwright/test';
import { openDatabase, recordAiCall } from '@hotaru/core';
import { createClient, type HotaruClient } from '@hotaru/sdk';
import { E2E_DATABASE_PATH } from '../playwright.config.ts';
import { signIn } from './sign-in.ts';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';

const password = 'e2e password long enough';
const user = { email: `costs-${run}@example.test`, username: `co${run}` };

let api: HotaruClient;

test.beforeAll(async ({ baseURL }) => {
	await userCli(
		['create', '--email', user.email, '--name', 'Costs', '--username', user.username, '--admin'],
		password + '\n'
	);
	const token = (await userCli(['token', '--email', user.email, '--name', 'E2E write', '--write']))
		.trim()
		.split('\n')
		.at(-1)!;
	api = createClient({ baseUrl: baseURL!, token });
	const { user: me } = await api.me();
	// Two calls the pipeline would have made: stages record them through the OpenRouter client.
	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	try {
		for (const [stage, model, kind, costUsd] of [
			['summarize', 'openai/gpt-6-luna', 'model', 0.25],
			['triage', 'typesafe/jev-1.14', 'jev', 0.05]
		] as const)
			recordAiCall(db, {
				callId: `gen-${run}-${stage}`,
				userIds: [me.id],
				stage,
				kind,
				model,
				tokensIn: 1000,
				tokensOut: 60,
				costUsd,
				at: new Date()
			});
	} finally {
		sqlite.close();
	}
});

/** Signs in through Better Auth's email endpoint (see pipeline.e2e.ts). */
async function logIn(page: Page) {
	await signIn(page.request, user.email, password);
}

test('reports spend and sets the budget over the API', async () => {
	const costs = await api.costs();
	expect(costs).toMatchObject({ budgetUsd: 10, reached: false });
	expect(costs.spentUsd).toBeCloseTo(0.3);
	expect(costs.todayUsd).toBeCloseTo(0.3);
	expect(costs.byStage.map((s) => s.stage)).toEqual(['summarize', 'triage']);
	expect(costs.byModel.map((m) => m.kind)).toEqual(['model', 'jev']);

	const capped = await api.setAiBudget(0.3);
	expect(capped).toMatchObject({ budgetUsd: 0.3, reached: true, remainingUsd: 0 });
	await expect(api.setAiBudget(-1)).rejects.toMatchObject({ status: 400 });

	// No paid stages on this server yet, so nothing to estimate.
	await expect(api.estimateCost(30)).resolves.toMatchObject({ items: 30, costUsd: 0 });
});

test('shows costs and the budget under Settings → Costs', async ({ page }) => {
	await api.setAiBudget(0.3);
	await logIn(page);
	await page.goto('/settings');
	await page.getByRole('main').getByRole('link', { name: /Costs/ }).click();
	await expect(page.getByRole('heading', { level: 1, name: 'Costs' })).toBeVisible();
	await expect(page.getByRole('status').filter({ hasText: 'Budget reached' })).toBeVisible();
	await expect(page.getByRole('row').filter({ hasText: 'openai/gpt-6-luna' })).toContainText(
		'$0.25'
	);

	const budget = page.getByLabel('US dollars per month');
	await budget.fill('5');
	await page.getByRole('button', { name: 'Save', exact: true }).click();
	await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible();
	await expect(page.getByText('Budget reached')).toBeHidden();
	await expect(budget).toHaveValue('5');
});
