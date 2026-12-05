/**
 * Where the reader was on each page, so coming back to it (by a link, back, or a reload of the
 * app) lands there again. SvelteKit restores only a pixel offset, and only on back: the stream
 * remounts with its first page, and new items above shift everything. So the place is the cards
 * in view, each with its distance from the top of the window; the offset is the fallback.
 *
 * Kept per address (path and query: each filter of the stream has its own) for this tab, in
 * session storage, so a reload (a new version, a phone discarding the app) keeps it too.
 */

interface Place {
	y: number;
	/** Cards in view, in document order: [item id, top in px]. The first one still there wins. */
	anchors: [string, number][];
}

const STORE = 'hotaru:scroll-places';
/** Pages the stream may load to find a card again: past that, the offset will do. */
const MAX_PAGES = 10;

let places: Record<string, Place> | undefined;

function all() {
	if (!places) {
		try {
			places = JSON.parse(sessionStorage.getItem(STORE) ?? '{}') as Record<string, Place>;
		} catch {
			places = {};
		}
	}
	return places;
}

/** The page's address: path and query (an object of SvelteKit's `page.url` will do). */
type Address = Pick<URL, 'pathname' | 'search'>;

const keyOf = (url: Address) => url.pathname + url.search;

/** Set by the stream while it is on the page. */
export const placeHooks: {
	/** Loads the next page; true when it brought more items. */
	more?: () => Promise<boolean>;
	/** True while a place is being restored: the jump isn't the reader scrolling past cards. */
	restoring: boolean;
} = { restoring: false };

/** Laid out (checkVisibility is Safari 17.4+). */
const shown = (card: Element) => card.checkVisibility?.() ?? card.getClientRects().length > 0;

const visible = (card: Element) => {
	const { top, bottom } = card.getBoundingClientRect();
	return bottom > 0 && top < window.innerHeight && shown(card);
};

/** The restore under way. A newer one, leaving the page or the reader's own scrolling ends it. */
let current: object | null = null;
/** The card the last restore put back in its spot, until the reader leaves the page. */
let restored: { key: string; card: Element; top: number } | null = null;
/** What the reader does to scroll for themselves. */
const OWN_SCROLLING = ['wheel', 'touchstart', 'keydown'] as const;

export function remember(url: Address) {
	// Halfway back to a place, the page isn't where the reader left it: keep the place as it was.
	if (current) {
		current = null;
		return;
	}
	// Back at a place and still there: keep it as it was. Measured again, it would drift by up to a
	// pixel with each visit, as scroll offsets are whole pixels and card tops aren't (SI-591).
	const back = restored;
	restored = null;
	if (
		back?.key === keyOf(url) &&
		back.card.isConnected &&
		Math.abs(back.card.getBoundingClientRect().top - back.top) < 1
	)
		return;
	const anchors: [string, number][] = [];
	for (const card of document.querySelectorAll<HTMLElement>('[data-item-id]')) {
		if (anchors.length === 5) break;
		if (visible(card)) anchors.push([card.dataset.itemId!, card.getBoundingClientRect().top]);
	}
	all()[keyOf(url)] = { y: window.scrollY, anchors };
	try {
		sessionStorage.setItem(STORE, JSON.stringify(all()));
	} catch {
		// Without storage, the place lasts as long as the page.
	}
}

const frame = () => new Promise((done) => requestAnimationFrame(done));

function find(id: string) {
	return [...document.querySelectorAll(`[data-item-id="${CSS.escape(id)}"]`)].find(shown);
}

/** Scrolls back to where the reader was at this address, if they were here before. */
export async function restore(url: Address) {
	const place = all()[keyOf(url)];
	if (!place) return;
	const mine = {};
	current = mine;
	const stop = () => {
		if (current === mine) current = null;
	};
	const over = () => current !== mine;
	for (const type of OWN_SCROLLING) window.addEventListener(type, stop, { passive: true });
	placeHooks.restoring = true;
	try {
		for (let pages = 0; ; pages++) {
			// Let the cards lay out first: the masonry wall is built in the browser.
			await frame();
			if (over()) return;
			for (const [id, top] of place.anchors) {
				const card = find(id);
				if (!card) continue;
				// Cards skipped off screen (content-visibility) get their real height only once they
				// come near it, which moves this one again, at times a frame after it looked in place:
				// follow it until it stays for a frame. Stopping early left it a pixel off (SI-592).
				for (let settle = 0, still = 0; settle < 10; settle++) {
					const off = card.getBoundingClientRect().top - top;
					// Scroll offsets are whole pixels: the nearest one is within half a pixel.
					if (Math.abs(off) > 0.5) {
						still = 0;
						window.scrollBy(0, Math.round(off));
					} else if (++still === 2) break;
					await frame();
					if (over()) return;
				}
				restored = { key: keyOf(url), card, top };
				return;
			}
			if (!place.anchors.length || pages === MAX_PAGES || !(await placeHooks.more?.())) break;
			if (over()) return;
		}
		window.scrollTo(0, place.y);
	} finally {
		for (const type of OWN_SCROLLING) window.removeEventListener(type, stop);
		stop();
		// Intersection observers report the jump a frame later.
		await frame();
		await frame();
		if (!current) placeHooks.restoring = false;
	}
}
