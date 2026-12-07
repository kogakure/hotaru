// The walk: marks the stop you are at in the hour rail and the phone clock, and switches
// between night and day. Everything here is an enhancement; without it the page reads the same.

const stops = [...document.querySelectorAll<HTMLElement>('[data-stop]')];
const railLinks = new Map(
	[...document.querySelectorAll<HTMLAnchorElement>('.rail a')].map((link) => [
		link.hash.slice(1),
		link
	])
);
const clock = document.querySelector<HTMLElement>('.clock-time');
const clockLabel = document.querySelector<HTMLElement>('.clock-label');

function mark(stop: HTMLElement) {
	for (const link of railLinks.values()) link.removeAttribute('aria-current');
	railLinks.get(stop.id)?.setAttribute('aria-current', 'step');
	if (clock) clock.textContent = stop.dataset.hour ?? '';
	if (clockLabel) clockLabel.textContent = stop.dataset.stop ?? '';
}

// A jump lands the stop 40px from the top, but the observer watches the middle of the screen:
// on a tall screen that is the next (short) stop, or the last stop at the page end. So a jump
// marks its own stop, and the observer takes over again once the reader scrolls by hand.
// shortcut: dragging the scrollbar does not count as scrolling by hand; add `scrollend` if it matters.
let jumped = false;
for (const type of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
	addEventListener(type, () => (jumped = false), { capture: true, passive: true });
}
document.addEventListener('click', (event) => {
	const link = (event.target as Element).closest('a');
	const stop =
		link?.pathname === location.pathname && stops.find((s) => s.id === link.hash.slice(1));
	if (!stop) return;
	jumped = true;
	mark(stop);
});

if (stops.length && 'IntersectionObserver' in window) {
	const observer = new IntersectionObserver(
		(entries) => {
			if (jumped) return;
			const visible = entries.filter((entry) => entry.isIntersecting);
			if (visible.length) mark(visible[visible.length - 1].target as HTMLElement);
		},
		{ rootMargin: '-45% 0px -50% 0px' }
	);
	for (const stop of stops) observer.observe(stop);
}

// The phone clock shows once the hero (and its buttons) has scrolled away, and hides again
// while any button or link passes under it, so it never covers something to tap.
const clockBox = document.querySelector<HTMLElement>('.clock');
const hero = document.querySelector<HTMLElement>('.hero');
if (clockBox && hero && 'IntersectionObserver' in window) {
	const targets = [...document.querySelectorAll<HTMLElement>('main a, main button')];
	let heroVisible = true;
	let queued = false;
	const overlaps = (a: DOMRect, b: DOMRect) =>
		a.left < b.right + 8 && a.right > b.left - 8 && a.top < b.bottom + 8 && a.bottom > b.top - 8;
	const update = () => {
		queued = false;
		let show = !heroVisible;
		if (show) {
			const box = clockBox.getBoundingClientRect();
			show = !targets.some((target) => {
				const rect = target.getBoundingClientRect();
				return rect.width > 0 && overlaps(box, rect);
			});
		}
		clockBox.toggleAttribute('data-shown', show);
	};
	const schedule = () => {
		if (queued) return;
		queued = true;
		requestAnimationFrame(update);
	};
	new IntersectionObserver((entries) => {
		heroVisible = entries[entries.length - 1].isIntersecting;
		schedule();
	}).observe(hero);
	addEventListener('scroll', schedule, { passive: true });
	addEventListener('resize', schedule, { passive: true });
}

// The phone menu closes on Escape, on a tap outside it and on a link in it ("The walk" stays on
// the page).
const menu = document.querySelector<HTMLDetailsElement>('.menu');
if (menu) {
	document.addEventListener('click', (event) => {
		const target = event.target as Element;
		if (menu.open && (!menu.contains(target) || target.closest('.menu-panel a'))) menu.open = false;
	});
	document.addEventListener('keydown', (event) => {
		if (event.key === 'Escape' && menu.open) {
			menu.open = false;
			menu.querySelector('summary')?.focus();
		}
	});
}

// Night or day. The choice is shared with the docs (Starlight keeps its own key).
const toggle = document.querySelector<HTMLButtonElement>('.theme-toggle');
function applyTheme(theme: 'night' | 'day') {
	document.documentElement.dataset.theme = theme;
	toggle?.setAttribute('aria-pressed', String(theme === 'day'));
	toggle?.setAttribute('aria-label', theme === 'day' ? 'Switch to night' : 'Switch to day');
	// Umami reads this in the capture phase, before the click switches: name where it goes.
	toggle?.setAttribute('data-umami-event-to', theme === 'day' ? 'night' : 'day');
	document
		.querySelector('meta[name="theme-color"]')
		?.setAttribute('content', theme === 'day' ? '#cddff3' : '#0b1020');
}
applyTheme(document.documentElement.dataset.theme === 'day' ? 'day' : 'night');
toggle?.addEventListener('click', () => {
	const next = document.documentElement.dataset.theme === 'day' ? 'night' : 'day';
	applyTheme(next);
	try {
		localStorage.setItem('hotaru-site-theme', next);
		localStorage.setItem('starlight-theme', next === 'day' ? 'light' : 'dark');
	} catch {
		// Private mode: the choice lasts for this page only.
	}
});
