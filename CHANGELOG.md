# Changelog

All notable changes to Hotaru are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/). One version number covers the app, the CLI and the browser extension.

## [Unreleased]

### Added

- **Stream:** the tag, keyword or topic, order and score bounds are remembered per device, so the stream opens with the last ones chosen there. A filter in the address still wins.

### Fixed

- **Reload prompt:** a check for a new version that never got an answer no longer stops the open page from offering a deployed version; it gives up after five seconds and asks again on the next check.

## [0.1.0] - 2026-12-04

The first public release.

### Added

- **Sources:** RSS and Atom feeds, YouTube channels, OPML import and export, and adaptive polling that learns how often each source posts.
- **AI pipeline:** a durable task per batch (Pi Durable) that extracts each item's text, gates out filler, scores **Signal, Facts and Hype**, picks keywords and topics, and writes a short summary. A restart resumes where it stopped without paying for a call twice.
- **Stream:** For you ranking from your keywords, source weights, scores and freshness, with the reason on each card; filters, search, stars, tags, labels and a masonry view.
- **Stories:** dedupe across sources, a timeline per story, followed stories, and claim checks that compare an item's claims with the rest of its story.
- **Your own checks:** questions such as "Is this sponsored?" asked of every new item and shown as icons on the cards.
- **Feedback:** votes and labels feed a daily taste review that nudges keyword and source weights; every change can be undone.
- **Agent chat:** a durable chat next to the stream with tools that search items and change keywords, sources and filters, and views (card lists, tables, charts) it builds from a checked spec.
- **Filters and rules:** mute words and filter rules before the AI reads an item, and rules that mark, star or forward new items to Raindrop.io, Readwise Reader and MyMind.
- **Costs:** every model call recorded with its cost, and a hard monthly AI budget per user.
- **Stats:** dead and hibernating sources, reading habits, fetch health and AI spend.
- **Accounts:** built-in users, invite links or open registration with email confirmation, API tokens with scopes, and each user's own OpenRouter key.
- **Clients:** a REST API with an OpenAPI document; a typed client in the repo (`packages/sdk`) that every client uses; a CLI and terminal UI with an MCP server for local agents (`@kogakure/hotaru`), and a browser extension for Chrome and Firefox that finds the feeds on a page and follows them.
- **Self-hosting:** one Docker container with SQLite on a volume, Docker Compose files, Litestream backups, a health endpoint, and a reload prompt when a new version is deployed.
- **Website:** [hotaru.rocks](https://hotaru.rocks) with the docs and the changelog.

[Unreleased]: https://github.com/kogakure/hotaru/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/kogakure/hotaru/releases/tag/v0.1.0
