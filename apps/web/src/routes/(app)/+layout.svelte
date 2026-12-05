<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import { afterNavigate, beforeNavigate, goto } from '$app/navigation';
	import { page } from '$app/state';
	import { syncBadge } from '#lib/notifications/badge.ts';
	import { AGENT_COOKIE } from '#lib/agent/agent.ts';
	import { setChecks } from '#lib/checks/context.ts';
	import ChatPanel from '#lib/agent/ChatPanel.svelte';
	import { quotes } from '#lib/agent/quote.svelte.ts';
	import { remember, restore } from '#lib/scroll-place.ts';
	import AppShell from '#lib/components/shell/AppShell.svelte';
	import { RAIL_COOKIE } from '#lib/components/shell/rail.ts';
	import { setDateSettings, TIME_ZONE_COOKIE } from '#lib/date-settings.ts';
	import type { LayoutProps } from './$types';

	let { data, children }: LayoutProps = $props();

	// The server knows the browser's time zone only from the cookie. Without it (the first visit,
	// or after travelling), the page renders in the server's zone and switches after hydration.
	let browserZone = $state<string | null>(null);
	onMount(() => {
		const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
		document.cookie = `${TIME_ZONE_COOKIE}=${encodeURIComponent(zone)}; path=/; max-age=31536000; samesite=lax`;
		browserZone = zone;
	});

	// The agent panel (SI-547): open or closed per device, in a cookie the server reads too.
	let agentOpen = $state(untrack(() => data.agentOpen));
	function toggleAgent() {
		agentOpen = !agentOpen;
		document.cookie = agentOpen
			? `${AGENT_COOKIE}=open; path=/; max-age=31536000; samesite=lax`
			: `${AGENT_COOKIE}=; path=/; max-age=0; samesite=lax`;
	}

	// The rail on tablets and desktops: full or collapsed to its icons, per device, in a cookie.
	let railCollapsed = $state(untrack(() => data.railCollapsed));
	function toggleRail() {
		railCollapsed = !railCollapsed;
		document.cookie = railCollapsed
			? `${RAIL_COOKIE}=collapsed; path=/; max-age=31536000; samesite=lax`
			: `${RAIL_COOKIE}=; path=/; max-age=0; samesite=lax`;
	}

	// An item sent to the chat (SI-550) opens the panel.
	let seenRequests = quotes.requests;
	$effect(() => {
		if (quotes.requests === seenRequests) return;
		seenRequests = quotes.requests;
		if (!untrack(() => agentOpen)) toggleAgent();
	});

	// Back on a page from another one, the reader is where they left it; the same link again (tapping
	// Stream on the stream) still goes to the top. A page that is hidden may not come back without a
	// reload (a phone discards apps in the background), so its place is kept then too. The reader
	// over the stream keeps the stream's place when it opens: under it, the page has no scrollbar,
	// so the cards are laid out wider than they will be.
	beforeNavigate(({ from }) => {
		if (from && !page.state.readerId) remember(from.url);
	});
	afterNavigate(({ from, to }) => {
		if (to && !to.url.hash && from?.url.href !== to.url.href) void restore(to.url);
	});
	onMount(() => {
		const hide = () => {
			if (document.visibilityState === 'hidden' && !page.state.readerId) remember(page.url);
		};
		document.addEventListener('visibilitychange', hide);
		return () => document.removeEventListener('visibilitychange', hide);
	});

	// The app badge (SI-583): the unread count on the icon, while the page is open.
	$effect(() => syncBadge(data.badge));

	// The browser looks for a new service worker by itself only now and then. The worker is what
	// shows push notifications (SI-583), so look when the app comes back into view, at most once a
	// minute: a phone's app stays open for days.
	onMount(() => {
		let last = 0;
		const check = () => {
			if (document.visibilityState !== 'visible' || Date.now() - last < 60_000) return;
			last = Date.now();
			void navigator.serviceWorker
				?.getRegistration()
				.then((registration) => registration?.update())
				.catch(() => {});
		};
		check();
		document.addEventListener('visibilitychange', check);
		return () => document.removeEventListener('visibilitychange', check);
	});

	// A tapped notification asks an open page that isn't the worker's to go to the item.
	onMount(() => {
		const onMessage = (event: MessageEvent) => {
			const message = event.data as { type?: unknown; url?: unknown } | null;
			if (
				message?.type === 'hotaru:navigate' &&
				typeof message.url === 'string' &&
				message.url.startsWith('/') &&
				!message.url.startsWith('//')
			)
				// eslint-disable-next-line svelte/no-navigation-without-resolve -- a path of this app, from its own service worker
				void goto(message.url);
		};
		navigator.serviceWorker?.addEventListener('message', onMessage);
		return () => navigator.serviceWorker?.removeEventListener('message', onMessage);
	});

	const dates = $derived({ ...data.dates, timeZone: browserZone ?? data.dates.timeZone });
	setDateSettings(() => dates);
	setChecks(() => data.checks);
</script>

{#snippet agentPanel()}
	<ChatPanel onclose={toggleAgent} />
{/snippet}

<AppShell
	userName={data.user.username ?? data.user.name}
	agent={agentOpen ? agentPanel : undefined}
	{agentOpen}
	onAgentToggle={toggleAgent}
	{railCollapsed}
	onRailToggle={toggleRail}
>
	{@render children()}
</AppShell>
