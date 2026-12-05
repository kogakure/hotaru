import { defineConfig } from '@playwright/test';

export const E2E_DATABASE_PATH = './test-results/e2e/hotaru.db';
/** Where the app writes the emails it sends (SI-564): one JSON file each, no Resend. */
export const E2E_OUTBOX = './test-results/e2e/outbox';
/** A fake Raindrop API that raindrop.e2e.ts runs, so no test talks to the real one. */
export const E2E_RAINDROP_PORT = 4199;
/** Fake Readwise Reader and MyMind APIs that forwarding.e2e.ts runs (SI-562). */
export const E2E_FORWARD_PORT = 4197;
/** A fake OpenRouter (e2e/fake-openrouter.ts): the gate's jev calls go there (SI-539). */
export const E2E_OPENROUTER_PORT = 4198;
/** A fake Web Push service that notifications.e2e.ts runs (SI-583): the app's pushes go there. */
export const E2E_PUSH_PORT = 4196;

export default defineConfig({
	webServer: [
		{
			command: 'node e2e/fake-openrouter.ts',
			url: `http://127.0.0.1:${E2E_OPENROUTER_PORT}/`
		},
		{
			// The production server (server/index.ts), not vite preview: the tests see its headers.
			command: 'pnpm build && node server/index.ts',
			port: 4173,
			env: {
				PORT: '4173',
				// adapter-node takes requests as https without it, as production sets it (deployment.md).
				ORIGIN: 'http://localhost:4173',
				// A fresh database per run, away from the development one.
				DATABASE_PATH: E2E_DATABASE_PATH,
				BETTER_AUTH_URL: 'http://localhost:4173',
				// Test-only value; production sets its own (docs/deployment.md).
				BETTER_AUTH_SECRET: 'e2e-only-secret-0123456789abcdef0123456789',
				// Tests fetch on purpose; background fetches would make results depend on timing.
				SCHEDULER_ENABLED: 'false',
				// The extract stage would ask YouTube for transcripts of made-up videos (SI-535).
				YOUTUBE_PLAYER_URL: 'http://127.0.0.1:9/player',
				RAINDROP_API_URL: `http://127.0.0.1:${E2E_RAINDROP_PORT}/rest/v1`,
				READWISE_API_URL: `http://127.0.0.1:${E2E_FORWARD_PORT}/readwise`,
				MYMIND_API_URL: `http://127.0.0.1:${E2E_FORWARD_PORT}/mymind`,
				OPENROUTER_BASE_URL: `http://127.0.0.1:${E2E_OPENROUTER_PORT}`,
				OPENROUTER_API_KEY: 'e2e-only-key',
				EMAIL_OUTBOX: E2E_OUTBOX,
				// Pushes may go to the fake push service on a local address, and new items wait one
				// second, not ninety, before their push (SI-583).
				PUSH_TEST_ENDPOINT_ORIGIN: `http://127.0.0.1:${E2E_PUSH_PORT}`,
				PUSH_BATCH_WINDOW_SECONDS: '1',
				// The agent chat (SI-547) on an OpenAI-style model: the fake streams that format.
				CHAT_MODEL: 'deepseek/deepseek-v4.1-flash'
			}
		}
	],
	// One retry on CI only: a test that passes on it counts as flaky, and the job lists it
	// (.github/workflows/ci.yml). Locally a flaky test fails, so it gets fixed.
	retries: process.env.CI ? 1 : 0,
	reporter: process.env.CI
		? [['list'], ['json', { outputFile: 'test-results/results.json' }]]
		: 'list',
	use: { baseURL: 'http://localhost:4173', trace: 'on-first-retry' },
	testMatch: '**/*.e2e.{ts,js}'
});
