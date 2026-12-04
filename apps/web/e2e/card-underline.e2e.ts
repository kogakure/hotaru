import { expect, test, type Cookie, type Page } from '@playwright/test';
import { addItems, setPipelineStages, subscribe, openDatabase } from '@hotaru/core';
import { createClient } from '@hotaru/sdk';
import { E2E_DATABASE_PATH } from '../playwright.config.ts';
import { hydrated } from './hydrated.ts';
import { run } from './run.ts';
import { userCli } from './user-cli.ts';

// SI-582: hovering a card gave its title a grey underline, but a white one flashed first. The
// `text-decoration: none` shorthand reset the underline colour to currentColor (the ink), and the
// link transition then animated it from the ink to grey. The colour must be grey from the start.
const password = 'e2e password long enough';
const user = { email: `underline-${run}@example.test`, username: `und${run}` };
const title = `An underlined title ${run}`;
let session: Cookie[] = [];

test.beforeAll(async ({ baseURL, browser }) => {
	await userCli(
		['create', '--email', user.email, '--name', 'Underline', '--username', user.username],
		password + '\n'
	);
	const token = (await userCli(['token', '--email', user.email, '--name', 'E2E']))
		.trim()
		.split('\n')
		.at(-1)!;
	const userId = (await createClient({ baseUrl: baseURL!, token }).me()).user.id;
	const { db, sqlite } = openDatabase(E2E_DATABASE_PATH);
	try {
		setPipelineStages(db, userId, {
			gate: false,
			keywords: false,
			dedupe: false,
			summarize: false
		});
		const { source } = subscribe(db, userId, {
			type: 'rss',
			url: `https://underline.example.test/${run}/feed`
		});
		addItems(db, source.id, [
			{
				guid: `${run}-0`,
				url: `https://underline.example.test/${run}/0`,
				title,
				excerpt: 'A card to hover.',
				publishedAt: new Date(Date.now() - 60_000)
			}
		]);
	} finally {
		sqlite.close();
	}
	const context = await browser.newContext({ baseURL });
	const page = await context.newPage();
	await page.goto('/login');
	await page.getByLabel('Email or username').fill(user.username);
	await page.getByLabel('Password').fill(password);
	await page.getByRole('button', { name: 'Log in' }).click();
	await expect(page.getByRole('heading', { level: 1, name: 'Stream' })).toBeVisible();
	session = (await context.storageState()).cookies;
	await context.close();
});

/** The ink and the underline colour (`--line-strong`) the theme resolves to, as computed colours. */
async function themeColours(page: Page) {
	return page.evaluate(() => {
		const probe = document.createElement('span');
		probe.style.color = 'var(--ink)';
		probe.style.textDecorationColor = 'var(--line-strong)';
		document.body.append(probe);
		const style = getComputedStyle(probe);
		const colours = { ink: style.color, line: style.textDecorationColor };
		probe.remove();
		return colours;
	});
}

/**
 * Hovers the card and samples the title's underline colour on every frame for 250 ms (longer than
 * the transition), each with the milliseconds since the hover.
 */
async function sampleHover(page: Page) {
	const link = page.getByRole('link', { name: title });
	await page.mouse.move(0, 0);
	await page.evaluate((title) => {
		const a = [...document.querySelectorAll('h2 a')].find(
			(el) => el.textContent?.trim() === title
		)!;
		const w = window as unknown as { samples: [number, string, string][]; start: () => void };
		w.samples = [];
		w.start = () => {
			const t0 = performance.now();
			const tick = () => {
				const style = getComputedStyle(a);
				const t = performance.now() - t0;
				w.samples.push([Math.round(t), style.textDecorationLine, style.textDecorationColor]);
				if (t < 250) requestAnimationFrame(tick);
			};
			tick();
		};
		a.closest('article')!.addEventListener('mouseenter', () => w.start(), { once: true });
	}, title);
	await link.hover();
	await expect
		.poll(() =>
			page.evaluate(() => {
				const s = (window as unknown as { samples: [number][] }).samples;
				return s.at(-1)?.[0] ?? 0;
			})
		)
		.toBeGreaterThanOrEqual(250);
	return page.evaluate(
		() => (window as unknown as { samples: [number, string, string][] }).samples
	);
}

for (const layout of ['List', 'Grid'] as const) {
	for (const theme of ['night', 'day'] as const) {
		test(`a ${layout.toLowerCase()} card title's hover underline is grey from the start (${theme})`, async ({
			page
		}) => {
			// The theme follows the device; set before load, so no theme change animates the grey.
			await page.emulateMedia({ colorScheme: theme === 'night' ? 'dark' : 'light' });
			await page.context().addCookies(session);
			await page.goto('/');
			await hydrated(page);
			const layouts = page.getByRole('group', { name: 'Layout' });
			await layouts.getByRole('button', { name: layout }).click();
			await expect(layouts.getByRole('button', { name: layout })).toHaveAttribute(
				'aria-pressed',
				'true'
			);
			const { ink, line } = await themeColours(page);
			expect(ink).not.toBe(line);

			const samples = await sampleHover(page);
			// The first frames (0, ~16 ms), the middle (~50 ms) and past the end (~150 ms+).
			for (const at of [0, 16, 50, 150]) {
				expect(samples.some(([t]) => t >= at)).toBe(true);
			}
			const underlined = samples.filter(([, decoration]) => decoration.includes('underline'));
			expect(underlined.length).toBeGreaterThan(0);
			for (const [t, , colour] of underlined) {
				expect(colour, `underline colour at ${t} ms`).not.toBe(ink);
				expect(colour, `underline colour at ${t} ms`).toBe(line);
			}
		});
	}
}
