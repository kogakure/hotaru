/**
 * The stream's filters (tag, keyword, topic, order and score bounds) kept per device in
 * localStorage, like the Sources sort: the stream opens with the last ones chosen on this device.
 * They are stored as the stream's query parameters; the server checks them like any address, so a
 * topic or check that no longer exists is left out, and the next save drops it.
 */
const STORAGE_KEY = 'hotaru:stream-filters';

/** The query parameters that filter or order the stream. `show` (the view) isn't one. */
export const FILTER_KEYS = [
	'tag',
	'keyword',
	'topic',
	'sort',
	'minSignal',
	'minFacts',
	'maxHype',
	'check',
	'checkMin',
	'checkMax',
	'checkChoice'
] as const;

/** Only the filter parameters of a query. */
export function filtersOf(query: Pick<URLSearchParams, 'get'>): URLSearchParams {
	const filters = new URLSearchParams();
	for (const key of FILTER_KEYS) {
		const value = query.get(key);
		if (value) filters.set(key, value);
	}
	return filters;
}

/** The stored filters; empty without storage (the server) or with a broken value. */
export function loadFilters(): URLSearchParams {
	try {
		const stored: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}');
		if (!stored || typeof stored !== 'object' || Array.isArray(stored))
			return new URLSearchParams();
		const strings = Object.entries(stored).filter(
			(entry): entry is [string, string] => typeof entry[1] === 'string'
		);
		return filtersOf(new URLSearchParams(strings));
	} catch {
		// No localStorage (the server), blocked storage or bad JSON: no stored filters.
		return new URLSearchParams();
	}
}

export function saveFilters(query: Pick<URLSearchParams, 'get'>) {
	try {
		localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(filtersOf(query))));
	} catch {
		// Private mode or blocked storage: the filters still apply until the app is opened again.
	}
}
