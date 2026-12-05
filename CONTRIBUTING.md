# Contributing

Thanks for helping. Bug reports, ideas and pull requests are welcome.

## Before you start

- For anything larger than a small fix, open an issue first and say what you plan. Hotaru has a clear scope ([README](README.md)), and an issue saves you work on something that won't be merged.
- Security problems go privately to the maintainer, not into an issue: see [SECURITY.md](SECURITY.md).

## Making a change

1. Fork the repository and make a branch from `master`.
2. Set up the development environment as [Development](#development) below describes (`pnpm install`, `pnpm dev`).
3. Keep the change focused. Follow the conventions in [docs/architecture/conventions.md](docs/architecture/conventions.md) and update the docs in `docs/` that your change affects.
4. Before you open the pull request, run:

   ```sh
   pnpm lint && pnpm check && pnpm test
   ```

   And, if you changed the web app, `pnpm test:e2e`.

5. Open the pull request against `master`. Describe what changes for the person using Hotaru, and how you tested it.

## Development

Needs Node 26 (see `.nvmrc`) and pnpm 12 (`corepack enable` picks the version from `package.json`).

```bash
pnpm install
pnpm dev                 # http://localhost:5173, database in apps/web/data/hotaru.db
```

| Command                     | What it does                                                                                                                                                                                                                                                                                                                  |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm dev`                  | SvelteKit dev server (`apps/web`)                                                                                                                                                                                                                                                                                             |
| `pnpm dev:faux`             | The same with a fake model: every AI stage and the chat answer without an API key or costs, in a database of its own ([agents](docs/agents.md#try-it-without-costs-pnpm-devfaux))                                                                                                                                             |
| `pnpm dev:demo`             | The same on the demo database (`apps/web/data/demo/hotaru.db`, log in as `dev` / `hotaru-dev-password`), built by `pnpm db:seed:demo` from an OPML file of your own at `fixtures/private/demo-feeds.opml` (git-ignored): real feeds with made-up summaries, scores, stories, rules, chat, accounts and costs, for screenshots |
| `pnpm lint` / `pnpm format` | Prettier and ESLint for the whole repo                                                                                                                                                                                                                                                                                        |
| `pnpm check`                | Type checks: `svelte-check` for the web app, `tsc` for the packages                                                                                                                                                                                                                                                           |
| `pnpm test`                 | Unit tests (Vitest) in `packages/core`, `packages/sdk`, `apps/cli` and `apps/extension`                                                                                                                                                                                                                                       |
| `pnpm test:e2e`             | Builds the app and runs the Playwright smoke tests (first run: `pnpm --filter @hotaru/web exec playwright install chromium`)                                                                                                                                                                                                  |
| `pnpm build`                | Production build in `apps/web/build`, started with `node apps/web/build`                                                                                                                                                                                                                                                      |
| `pnpm db:generate`          | After changing `packages/core/src/db/schema.ts`: writes a SQL migration and embeds it in `migrations.gen.ts`                                                                                                                                                                                                                  |
| `pnpm db:seed`              | Fills the development database with a dev user (`dev` / `hotaru-dev-password`), three sources and sample items ([data model](docs/architecture/data-model.md))                                                                                                                                                                |
| `pnpm user`                 | Admin CLI: create, suspend and delete users, set passwords, create API tokens ([auth](docs/auth.md), [accounts](docs/accounts.md))                                                                                                                                                                                            |
| `pnpm feeds`                | Feed fetcher CLI: check the feeds of an OPML file, or refresh the sources in the database ([feeds](docs/feeds.md))                                                                                                                                                                                                            |
| `pnpm hotaru`               | The `hotaru` client CLI from the sources; `pnpm build:cli` bundles it as an npm package ([cli](docs/cli.md))                                                                                                                                                                                                                  |
| `pnpm build:extension`      | The browser extension for Chrome and Firefox in `apps/extension/.output` ([extension](docs/extension.md))                                                                                                                                                                                                                     |

**Pushes to `master`, `main` and `production` are refused** by a pre-push hook ([`.husky/pre-push`](.husky/pre-push)): changes reach them through pull requests only, from people and agents alike. `pnpm install` turns the hook on through Husky (the `prepare` script), so every clone has it. It also refuses deleting those branches. In Docker and CI, where Husky isn't installed or there is no `.git`, `prepare` does nothing. The hook guards this clone only; `git push --no-verify` skips it.

Migrations run when the server starts. CI (`.github/workflows/ci.yml`) runs lint, type checks, unit tests, the build, the Playwright tests and a Docker image test (health, data across restarts, backup and restore) on every pull request and on every push to `master`.

Playwright specs (`apps/web/e2e/*.e2e.ts`) import `test` and `expect` from `./test.ts`, not from `@playwright/test`: it holds a test back until the page is hydrated and its client navigation has loaded. On CI a failed test runs once more; one that then passes is flaky, and the Playwright job lists it under “Flaky tests” in its log and on the run’s summary page. Locally there is no retry.

The interface follows one design system: tokens, components and the app shell are described in [apps/web/DESIGN.md](apps/web/DESIGN.md), and every component is on the `/design` page of a running app.

### Workspace

| Package          | Contents                                                                                                                                                                                                    |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/web`       | SvelteKit app: UI, API, health check. Starts the core runtime in `src/hooks.server.ts`.                                                                                                                     |
| `packages/core`  | Database (Drizzle + SQLite), and later the domain services and the durable pipeline. No SvelteKit imports.                                                                                                  |
| `packages/sdk`   | Wire types (zod), the capability list and the typed client every client uses, the web app too ([docs/api.md](docs/api.md))                                                                                  |
| `apps/cli`       | The `hotaru` command: stream, search, stars, labels, the agent and live updates, with `--json` everywhere ([docs/cli.md](docs/cli.md)). `hotaru mcp` serves local agents ([docs/agents.md](docs/agents.md)) |
| `apps/extension` | The browser extension for Chrome and Firefox: finds a page's feeds and follows them ([docs/extension.md](docs/extension.md))                                                                                |

Native or heavy modules that `core` uses (`better-sqlite3`, `drizzle-orm`) must also be listed in `apps/web`'s `dependencies`. adapter-node bundles everything else into the server build.

## Contributor License Agreement

Hotaru is licensed under the [GNU AGPL 3.0 or later](LICENSE). The maintainer, Stefan Imhoff, wants to keep the option to offer Hotaru under other terms too, for example as a paid hosted service or under a different license. So every contribution needs this agreement. By opening a pull request, you confirm the following for everything you submit in it:

1. **It's yours to give.** You wrote it, or you have the right to submit it under these terms. If your employer has rights to your work, they have agreed.
2. **AGPL for everyone.** You license your contribution under the GNU AGPL 3.0 or later, like the rest of Hotaru.
3. **Relicensing for the maintainer.** You also grant Stefan Imhoff a perpetual, worldwide, non-exclusive, royalty-free and irrevocable license to use, copy, modify, distribute and sublicense your contribution, and to license it under any other terms, including proprietary ones.
4. **You keep your copyright.** This is a license, not a transfer. You can still use your own contribution however you like.
5. **No warranty.** You give the contribution as is.

The pull request template asks you to confirm this with a checkbox. A pull request without it can't be merged.

## Name and artwork

The code is AGPL, but the name "Hotaru" and the artwork are not: see [TRADEMARKS.md](TRADEMARKS.md). A fork needs a name and icons of its own.
