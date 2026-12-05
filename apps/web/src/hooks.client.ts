import type { ClientInit } from '@sveltejs/kit/hooks';

/**
 * How long SvelteKit's check for a new version (SI-581) may wait for `/_app/version.json`. It
 * answers in milliseconds. SvelteKit's request has no timeout and the next check waits for it,
 * so one request that never came back stopped every later check in the tab: no Reload prompt
 * after a deploy, and no poll (SI-593). Aborted, it counts as "no new version", and the next
 * check (focus, the poll, a failed navigation) asks again.
 */
const VERSION_CHECK_TIMEOUT = 5000;

export const init: ClientInit = () => {
	const fetch = window.fetch;
	window.fetch = (input, init) =>
		typeof input === 'string' && input.endsWith('/_app/version.json') && !init?.signal
			? fetch(input, { ...init, signal: AbortSignal.timeout(VERSION_CHECK_TIMEOUT) })
			: fetch(input, init);
};
