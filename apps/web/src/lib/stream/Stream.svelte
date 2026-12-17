<!--
	@component
	The chronological stream: cards newest first, more loaded as the reader nears the end,
	read state on open or on scroll, a "new items" pill fed by server-sent events, keyboard
	navigation, and the reader view over the stream (shallow routing keeps the scroll position).
	The cards stand in one column or, by this device's choice, in a grid across the full width, or
	as a masonry wall of images (SI-552). A topic (the AI's group of keywords) filters like a keyword.
	The header with the filters stays under the band while the stream scrolls. Unread and All can
	be sorted and filtered by the scores (SI-541).
-->
<script lang="ts">
	import { afterNavigate, goto, pushState, replaceState } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { page } from '$app/state';
	import type { Check, ItemResponse, ScoreFilter, StreamSort } from '@hotaru/sdk';
	import {
		ChevronDown,
		ArrowLeft,
		ArrowUp,
		CheckCheck,
		LayoutDashboard,
		LayoutGrid,
		LayoutList,
		Pin,
		RefreshCw,
		X
	} from '@lucide/svelte';
	import { onMount, tick } from 'svelte';
	import Masonry from './Masonry.svelte';
	import TopicMenu from './TopicMenu.svelte';
	import { checks as checkContext } from '#lib/checks/context.ts';
	import Button from '#lib/components/ui/Button.svelte';
	import Dialog from '#lib/components/ui/Dialog.svelte';
	import { Pull } from '#lib/gestures/pull.svelte.ts';
	import PullIndicator from '#lib/gestures/PullIndicator.svelte';
	import { preferences, type StreamLayout } from '#lib/preferences.svelte.ts';
	import { sendToChat } from '#lib/agent/quote.svelte.ts';
	import { usePageShortcuts } from '#lib/shortcuts.svelte.ts';
	import Reader from './Reader.svelte';
	import { placeHooks, remember } from '#lib/scroll-place.ts';
	import SaveToRaindrop from './SaveToRaindrop.svelte';
	import StreamCard from './StreamCard.svelte';
	import { api, gateNote, StreamState, type StreamInit, type StreamTag } from './stream.svelte.ts';
	import { filtersOf, loadFilters, saveFilters } from './filters.ts';

	type Props = {
		init: StreamInit;
		/** The user's tags, to filter the stream by. */
		tags: StreamTag[];
		markReadOn: 'open' | 'scroll';
		hasSources: boolean;
		/** The user's gate threshold, for why an item was filtered out (SI-539). */
		gateThreshold: number;
	};

	let { init, tags, markReadOn, hasSources, gateThreshold }: Props = $props();

	// The page remounts this component when the filter changes, so init is read once.
	// svelte-ignore state_referenced_locally
	const s = new StreamState(init);
	const starredView = s.view === 'starred';
	const filteredView = s.view === 'filtered';
	/**
	 * Starred and Filtered are lists of their own: every item of theirs, without a tag filter,
	 * "mark all as read" or the "new items" pill.
	 */
	const listView = starredView || filteredView;

	/** The item j/k is on, or -1 before the first key press. */
	let selected = $state(-1);
	let list = $state<HTMLElement>();
	/**
	 * The masonry wall is built in the browser: the server can't know this device's layout, and
	 * its columns depend on the width. Until then, the list stays hidden under it (app.html).
	 */
	let mounted = $state(false);
	onMount(() => (mounted = true));
	const masonry = $derived(mounted && preferences.streamLayout === 'masonry');
	let confirmAll = $state(false);
	/** The sticky header: cards scrolled to (j/k) stop below it, and pass under it when read. */
	let head = $state<HTMLElement>();
	let headHeight = $state(0);
	/** On a phone the title scrolls away and only the controls stay: this much goes under the band. */
	let titleHeight = $state(0);
	/** Where the sticky header ends on screen once it sticks, in px from the top of the window. */
	let stuckBottom = $state<number>();

	/** The header's sticky offset (it differs by screen size) plus its height. */
	const headBottom = () =>
		head ? parseFloat(getComputedStyle(head).top) + head.offsetHeight : undefined;

	$effect(() => {
		void headHeight;
		void titleHeight;
		stuckBottom = headBottom();
	});
	let raindrop = $state<ReturnType<typeof SaveToRaindrop>>();
	/** Without a Raindrop connection there is no save button, and B does nothing. */
	const raindropConnected = $derived(Boolean(page.data.raindropConnected));

	/** Saves an item to Raindrop (SI-531). Shift (click or B) asks for the collection and tags. */
	function saveItem(index: number, ask = false) {
		const item = s.items[index];
		if (!item || !raindrop || !raindropConnected) return false;
		return raindrop.save(item, { ask });
	}

	const itemHref = (id: string) => resolve('/(app)/items/[id]', { id });

	// Reader over the stream -------------------------------------------------------------

	const readerId = $derived(page.state.readerId);
	const readerIndex = $derived(readerId ? s.items.findIndex((i) => i.itemId === readerId) : -1);
	const readerPreview = $derived(readerIndex >= 0 ? s.items[readerIndex] : undefined);
	let readerItem = $state<ItemResponse | null>(null);
	let readerError = $state<string | null>(null);
	let readerLayer = $state<HTMLElement>();
	let reader = $state<ReturnType<typeof Reader>>();

	$effect(() => {
		const id = readerId;
		readerItem = null;
		readerError = null;
		if (!id) return;
		let current = true;
		s.markOpened(id);
		api
			.item(id)
			.then((item) => current && (readerItem = item))
			.catch(() => current && (readerError = 'Couldn’t load this item. Try again.'));
		readerLayer?.scrollTo({ top: 0 });
		return () => {
			current = false;
		};
	});

	// The page underneath must not scroll while the reader is open.
	$effect(() => {
		if (!readerId) return;
		document.documentElement.classList.add('reader-open');
		return () => document.documentElement.classList.remove('reader-open');
	});

	// The stream underneath goes inert, so focus moves into the reader: the keyboard scrolls
	// the article, and screen readers start there.
	$effect(() => {
		if (readerId && readerLayer) readerLayer.focus({ preventScroll: true });
	});

	function openReader(index: number, event?: MouseEvent) {
		// A modified click (new tab, new window) keeps the browser's own behavior.
		if (event && (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0)) return;
		event?.preventDefault();
		const item = s.items[index];
		if (!item) return;
		selected = index;
		if (readerId) replaceState(itemHref(item.itemId), { readerId: item.itemId });
		else {
			// The reader's address isn't a navigation: keep the stream's place in case the app reloads.
			remember(page.url);
			pushState(itemHref(item.itemId), { readerId: item.itemId });
		}
	}

	async function closeReader() {
		if (!readerId) return;
		history.back();
		await tick();
		focusCard(selected, false);
	}

	function openOriginal(index: number) {
		const item = s.items[index];
		if (!item?.url) return;
		s.markOpened(item.itemId);
		window.open(item.url, '_blank', 'noopener,noreferrer');
	}

	// Selection (j/k) --------------------------------------------------------------------

	const cardAt = (index: number) =>
		list?.querySelector<HTMLElement>(`[data-item-id="${s.items[index]?.itemId}"]`);

	function focusCard(index: number, scroll = true) {
		const card = cardAt(index);
		if (!card) return;
		if (scroll) {
			const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
			card.scrollIntoView({ block: 'start', behavior: reduced ? 'auto' : 'smooth' });
		}
		card.focus({ preventScroll: true });
	}

	/** The first card below the sticky header: where j starts after the reader scrolled. */
	function firstVisible() {
		const band = head?.getBoundingClientRect().bottom ?? 0;
		const index = s.items.findIndex((item) => {
			const box = list?.querySelector(`[data-item-id="${item.itemId}"]`)?.getBoundingClientRect();
			return box && box.bottom > band + 8;
		});
		return Math.max(0, index);
	}

	function isOnScreen(index: number) {
		const box = cardAt(index)?.getBoundingClientRect();
		return Boolean(box && box.bottom > 0 && box.top < window.innerHeight);
	}

	function move(step: 1 | -1) {
		if (!s.items.length) return;
		let next: number;
		if (selected < 0 || (!readerId && !isOnScreen(selected))) {
			next = firstVisible();
			if (step === 1 && selected >= 0 && next <= selected) next = selected + 1;
		} else {
			next = selected + step;
		}
		next = Math.min(s.items.length - 1, Math.max(0, next));
		// Moving down past an item counts as reading past it, when the reader chose that.
		if (step === 1 && markReadOn === 'scroll' && selected >= 0 && next !== selected) {
			const passed = s.items[selected];
			if (passed) s.markRead(passed.itemId);
		}
		selected = next;
		if (s.items.length - next < 6) void s.loadMore();
		if (readerId) openReader(next);
		else focusCard(next);
	}

	const current = () => (readerIndex >= 0 ? readerIndex : selected);

	const layouts = [
		{ value: 'list', label: 'List', icon: LayoutList },
		{ value: 'grid', label: 'Grid', icon: LayoutGrid },
		{ value: 'masonry', label: 'Masonry', icon: LayoutDashboard }
	] as const;

	/** The layout after this one, for `g`: list, grid, masonry, list. */
	const nextLayout = (layout: StreamLayout): StreamLayout =>
		layout === 'list' ? 'grid' : layout === 'grid' ? 'masonry' : 'list';

	/** Switches between the list, the grid and the masonry, keeping the selected card in view. */
	async function setLayout(layout: StreamLayout) {
		if (preferences.streamLayout === layout) return;
		preferences.streamLayout = layout;
		// The root layout's effect puts it on <html>; scroll once the new layout is in place.
		await tick();
		if (selected >= 0 && !readerId) cardAt(selected)?.scrollIntoView({ block: 'start' });
	}

	usePageShortcuts(() => [
		{ key: 'j', label: 'Next item', run: () => move(1) },
		{ key: 'k', label: 'Previous item', run: () => move(-1) },
		{
			key: 'o',
			label: 'Open in the reader',
			run: () => {
				if (readerId || current() < 0) return false;
				openReader(current());
			}
		},
		{
			key: 'Enter',
			label: 'Open in the reader',
			run: (event) => {
				// Enter on a focused link or button does what it always does.
				if (event.target instanceof HTMLElement && event.target.closest('a, button')) return false;
				if (readerId || current() < 0) return false;
				openReader(current());
			}
		},
		{ key: 'v', label: 'Open the original', run: () => openOriginal(current()) },
		{
			key: 'f',
			label: 'Load the full article (in the reader)',
			run: () => (readerId && reader ? reader.loadFullArticle() : false)
		},
		{
			key: 's',
			label: 'Star',
			run: () => {
				const item = s.items[current()];
				if (item) void s.toggleStar(item.itemId);
			}
		},
		{
			key: '+',
			label: 'More of this',
			run: () => {
				const item = s.items[current()];
				if (item) void s.vote(item.itemId, 1);
			}
		},
		{
			key: '-',
			label: 'Less of this',
			run: () => {
				const item = s.items[current()];
				if (item) void s.vote(item.itemId, -1);
			}
		},
		{ key: 'b', label: 'Save to Raindrop', run: () => saveItem(current()) },
		{
			key: 'c',
			label: 'Send to the agent chat',
			run: () => {
				const item = s.items[current()];
				if (!item) return false;
				sendToChat(item);
			}
		},
		{
			key: 'B',
			label: 'Save to Raindrop, choosing collection and tags',
			run: () => saveItem(current(), true)
		},
		{
			key: 'm',
			label: 'Mark as read or unread',
			run: () => {
				const item = s.items[current()];
				if (item) void s.toggleRead(item.itemId);
			}
		},
		{
			key: 'A',
			label: 'Mark all as read',
			run: () => {
				if (s.unreadCount && !listView) confirmAll = true;
			}
		},
		{ key: 'r', label: 'Load new items', run: () => void showNew() },
		{
			key: 'g',
			label: 'Switch between list, grid and masonry',
			run: () => {
				if (readerId) return false;
				void setLayout(nextLayout(preferences.streamLayout));
			}
		},
		{
			key: 'Escape',
			label: 'Close the reader',
			run: () => {
				if (!readerId) return false;
				void closeReader();
			}
		}
	]);

	// Loading, reading by scrolling, live updates -----------------------------------------

	async function showNew() {
		await s.reload();
		selected = -1;
		window.scrollTo({ top: 0 });
	}

	/** Marks everything in view read, then starts over, so Unread shows only what is left. */
	async function markAllAndReload() {
		confirmAll = false;
		if (await s.markAllRead()) await showNew();
	}

	// Pull to refresh (touch) ------------------------------------------------------------

	/** Shown on the indicator after a pull couldn't load the stream. */
	let pullNote = $state<string | null>(null);

	/**
	 * Starts over from the newest item: new items come in, and in Unread the items read since the
	 * page loaded are gone.
	 */
	async function refresh() {
		await showNew();
		if (!s.error) return;
		pullNote = 'Couldn’t refresh. Try again';
		await new Promise((done) => setTimeout(done, 900));
		pullNote = null;
	}

	const streamPull = new Pull({
		enabled: () => !readerId,
		onpull: refresh
	});
	$effect(() => streamPull.listen(window));

	const streamPullLabel = $derived(
		pullNote ??
			(streamPull.busy ? 'Refreshing…' : `${streamPull.armed ? 'Release' : 'Pull'} to refresh`)
	);

	// Pull to return: at the top of the article, a pull goes back to the stream.
	const readerPull = new Pull({ scroller: () => readerLayer, onpull: () => closeReader() });
	$effect(() => {
		if (readerLayer) return readerPull.listen(readerLayer);
	});

	/**
	 * Loads the next page well before the reader reaches the end, and keeps loading while the end
	 * stays near: a page of masonry tiles (SI-552) can be too short to push it out of reach, and
	 * the observer only speaks up when that changes.
	 */
	function sentinel(node: HTMLElement) {
		let near = false;
		let filling = false;
		const nextFrame = () => new Promise((done) => requestAnimationFrame(() => done(undefined)));
		async function fill() {
			if (filling) return;
			filling = true;
			try {
				while (near && !s.done && !s.error) {
					const before = s.items.length;
					await s.loadMore();
					if (s.items.length === before) break;
					// Let the new items lay out and the observer report where the end is now.
					await tick();
					await nextFrame();
					await nextFrame();
				}
			} finally {
				filling = false;
			}
		}
		const observer = new IntersectionObserver(
			(entries) => {
				near = entries.at(-1)?.isIntersecting ?? false;
				if (near) void fill();
			},
			{ rootMargin: '0px 0px 1600px 0px' }
		);
		observer.observe(node);
		return {
			destroy: () => {
				near = false;
				observer.disconnect();
			}
		};
	}

	/**
	 * With "mark as read on scroll", a card counts as read once it has gone under the sticky
	 * header below the band. One observer watches every card; a fast scroll can report several
	 * changes per card at once, so every entry is looked at, not just the first.
	 */
	let readObserver: IntersectionObserver | undefined;

	function readObserverInstance() {
		if (readObserver) return readObserver;
		const band =
			headBottom() ?? document.querySelector('.band')?.getBoundingClientRect().height ?? 64;
		readObserver = new IntersectionObserver(
			(entries) => {
				// Coming back to a place jumps past cards the reader hasn't seen yet.
				if (placeHooks.restoring) return;
				for (const entry of entries) {
					const top = entry.rootBounds?.top ?? band;
					if (entry.isIntersecting || entry.boundingClientRect.bottom > top + 1) continue;
					const itemId = (entry.target as HTMLElement).dataset.readId;
					if (itemId) s.markRead(itemId);
				}
			},
			{ rootMargin: `-${Math.round(band)}px 0px 0px 0px` }
		);
		return readObserver;
	}

	function readOnScroll(node: HTMLElement, itemId: string) {
		if (markReadOn !== 'scroll') return;
		node.dataset.readId = itemId;
		const observer = readObserverInstance();
		observer.observe(node);
		return { destroy: () => observer.unobserve(node) };
	}

	onMount(() => {
		// Coming back to a place further down than the first page loads the pages up to it.
		const more = async () => {
			while (s.loading) await new Promise((done) => setTimeout(done, 50));
			const before = s.items.length;
			await s.loadMore();
			return s.items.length > before;
		};
		placeHooks.more = more;
		const check = () => void s.checkNew();
		const events = new AbortController();
		// onOpen: after a reconnect (a sleeping iPad, a server restart), events may have been missed.
		void api.events({ on: { items: check }, onOpen: check, signal: events.signal });

		const visibility = () => {
			if (document.visibilityState === 'visible') check();
			else s.flushOnExit();
		};
		document.addEventListener('visibilitychange', visibility);
		const leave = () => s.flushOnExit();
		window.addEventListener('pagehide', leave);

		return () => {
			if (placeHooks.more === more) placeHooks.more = undefined;
			readObserver?.disconnect();
			events.abort();
			document.removeEventListener('visibilitychange', visibility);
			window.removeEventListener('pagehide', leave);
			void s.flush();
		};
	});

	// Filters ---------------------------------------------------------------------------

	/** The score bounds (SI-541), in the order of their query parameters. */
	const BOUNDS = ['minSignal', 'minFacts', 'maxHype'] as const;
	/** A check's bounds (SI-567), with `check` naming it. */
	const CHECK_BOUNDS = ['checkMin', 'checkMax', 'checkChoice'] as const;

	/** The order and score bounds of a link: by default the current ones (SI-541). */
	interface Order {
		sort: StreamSort;
		scores: ScoreFilter;
	}

	/**
	 * The stream's address for a view, a tag, an order, a keyword (SI-537) and a topic (SI-552).
	 * Starred and Filtered show every item of theirs, newest first, so no tag, keyword or order.
	 */
	function streamHref(
		view: StreamInit['view'],
		tagId = s.tag?.id,
		order: Order = { sort: s.sort, scores: s.scores },
		keywordId = s.keyword?.id,
		topicId = s.topic?.id
	) {
		// eslint-disable-next-line svelte/prefer-svelte-reactivity -- built and read at once
		const query = new URLSearchParams();
		if (view !== 'unread') query.set('show', view);
		if (view !== 'starred' && view !== 'filtered') {
			if (tagId) query.set('tag', tagId);
			if (keywordId) query.set('keyword', keywordId);
			if (topicId) query.set('topic', topicId);
			if (order.sort !== 'newest') query.set('sort', order.sort);
			for (const key of BOUNDS) {
				const value = order.scores[key];
				if (value !== undefined) query.set(key, String(value));
			}
			// One of the user's checks (SI-567): to sort by, and its bound.
			if (order.scores.check) query.set('check', order.scores.check);
			for (const key of CHECK_BOUNDS) {
				const value = order.scores[key];
				if (value !== undefined) query.set(key, String(value));
			}
		}
		return `${resolve('/(app)')}${query.size ? `?${query}` : ''}`;
	}

	// Sort and filter by score (SI-541) ------------------------------------------------------

	const sorts: { value: StreamSort; label: string; lede: string }[] = [
		{ value: 'newest', label: 'Newest', lede: 'newest first' },
		{ value: 'foryou', label: 'For you', lede: 'for you' },
		{ value: 'signal', label: 'Signal', lede: 'most Signal first' },
		{ value: 'facts', label: 'Facts', lede: 'most Facts first' },
		{ value: 'hype', label: 'Least hype', lede: 'least Hype first' }
	];

	const bounds = [
		{ key: 'minSignal', label: 'Signal at least', name: 'Signal', values: [0.25, 0.5, 0.75] },
		{ key: 'minFacts', label: 'Facts at least', name: 'Facts', values: [0.25, 0.5, 0.75] },
		{ key: 'maxHype', label: 'Hype at most', name: 'Hype', values: [0.75, 0.5, 0.25] }
	] as const;

	/** The order in words, "most Signal first"; a sort by a check names its end. */
	function sortLede(sort: StreamSort): string {
		return sorts.find((option) => option.value === sort)?.lede ?? checkSortLede ?? 'newest first';
	}

	const scorePercent = (value: number) => Math.round(value * 100);
	const boundText = (key: (typeof BOUNDS)[number], value: number) =>
		key === 'maxHype' ? `≤ ${scorePercent(value)}` : `${scorePercent(value)}+`;

	const sortHref = (sort: StreamSort) => streamHref(s.view, s.tag?.id, { sort, scores: s.scores });
	const boundHref = (key: (typeof BOUNDS)[number], value: number | undefined) =>
		streamHref(s.view, s.tag?.id, { sort: s.sort, scores: { ...s.scores, [key]: value } });

	// By the user's own checks (SI-567) ---------------------------------------------------------

	const allChecks = checkContext();
	/** The checks the menu offers: the ones turned on. */
	const menuChecks = $derived(allChecks().filter((check) => check.enabled));
	/** The check the stream is sorted or filtered by, if any. */
	const activeCheck = allChecks().find((check) => check.id === s.scores.check);

	/** A check's bounds: its low or high half, a yes or a no, or a choice's option. */
	function checkBounds(check: Check): { label: string; scores: ScoreFilter }[] {
		if (check.type === 'choice')
			return (check.options ?? []).map((option, i) => ({
				label: option,
				scores: { check: check.id, checkChoice: i }
			}));
		const split = check.type === 'yesno' ? [0.5, 0.5] : [0.35, 0.65];
		return [
			{ label: check.low ?? 'Low', scores: { check: check.id, checkMax: split[0] } },
			{ label: check.high ?? 'High', scores: { check: check.id, checkMin: split[1] } }
		];
	}

	/** The current order and score bounds, without any check. */
	const withoutCheck = (): ScoreFilter => {
		const rest = { ...s.scores };
		for (const key of ['check', ...CHECK_BOUNDS] as const) delete rest[key];
		return rest;
	};
	const sameCheckBound = (a: ScoreFilter, b: ScoreFilter) =>
		a.check === b.check &&
		a.checkMin === b.checkMin &&
		a.checkMax === b.checkMax &&
		a.checkChoice === b.checkChoice;
	const checkBoundActive = (check: Check) =>
		s.scores.check === check.id && CHECK_BOUNDS.some((key) => s.scores[key] !== undefined);

	/** A check's bound, keeping the sort only when it sorts by that same check. */
	const checkBoundHref = (check: Check, scores: ScoreFilter | null) =>
		streamHref(s.view, s.tag?.id, {
			sort: isCheckSort(s.sort) && s.scores.check !== check.id ? 'newest' : s.sort,
			scores: {
				...withoutCheck(),
				...(scores ??
					(isCheckSort(s.sort) && s.scores.check === check.id ? { check: check.id } : {}))
			}
		});
	const checkSortHref = (check: Check, sort: 'check_high' | 'check_low') =>
		streamHref(s.view, s.tag?.id, {
			sort,
			scores: s.scores.check === check.id ? s.scores : { ...withoutCheck(), check: check.id }
		});

	const isCheckSort = (sort: StreamSort) => sort === 'check_high' || sort === 'check_low';

	/** "Politics: Left", "Sponsored: No", "Camp: Optimists". */
	const checkBoundText = (() => {
		if (!activeCheck || !checkBoundActive(activeCheck)) return null;
		const bound = checkBounds(activeCheck).find((b) => sameCheckBound(b.scores, s.scores));
		return bound ? `${activeCheck.name}: ${bound.label}` : activeCheck.name;
	})();

	/** "most “Right” first" for a sort by a check. */
	const checkSortLede = (() => {
		if (!activeCheck || !isCheckSort(s.sort)) return null;
		const end = s.sort === 'check_high' ? activeCheck.high : activeCheck.low;
		return `${activeCheck.name}: most “${end}” first`;
	})();

	const hasBounds =
		BOUNDS.some((key) => s.scores[key] !== undefined) ||
		(activeCheck !== undefined && checkBoundActive(activeCheck));
	const ordered = !listView && (s.sort !== 'newest' || hasBounds);
	/** The current view, newest first, with no score bounds. */
	const unorderedHref = streamHref(s.view, s.tag?.id, { sort: 'newest', scores: {} });

	/** "most Signal first · Signal 50+ · Hype ≤ 25", for the empty state. */
	const orderNote = [
		...(s.sort === 'newest' ? [] : [sortLede(s.sort)]),
		...bounds.flatMap((bound) => {
			const value = s.scores[bound.key];
			return value === undefined ? [] : [`${bound.name} ${boundText(bound.key, value)}`];
		}),
		...(checkBoundText ? [checkBoundText] : [])
	].join(' · ');

	/** The menu's button reads as the order in force: "Newest first", "Most Signal first · Hype ≤ 50". */
	const orderLabel = (() => {
		const text = [sortLede(s.sort), ...orderNote.split(' · ')]
			.filter((part, i, parts) => part && parts.indexOf(part) === i)
			.join(' · ');
		return text[0]!.toUpperCase() + text.slice(1);
	})();

	let scoreMenu = $state<HTMLDetailsElement>();

	/** The menu closes on a click outside it and on Escape, like a native one. */
	$effect(() => {
		const menu = scoreMenu;
		if (!menu) return;
		const outside = (event: PointerEvent) => {
			if (menu.open && !menu.contains(event.target as Node)) menu.open = false;
		};
		const escape = (event: KeyboardEvent) => {
			if (event.key !== 'Escape' || !menu.open) return;
			event.stopPropagation();
			menu.open = false;
			menu.querySelector('summary')?.focus();
		};
		document.addEventListener('pointerdown', outside);
		menu.addEventListener('keydown', escape);
		return () => {
			document.removeEventListener('pointerdown', outside);
			menu.removeEventListener('keydown', escape);
		};
	});

	const unreadHref = streamHref('unread');
	const showAllHref = streamHref('all');
	const starredHref = streamHref('starred');
	const filteredHref = streamHref('filtered');
	/** The current view without the tag filter. */
	const everySourceHref = streamHref(s.view, '');

	function chooseTag(event: Event & { currentTarget: HTMLSelectElement }) {
		// eslint-disable-next-line svelte/no-navigation-without-resolve -- resolved in streamHref
		void goto(streamHref(s.view, event.currentTarget.value));
	}

	const tagName = s.tag ? `“${s.tag.name}”` : '';
	const keywordName = s.keyword ? `“${s.keyword.name}”` : '';
	/** The current view without the keyword filter. */
	const everyKeywordHref = streamHref(s.view, s.tag?.id, { sort: s.sort, scores: s.scores }, '');
	const topicName = s.topic ? `“${s.topic.name}”` : '';
	/** The current view without the topic filter. */
	const everyTopicHref = streamHref(
		s.view,
		s.tag?.id,
		{ sort: s.sort, scores: s.scores },
		s.keyword?.id,
		''
	);
	/** The current view with a topic or a keyword from the topic menu, instead of either. */
	const topicHref = ({ topic, keyword }: { topic?: string; keyword?: string }) =>
		streamHref(s.view, s.tag?.id, { sort: s.sort, scores: s.scores }, keyword ?? '', topic ?? '');

	// This device's last filters (filters.ts). Arriving at the stream from elsewhere (opening the
	// app, a reload, the nav) with no filter in the address brings them back; a filter in the
	// address wins. Every filter change on the stream, clearing one too, is kept.
	afterNavigate(({ from }) => {
		if (listView) return;
		// Starred and Filtered drop the filters from their links, so leaving them brings them back.
		const fromList = ['starred', 'filtered'].includes(from?.url.searchParams.get('show') ?? '');
		const fromStream = from?.route.id === page.route.id && !fromList;
		const stored = loadFilters();
		if (!fromStream && !filtersOf(page.url.searchParams).size && stored.size) {
			if (s.view !== 'unread') stored.set('show', s.view);
			// eslint-disable-next-line svelte/no-navigation-without-resolve -- resolved like streamHref
			void goto(`${resolve('/(app)')}?${stored}`, { replaceState: true });
			return;
		}
		// What the server accepted, so a topic or check that is gone drops out of storage.
		saveFilters(new URL(streamHref(s.view), page.url.origin).searchParams);
	});

	// Pin as view (docs/views.md): the stream's filters as a pinned view's card list, so a
	// filtered stream can be kept under Views without asking the agent. A check's sort or bound
	// has no place in a view yet.
	const pinnable = !listView && Boolean(s.tag || s.keyword || s.topic || ordered);
	const pinBlocked = activeCheck !== undefined;
	let pinning = $state(false);
	let pinProblem = $state('');

	/** "“Svelte” in “Tech”, most Signal first": the view's title, from the filters. */
	function pinTitle(): string {
		const where = [
			s.keyword ? `“${s.keyword.name}”` : '',
			s.topic ? `in “${s.topic.name}”` : '',
			s.tag ? `from “${s.tag.name}”` : ''
		]
			.filter(Boolean)
			.join(' ');
		const order = s.sort === 'newest' ? '' : sortLede(s.sort);
		const text = [where || 'Stream', order].filter(Boolean).join(', ');
		return text.length > 120 ? `${text.slice(0, 119)}…` : text;
	}

	async function pinAsView() {
		pinning = true;
		pinProblem = '';
		const pct = (value: number | undefined) =>
			value === undefined ? undefined : Math.round(value * 100);
		const title = pinTitle();
		try {
			const view = await api.saveView({
				title,
				blocks: [
					{
						type: 'card_list',
						about: s.keyword?.name,
						tag: s.tag?.name,
						topic: s.topic?.name,
						sort: s.sort as StreamSort,
						min_signal: pct(s.scores.minSignal),
						min_facts: pct(s.scores.minFacts),
						max_hype: pct(s.scores.maxHype),
						unread_only: s.view === 'unread' || undefined,
						limit: 20
					}
				]
			});
			await goto(resolve('/(app)/views/[id]', { id: view.id }));
		} catch {
			pinProblem = 'Couldn’t pin it. Try again.';
		} finally {
			pinning = false;
		}
	}

	const lede = $derived.by(() => {
		if (starredView) {
			return s.starredCount === 0
				? 'Nothing starred.'
				: `${s.starredCount.toLocaleString()} starred, most recent first`;
		}
		if (filteredView) {
			return s.filteredCount === 0
				? 'Nothing filtered out.'
				: `${s.filteredCount.toLocaleString()} filtered out by the gate, newest first`;
		}
		const where =
			(s.tag ? ` in ${tagName}` : '') +
			(s.keyword ? ` about ${keywordName}` : '') +
			(s.topic ? ` in ${topicName}` : '');
		return s.unreadCount === 0
			? `Nothing unread${where}`
			: `${s.unreadCount.toLocaleString()} unread${where}`;
	});
</script>

<div
	class="stream-page"
	inert={Boolean(readerId)}
	style:--stream-title-height="{titleHeight}px"
	style:--stream-sticky-bottom={stuckBottom === undefined ? undefined : `${stuckBottom}px`}
>
	<header class="head" bind:this={head} bind:clientHeight={headHeight}>
		<div class="page-head" bind:clientHeight={titleHeight}>
			<h1>Stream</h1>
			<div class="lede">
				<span>{lede}</span>
				{#if s.keyword && !listView}
					<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- resolved in streamHref -->
					<a class="keyword-filter" href={everyKeywordHref} title="Show every keyword">
						{s.keyword.name}<X aria-hidden="true" /><span class="visually-hidden">
							(remove the keyword filter)</span
						>
					</a>
				{/if}
				{#if s.topic && !listView}
					<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- resolved in streamHref -->
					<a class="keyword-filter" href={everyTopicHref} title="Show every topic">
						{s.topic.name}<X aria-hidden="true" /><span class="visually-hidden">
							(remove the topic filter)</span
						>
					</a>
				{/if}
				<!-- The order and score bounds (SI-541): it reads as the current order, and opens to change
				     it. In the lede, so the header's row of controls stays one row. -->
				{#if !listView}
					<span aria-hidden="true">·</span>
					<details class="score-menu" bind:this={scoreMenu}>
						<summary class={['score-toggle', { active: ordered }]} title="Sort and filter by score">
							{orderLabel}<ChevronDown aria-hidden="true" />
						</summary>
						<!-- eslint-disable svelte/no-navigation-without-resolve -- every link is resolved in streamHref -->
						<div class="score-panel">
							<nav class="score-row" aria-label="Sort by">
								<span class="score-row-label">Sort by</span>
								<span class="segmented">
									{#each sorts as sort (sort.value)}
										<a
											href={sortHref(sort.value)}
											aria-current={s.sort === sort.value ? 'page' : undefined}>{sort.label}</a
										>
									{/each}
								</span>
							</nav>
							{#each bounds as bound (bound.key)}
								<nav class="score-row" aria-label={bound.label}>
									<span class="score-row-label">{bound.label}</span>
									<span class="segmented">
										<a
											href={boundHref(bound.key, undefined)}
											aria-current={s.scores[bound.key] === undefined ? 'page' : undefined}>Any</a
										>
										{#each bound.values as value (value)}
											<a
												href={boundHref(bound.key, value)}
												aria-current={s.scores[bound.key] === value ? 'page' : undefined}
												>{boundText(bound.key, value)}</a
											>
										{/each}
									</span>
								</nav>
							{/each}
							{#each menuChecks as check (check.id)}
								<!-- One of the user's own checks (SI-567): a bound, and for a yes/no or a scale, a sort by
								     it. -->
								<nav class="score-row" aria-label="By your check {check.name}">
									<span class="score-row-label">{check.name}</span>
									<span class="segmented">
										<a
											href={checkBoundHref(check, null)}
											aria-current={checkBoundActive(check) ? undefined : 'page'}>Any</a
										>
										{#each checkBounds(check) as bound (bound.label)}
											<a
												href={checkBoundHref(check, bound.scores)}
												aria-current={sameCheckBound(bound.scores, s.scores) ? 'page' : undefined}
												>{bound.label}</a
											>
										{/each}
									</span>
									{#if check.type !== 'choice'}
										<span class="segmented">
											{#each [['check_high', check.high], ['check_low', check.low]] as const as [sort, end] (sort)}
												<a
													href={checkSortHref(check, sort)}
													aria-current={s.sort === sort && s.scores.check === check.id
														? 'page'
														: undefined}
													title="Sort by {check.name}, most “{end}” first">“{end}” first</a
												>
											{/each}
										</span>
									{/if}
								</nav>
							{/each}
							{#if s.sort === 'foryou'}
								<p class="score-note">
									For you ranks by your keywords, your sources’ weights, the scores and freshness.
									“Why?” on a card shows the parts. <a href={resolve('/(app)/settings/ranking')}
										>How much each part counts</a
									>
								</p>
							{/if}
							<p class="score-note">
								Scores run from 0 to 100. A bound leaves out items without scores: those with no
								text to judge, and new ones the gate hasn’t reached yet.
								{#if menuChecks.length}A check’s bound also leaves out items it doesn’t apply to.{/if}
								<a href={resolve('/(app)/settings/checks')}>Your checks</a>
							</p>
						</div>
						<!-- eslint-enable svelte/no-navigation-without-resolve -->
					</details>
				{/if}
				<!-- The AI's topics over the keywords (SI-552): pick a topic or one of its keywords. -->
				{#if !listView}
					<span aria-hidden="true">·</span>
					<TopicMenu
						topicId={s.topic?.id ?? null}
						keywordId={s.keyword?.id ?? null}
						hrefFor={topicHref}
					/>
				{/if}
				{#if pinnable}
					<span aria-hidden="true">·</span>
					<button
						type="button"
						class="pin-view"
						disabled={pinBlocked || pinning}
						aria-busy={pinning}
						onclick={pinAsView}
						title={pinBlocked
							? 'A view can’t sort or filter by a check yet'
							: 'Keep these filters under Views'}><Pin aria-hidden="true" />Pin as view</button
					>
					{#if pinProblem}<span class="pin-problem" role="alert">{pinProblem}</span>{/if}
				{/if}
				<!-- The way to what the AI gate left out (SI-539): beside the count, not one more filter. -->
				{#if !listView && s.filteredCount}
					<span aria-hidden="true">·</span>
					<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- resolved above, plus a query -->
					<a href={filteredHref} title="Items the AI gate filtered out of the stream"
						>{s.filteredCount.toLocaleString()} filtered out</a
					>
				{/if}
			</div>
		</div>
		<!-- The filter sits at the outer edge and the button on its inner side, so the filter stays
		     put when the Starred view hides the button. -->
		<div class="controls">
			{#if !listView}
				<Button
					class="mark-all"
					variant="ghost"
					size="sm"
					disabled={!s.unreadCount || !s.items.length}
					onclick={() => (confirmAll = true)}
					aria-keyshortcuts="Shift+A"
					title="Mark all as read (Shift+A)"
				>
					{#snippet icon()}<CheckCheck />{/snippet}
					<span class="mark-all-label">Mark all as read</span>
				</Button>
			{/if}
			{#if tags.length && !listView}
				<label class="tag-filter">
					<span class="visually-hidden">Filter by tag</span>
					<select value={s.tag?.id ?? ''} onchange={chooseTag} class:active={s.tag}>
						<option value="">All tags</option>
						{#each tags as tag (tag.id)}
							<option value={tag.id}>{tag.name}</option>
						{/each}
					</select>
				</label>
			{/if}
			<nav class="segmented filter" aria-label="Show">
				<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- resolved in streamHref -->
				<a href={unreadHref} aria-current={s.view === 'unread' ? 'page' : undefined}>Unread</a>
				<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- resolved above, plus a query -->
				<a href={showAllHref} aria-current={s.view === 'all' ? 'page' : undefined}>All</a>
				<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- resolved above, plus a query -->
				<a href={starredHref} aria-current={starredView ? 'page' : undefined}>Starred</a>
			</nav>
			<!-- Per device, like the text size: the desktop can show a grid, the iPad a list. -->
			<div class="segmented layout" role="group" aria-label="Layout">
				{#each layouts as layout (layout.value)}
					<button
						type="button"
						aria-pressed={preferences.streamLayout === layout.value}
						aria-label={layout.label}
						aria-keyshortcuts="g"
						title="{layout.label} (g)"
						onclick={() => setLayout(layout.value)}
					>
						<layout.icon aria-hidden="true" />
					</button>
				{/each}
			</div>
		</div>
	</header>

	{#if s.error}<p role="alert">{s.error}</p>{/if}

	{#if s.items.length && masonry}
		<Masonry
			items={s.items}
			{selected}
			label={starredView
				? 'Starred items, most recently starred first'
				: filteredView
					? 'Filtered items, newest first'
					: `Items, ${sortLede(s.sort)}`}
			hrefOf={itemHref}
			onopen={(index, event) => openReader(index, event)}
			track={readOnScroll}
			bind:container={list}
		/>
	{/if}
	{#if s.items.length}
		{#if !masonry}
			<ol
				class="stream"
				bind:this={list}
				aria-label={starredView
					? 'Starred items, most recently starred first'
					: filteredView
						? 'Filtered items, newest first'
						: `Items, ${sortLede(s.sort)}`}
			>
				{#each s.items as item, index (item.itemId)}
					<li use:readOnScroll={item.itemId}>
						<StreamCard
							{item}
							href={itemHref(item.itemId)}
							gateNote={gateNote(item, gateThreshold)}
							selected={index === selected}
							onopen={(event) => openReader(index, event)}
							onoriginal={() => {
								selected = index;
								s.markOpened(item.itemId);
							}}
							onstar={() => s.toggleStar(item.itemId)}
							ontoggleread={() => s.toggleRead(item.itemId)}
							onvote={(vote) => {
								selected = index;
								void s.vote(item.itemId, vote);
							}}
							askingWhy={s.askingWhy === item.itemId && !readerId}
							onreason={(reason) => s.setVoteReason(item.itemId, reason)}
							onlabel={(label) => s.toggleLabel(item.itemId, label)}
							onsave={raindropConnected
								? (event) => {
										selected = index;
										saveItem(index, event.shiftKey);
									}
								: undefined}
						/>
					</li>
				{/each}
			</ol>
		{/if}

		<div class="end" use:sentinel>
			{#if !s.done}
				<Button variant="ghost" loading={s.loading} onclick={() => s.loadMore()}>Load more</Button>
			{:else}
				<p>
					That’s everything{s.unreadOnly
						? ' unread'
						: starredView
							? ' starred'
							: filteredView
								? ' filtered out'
								: ''}.
				</p>
			{/if}
		</div>
	{:else if starredView}
		<section class="empty">
			<h2>Nothing starred yet</h2>
			<p>
				Star an item with the star on its card, or press <kbd>s</kbd>. Starred items stay here, even
				after you unfollow their source, and can go out as a private feed for other tools.
			</p>
			<Button href={resolve('/(app)/settings/feed')}>Set up the starred feed</Button>
		</section>
	{:else if filteredView}
		<section class="empty">
			<h2>Nothing filtered out</h2>
			<p>
				The AI gate leaves out items that aren’t worth your attention: teasers, ads, posts off your
				topics. They land here, with the reason, so you can check that nothing good was lost.
			</p>
			<Button href={resolve('/(app)/settings/gate')}>Gate settings</Button>
		</section>
	{:else if !hasSources}
		<section class="empty">
			<h2>No sources yet</h2>
			<p>Import your subscriptions as an OPML file, and their items start arriving here.</p>
			<Button href={resolve('/(app)/settings/import')} variant="primary"
				>Import subscriptions</Button
			>
		</section>
	{:else if s.topic && !s.keyword}
		<section class="empty">
			<h2>Nothing {s.unreadOnly ? 'unread ' : ''}in {topicName}</h2>
			<p>
				No {s.unreadOnly ? 'unread ' : ''}item{s.tag ? ` from the sources tagged ${tagName}` : ''}
				has a keyword of the topic {topicName}{hasBounds ? ` in your bounds (${orderNote})` : ''}.
			</p>
			<div class="empty-actions">
				<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- resolved in streamHref -->
				<Button href={everyTopicHref}>Show every topic</Button>
				{#if s.unreadOnly}
					<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- resolved in streamHref -->
					<Button href={showAllHref} variant="ghost">Show read items too</Button>
				{/if}
			</div>
		</section>
	{:else if s.keyword}
		<section class="empty">
			<h2>Nothing {s.unreadOnly ? 'unread ' : ''}about {keywordName}</h2>
			<p>
				No {s.unreadOnly ? 'unread ' : ''}item{s.tag ? ` from the sources tagged ${tagName}` : ''}
				has the keyword {keywordName}{hasBounds ? ` in your bounds (${orderNote})` : ''}.
			</p>
			<div class="empty-actions">
				<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- resolved in streamHref -->
				<Button href={everyKeywordHref}>Show every keyword</Button>
				{#if s.unreadOnly}
					<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- resolved in streamHref -->
					<Button href={showAllHref} variant="ghost">Show read items too</Button>
				{/if}
			</div>
		</section>
	{:else if hasBounds}
		<section class="empty">
			<h2>Nothing in these bounds</h2>
			<p>
				No {s.unreadOnly ? 'unread ' : ''}item{s.tag ? ` from the sources tagged ${tagName}` : ''}
				is in the bounds you chose ({orderNote}).
			</p>
			<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- resolved in streamHref -->
			<Button href={unorderedHref}>Clear the bounds</Button>
		</section>
	{:else if s.unreadOnly}
		<section class="empty">
			<h2>All read</h2>
			<p>
				{s.tag
					? `Nothing unread from the sources tagged ${tagName}. New items appear here as they post them.`
					: 'Nothing new in the dark. New items appear here as your sources post them.'}
			</p>
			<div class="empty-actions">
				<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- resolved above, plus a query -->
				<Button href={showAllHref}>Show all items</Button>
				{#if s.tag}
					<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- resolved in streamHref -->
					<Button href={everySourceHref} variant="ghost">Show every tag</Button>
				{/if}
			</div>
		</section>
	{:else if s.tag}
		<section class="empty">
			<h2>No items yet</h2>
			<p>The sources tagged {tagName} haven’t delivered anything yet.</p>
			<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -- resolved in streamHref -->
			<Button href={everySourceHref}>Show every tag</Button>
		</section>
	{:else}
		<section class="empty">
			<h2>No items yet</h2>
			<p>
				Your sources haven’t delivered anything yet. The Sources page shows when each is checked.
			</p>
			<Button href={resolve('/(app)/sources')}>See your sources</Button>
		</section>
	{/if}
</div>

<!-- Always present, so screen readers announce the pill when new items arrive. -->
<div role="status">
	{#if s.newCount > 0 && !readerId && !listView}
		<div class="pill">
			<Button variant="primary" size="sm" onclick={showNew} aria-keyshortcuts="r">
				{#snippet icon()}<ArrowUp />{/snippet}
				{s.newCount === 1 ? '1 new item' : `${s.newCount} new items`}
			</Button>
		</div>
	{/if}
</div>

{#if readerId && readerPreview}
	<div class="reader-layer" bind:this={readerLayer} tabindex="-1">
		<Reader
			bind:this={reader}
			preview={readerPreview}
			item={readerItem}
			error={readerError}
			onclose={closeReader}
			onstar={() => s.toggleStar(readerPreview.itemId)}
			ontoggleread={() => s.toggleRead(readerPreview.itemId)}
			onvote={(vote) => s.vote(readerPreview.itemId, vote)}
			askingWhy={s.askingWhy === readerPreview.itemId}
			onreason={(reason) => s.setVoteReason(readerPreview.itemId, reason)}
			onsave={raindropConnected ? (event) => saveItem(readerIndex, event.shiftKey) : undefined}
			onsplit={() => s.splitStory(readerPreview.itemId)}
			onlabel={(label) => s.toggleLabel(readerPreview.itemId, label)}
			onprevious={readerIndex > 0 ? () => move(-1) : undefined}
			onnext={readerIndex < s.items.length - 1 ? () => move(1) : undefined}
		/>
	</div>
{/if}

{#if readerId}
	<PullIndicator
		pull={readerPull}
		label={readerPull.armed || readerPull.busy ? 'Release to go back' : 'Pull to go back'}
	>
		{#snippet icon()}<ArrowLeft />{/snippet}
	</PullIndicator>
{:else}
	<PullIndicator pull={streamPull} label={streamPullLabel} quiet={Boolean(pullNote)}>
		{#snippet icon()}<RefreshCw />{/snippet}
	</PullIndicator>
{/if}

<SaveToRaindrop bind:this={raindrop} onmessage={(message) => (s.error = message)} />

<Dialog
	bind:open={confirmAll}
	title={s.tag || s.keyword
		? `Mark everything${s.tag ? ` in ${tagName}` : ''}${s.keyword ? ` about ${keywordName}` : ''} as read?`
		: 'Mark everything as read?'}
>
	<p>
		All {s.unreadCount.toLocaleString()} unread items{s.tag
			? ` from the sources tagged ${tagName}`
			: ''}{s.keyword ? ` with the keyword ${keywordName}` : ''}{hasBounds
			? ' in your bounds'
			: ''}{s.sort === 'newest' ? ', from the newest one on this page down' : ''}. New items that
		arrived after the page loaded stay unread.
	</p>
	{#snippet actions()}
		<Button onclick={() => (confirmAll = false)}>Cancel</Button>
		<Button variant="primary" onclick={markAllAndReload}>Mark as read</Button>
	{/snippet}
</Dialog>

<style>
	/* The keyword filter (SI-537): the keyword, and a cross that takes it off. */
	.keyword-filter {
		display: inline-flex;
		align-items: center;
		gap: 0.3em;
		height: 1.6rem;
		padding: 0 0.6rem;
		font-size: var(--text-xs);
		font-weight: var(--weight-medium);
		color: var(--firefly-line);
		background: var(--firefly-soft);
		border-radius: var(--radius-full);
		text-decoration: none;
	}

	.keyword-filter :global(svg) {
		width: 0.9em;
		height: 0.9em;
	}

	.stream-page {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: var(--space-5);
		width: 100%;
		max-width: 44rem;
		margin-inline: auto;
	}

	/*
	 * Stays under the band while the stream scrolls. The night-1 ground hides the cards passing
	 * under it. Its padding (taken back by the margins, so nothing moves at rest) keeps the
	 * heading clear of the reeds once it sticks, and gives the cards room before they go under.
	 */
	.head {
		position: sticky;
		top: calc(var(--band-height) + env(safe-area-inset-top));
		z-index: 10;
		display: flex;
		flex-wrap: wrap;
		align-items: flex-end;
		justify-content: space-between;
		gap: var(--space-4);
		margin-block: calc(-1 * var(--space-5)) calc(-1 * var(--space-3));
		padding-block: var(--space-5) var(--space-3);
		background: var(--night-1);
	}

	.controls {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: var(--space-2);
	}

	/* Matches the segmented controls next to it: their height, border and type. */
	.tag-filter select {
		width: auto;
		max-width: 12rem;
		min-height: var(--hit);
		margin: 0;
		font-size: var(--text-sm);
		font-weight: var(--weight-medium);
		color: var(--ink-2);
		border-color: var(--line);
	}

	/* A chosen tag is lit like the chosen view in the segmented control. */
	.tag-filter select.active {
		color: var(--ink);
		background-color: var(--night-3);
	}

	/* iOS zooms into a select with text under 16px. */
	@media (pointer: coarse) {
		.tag-filter select {
			font-size: var(--text-base);
		}
	}

	/* Sort and filter by score: a disclosure that reads as text in the lede, like the "filtered
	   out" link beside it; its panel hangs from the sticky header's edge. Not the settings pages'
	   section disclosure (base.css), so no rule above it. */
	/* Inline-block: an inline <details> breaks the line after it, since its content box is a
	   block even when closed, and the lede's next control would start a line of its own. */
	.score-menu {
		display: inline-block;
		padding-top: 0;
		border-top: 0;
	}

	.score-toggle {
		display: inline-flex;
		align-items: center;
		gap: 0.15em;
		min-height: 0;
		color: var(--ink-2);
		font-size: inherit;
		font-weight: inherit;
		text-decoration: underline;
		text-decoration-color: var(--line-strong);
		text-underline-offset: 0.2em;
		list-style: none;
		cursor: pointer;
		user-select: none;
	}

	/* Pin as view: reads as text in the lede, like the order menu beside it. */
	.pin-view {
		display: inline-flex;
		align-items: center;
		gap: 0.25em;
		min-height: 0;
		padding: 0;
		color: var(--ink-2);
		font: inherit;
		background: none;
		border: 0;
		text-decoration: underline;
		text-decoration-color: var(--line-strong);
		text-underline-offset: 0.2em;
		cursor: pointer;
	}

	.pin-view :global(svg) {
		width: 0.9em;
		height: 0.9em;
	}

	.pin-view:hover:not(:disabled) {
		color: var(--ink);
	}

	.pin-view:disabled {
		color: var(--ink-3);
		cursor: default;
	}

	.pin-problem {
		color: var(--ember);
	}

	.score-toggle::-webkit-details-marker {
		display: none;
	}

	.score-toggle:hover,
	.score-menu[open] .score-toggle {
		color: var(--ink);
	}

	/* A score order or bound in force: brighter, like a chosen segment. */
	.score-toggle.active {
		color: var(--ink);
	}

	.score-toggle :global(svg) {
		width: 1em;
		height: 1em;
		transition: rotate var(--duration-fast) var(--ease-out);
	}

	.score-menu[open] .score-toggle :global(svg) {
		rotate: 180deg;
	}

	/* On touch the line of text is too short a target: the area grows, the text doesn't move. */
	@media (pointer: coarse) {
		.score-toggle {
			position: relative;
		}

		.score-toggle::after {
			content: '';
			position: absolute;
			inset: -12px -6px;
		}
	}

	.score-panel {
		position: absolute;
		top: calc(100% - var(--space-2));
		left: 0;
		z-index: 1;
		display: grid;
		gap: var(--space-3);
		width: min(26rem, 100%);
		/* The header sticks, so the page can't scroll to a panel taller than the screen: it
		   scrolls itself, with a row per check on a short screen. */
		max-height: calc(100dvh - var(--stream-sticky-bottom, 14rem) - var(--space-4));
		overflow-y: auto;
		overscroll-behavior: contain;
		padding: var(--space-4);
		background: var(--night-2);
		border: 1px solid var(--line-strong);
		border-radius: var(--radius-l);
	}

	.score-row {
		display: grid;
		gap: var(--space-1);
	}

	.score-row-label {
		font-size: var(--text-xs);
		font-weight: var(--weight-medium);
		color: var(--ink-3);
	}

	.score-row .segmented {
		display: flex;
	}

	.score-row .segmented > a {
		flex: 1;
		padding: 0 var(--space-2);
		white-space: nowrap;
	}

	.score-note {
		margin: 0;
		font-size: var(--text-xs);
		color: var(--ink-3);
	}

	.visually-hidden {
		position: absolute;
		width: 1px;
		height: 1px;
		overflow: hidden;
		clip: rect(0, 0, 0, 0);
		white-space: nowrap;
	}

	.segmented {
		display: inline-flex;
		padding: 3px;
		background: var(--night-0);
		border: 1px solid var(--line);
		border-radius: var(--radius-m);
	}

	.segmented > :is(a, button) {
		display: inline-grid;
		place-items: center;
		min-height: 36px;
		padding: 0 var(--space-3);
		font-size: var(--text-sm);
		font-weight: var(--weight-medium);
		color: var(--ink-2);
		text-decoration: none;
		border-radius: calc(var(--radius-m) - 3px);
	}

	.segmented > button {
		min-width: 40px;
		padding: 0 var(--space-2);
		background: transparent;
		border: 0;
		cursor: pointer;
	}

	.segmented > button :global(svg) {
		width: 18px;
		height: 18px;
	}

	@media (pointer: coarse) {
		.segmented > :is(a, button) {
			position: relative;
			min-height: calc(var(--hit) - 6px);
		}

		/* With the control's padding, each choice is a full 44px target. */
		.segmented > :is(a, button)::after {
			content: '';
			position: absolute;
			inset: -3px 0;
		}
	}

	.segmented > :is(a, button):hover {
		color: var(--ink);
	}

	.segmented > :is(a[aria-current='page'], button[aria-pressed='true']) {
		color: var(--ink);
		background: var(--night-3);
	}

	.stream {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: var(--space-4);
		margin: 0;
		padding: 0;
		list-style: none;
	}

	/* The grid: the full width, as many columns as fit. The page's own cap lifts in +page.svelte. */
	:global(html:is([data-stream-layout='grid'], [data-stream-layout='masonry'])) .stream-page {
		max-width: none;
	}

	/* Until the masonry is built in the browser, the server's list doesn't flash up (SI-552). */
	:global(html[data-stream-layout='masonry']) .stream {
		visibility: hidden;
	}

	:global(html[data-stream-layout='grid']) .stream {
		grid-template-columns: repeat(auto-fill, minmax(min(100%, 19rem), 1fr));
	}

	/* Off-screen cards skip layout and paint, so thousands of them scroll smoothly. */
	.stream > li {
		content-visibility: auto;
		contain-intrinsic-block-size: auto 460px;
	}

	.end {
		display: grid;
		place-items: center;
		min-height: 6rem;
		color: var(--ink-3);
		font-size: var(--text-sm);
	}

	.empty {
		display: grid;
		justify-items: start;
		gap: var(--space-3);
		padding-top: var(--space-4);
	}

	.empty-actions {
		display: flex;
		flex-wrap: wrap;
		gap: var(--space-2);
	}

	.empty p {
		max-width: var(--measure);
		margin-bottom: var(--space-2);
		color: var(--ink-2);
	}

	.pill {
		position: fixed;
		top: calc(var(--band-height) + env(safe-area-inset-top) + var(--space-3));
		left: calc(var(--rail-width) + (100vw - var(--rail-width)) / 2);
		z-index: 25;
		transform: translateX(-50%);
		animation: rise var(--duration) var(--ease-out);
	}

	.pill :global(.button) {
		border-radius: var(--radius-full);
		/* Light, not height, at night; by day there is no glow, so a lit edge and a soft lift. */
		box-shadow:
			0 0 18px -2px var(--firefly-glow),
			var(--lit-edge),
			var(--lit-float);
	}

	@keyframes rise {
		from {
			opacity: 0;
			transform: translate(-50%, -6px);
		}
	}

	.reader-layer:focus {
		outline: none;
	}

	.reader-layer {
		--reader-sticky-top: 0px;
		position: fixed;
		inset: calc(var(--band-height) + env(safe-area-inset-top)) 0 0 var(--rail-width);
		z-index: 15;
		overflow-y: auto;
		overscroll-behavior: contain;
		padding: 0 var(--space-6);
		background: var(--night-1);
	}

	:global(html.reader-open) {
		overflow: hidden;
	}

	@media (max-width: 719px) {
		/*
		 * Room is short here: the title scrolls away under the band, and only the row of controls
		 * stays, with space-3 of ground above it.
		 */
		.head {
			top: calc(
				var(--band-height) + env(safe-area-inset-top) - var(--space-5) -
					var(--stream-title-height, 0px) - var(--space-4) + var(--space-3)
			);
			align-items: stretch;
			flex-direction: column;
		}

		.controls {
			flex-wrap: nowrap;
		}

		/* The filter and the check keep their size; the tag filter takes what is left, however
		   long a tag's name (a select is as wide as its longest option). */
		.controls > :global(*) {
			flex: none;
		}

		.tag-filter {
			flex: 1 1 0;
			min-width: 0;
		}

		.tag-filter select {
			width: 100%;
			max-width: none;
			text-overflow: ellipsis;
		}

		/* The icon alone, at the end of the row; its name stays for screen readers. */
		.controls :global(.mark-all) {
			order: 1;
			flex: none;
			margin-left: auto;
		}

		.mark-all-label {
			position: absolute;
			width: 1px;
			height: 1px;
			overflow: hidden;
			clip: rect(0, 0, 0, 0);
			white-space: nowrap;
		}

		.stream {
			gap: var(--space-3);
		}

		/* Left-aligned here: the filter goes first, so it is the part that stays put. */
		.filter {
			order: -1;
		}

		/* A phone fits one column either way, so the choice has nothing to offer here. */
		.layout {
			display: none;
		}

		.reader-layer {
			padding: 0 var(--space-4)
				calc(var(--tab-bar-height) + env(safe-area-inset-bottom) + var(--space-7));
		}
	}
</style>
