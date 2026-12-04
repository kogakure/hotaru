// The capability list decides what each token may do (SI-558). docs/api.md
import { expect, test } from '@playwright/test';
import { createClient, type ApiTokenScope } from '@hotaru/sdk';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';

const password = 'e2e password long enough';
const user = { email: `e2e-api-${run}@example.test`, username: `e2eapi${run}` };

async function token(scope: ApiTokenScope) {
	const out = await userCli([
		'token',
		'--email',
		user.email,
		'--name',
		`E2E ${scope}`,
		'--scope',
		scope
	]);
	return out.trim().split('\n').at(-1)!;
}

let tokens: Record<ApiTokenScope, string>;

test.beforeAll(async () => {
	await userCli(
		['create', '--email', user.email, '--name', 'E2E API', '--username', user.username],
		password + '\n'
	);
	tokens = {
		read: await token('read'),
		cron: await token('cron'),
		subscribe: await token('subscribe'),
		write: await token('write')
	};
});

const auth = (scope: ApiTokenScope) => ({ authorization: `Bearer ${tokens[scope]}` });

test('a subscribe token reads, finds and follows feeds, and nothing else (SI-570)', async ({
	baseURL,
	request
}) => {
	const extension = createClient({ baseUrl: baseURL!, token: tokens.subscribe });
	expect((await extension.me()).auth).toEqual({ method: 'token', scope: 'subscribe' });
	expect(await extension.tags()).toEqual([]);
	// Allowed: the server gets as far as refusing the private address.
	await expect(extension.discover('http://127.0.0.1:9/')).rejects.toMatchObject({ status: 422 });
	await expect(
		extension.subscribe({ url: `http://127.0.0.1:9/feed-${user.username}` })
	).rejects.toMatchObject({
		status: 422
	});

	// Not allowed: changing anything else, starting work.
	await expect(extension.updatePreferences({ hideShorts: true })).rejects.toMatchObject({
		status: 403,
		detail: 'This token can’t change things. Create a write token.'
	});
	const review = await request.post('/api/v1/taste/review', {
		headers: auth('subscribe'),
		data: {}
	});
	expect(review.status()).toBe(403);

	// A read or cron token can't follow.
	const cron = createClient({ baseUrl: baseURL!, token: tokens.cron });
	await expect(cron.discover('http://127.0.0.1:9/')).rejects.toMatchObject({
		status: 403,
		detail: 'This token can’t follow feeds. Create a subscribe or write token.'
	});
});

test('each scope may do what its capabilities allow', async ({ baseURL, request }) => {
	const cron = createClient({ baseUrl: baseURL!, token: tokens.cron });
	expect((await cron.me()).auth).toEqual({ method: 'token', scope: 'cron' });

	// Starting work: cron and write, not read.
	const review = (scope: ApiTokenScope) =>
		request.post('/api/v1/taste/review', { headers: auth(scope), data: {} });
	const denied = await review('read');
	expect(denied.status()).toBe(403);
	expect((await denied.json()).message).toBe(
		'This token can’t start work. Create a cron or write token.'
	);
	expect((await review('cron')).status()).toBe(200);

	// Changing settings: write only.
	await expect(cron.updatePreferences({ hideShorts: true })).rejects.toMatchObject({
		status: 403,
		detail: 'This token can’t change things. Create a write token.'
	});
	const write = createClient({ baseUrl: baseURL!, token: tokens.write });
	expect(await write.updatePreferences({ hideShorts: true, dateFormat: 'iso' })).toMatchObject({
		hideShorts: true,
		dateFormat: 'iso',
		markReadOn: 'open'
	});
	expect((await cron.preferences()).dateFormat).toBe('iso');

	// Changes nothing, so a read token may preview a filter.
	const preview = await request.post('/api/v1/filters/preview', {
		headers: auth('read'),
		data: { conditions: [{ type: 'text', field: 'any', value: 'nothing matches this' }] }
	});
	expect(preview.status()).toBe(200);
});

test('no token may manage tokens or the starred feed', async ({ baseURL, request }) => {
	const write = createClient({ baseUrl: baseURL!, token: tokens.write });
	for (const call of [
		() => write.apiTokens(),
		() => write.createApiToken({ name: 'More', scope: 'write' }),
		() => write.rotateStarredFeed(),
		() => write.disableStarredFeed()
	]) {
		await expect(call()).rejects.toMatchObject({
			status: 403,
			detail: 'Only a logged-in browser can do this, not a token.'
		});
	}
	// Whether the feed is on is fine to read.
	expect((await write.starredFeed()).feed).toBeNull();
	// An unknown path is still a 404, not a scope problem.
	expect((await request.get('/api/v1/nothing-here', { headers: auth('read') })).status()).toBe(404);
});

test('a logged-in browser manages tokens through the API', async ({ page, baseURL }) => {
	await page.goto('/login');
	await page.getByLabel('Email or username').fill(user.email);
	await page.getByLabel('Password').fill(password);
	await page.getByRole('button', { name: 'Log in' }).click();
	await expect(page).toHaveURL('/');

	const created = await page.request.post('/api/v1/tokens', {
		data: { name: 'From the browser', scope: 'cron' }
	});
	expect(created.status()).toBe(201);
	const { token, secret } = await created.json();
	expect(token).toMatchObject({ name: 'From the browser', scope: 'cron', lastUsedAt: null });
	expect(secret).toMatch(/^hotaru_/);

	const listed = await (await page.request.get('/api/v1/tokens')).json();
	expect(listed.tokens.map((t: { id: string }) => t.id)).toContain(token.id);
	expect(JSON.stringify(listed)).not.toContain(secret);

	// As from the page: a browser sends its origin, which SvelteKit's CSRF check wants.
	const revoke = () =>
		page.request.delete(`/api/v1/tokens/${token.id}`, { headers: { origin: baseURL! } });
	const revoked = await revoke();
	expect(revoked.status(), await revoked.text()).toBe(204);
	expect((await revoke()).status()).toBe(404);
});

test('the API describes itself as OpenAPI', async ({ baseURL }) => {
	const doc = await createClient({ baseUrl: baseURL!, token: tokens.read }).openApi();
	expect(doc.openapi).toBe('3.1.0');
	expect(Object.keys(doc.paths)).toContain('/api/v1/items/{id}');
	expect(doc.servers).toEqual([{ url: baseURL }]);
});
