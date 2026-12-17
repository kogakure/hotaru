import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadFilters, saveFilters } from './filters.ts';

const KEY = 'hotaru:stream-filters';

describe('stream filters in localStorage', () => {
	let store: Map<string, string>;
	beforeEach(() => {
		store = new Map();
		vi.stubGlobal('localStorage', {
			getItem: (key: string) => store.get(key) ?? null,
			setItem: (key: string, value: string) => store.set(key, value)
		});
	});
	afterEach(() => vi.unstubAllGlobals());

	it('keeps the filters and order, not the view or other parameters', () => {
		saveFilters(new URLSearchParams('show=all&topic=t1&sort=signal&maxHype=0.5&item=x'));
		expect(JSON.parse(store.get(KEY)!)).toEqual({ topic: 't1', sort: 'signal', maxHype: '0.5' });
		expect(loadFilters().toString()).toBe('topic=t1&sort=signal&maxHype=0.5');
	});

	it('saving no filters clears them', () => {
		saveFilters(new URLSearchParams('topic=t1'));
		saveFilters(new URLSearchParams());
		expect(loadFilters().size).toBe(0);
	});

	it('ignores bad JSON, other shapes, unknown keys and non-string values', () => {
		for (const bad of ['{', 'null', '[1]', '"sort"', '{"evil":"x","sort":3}']) {
			store.set(KEY, bad);
			expect(loadFilters().size).toBe(0);
		}
		store.set(KEY, '{"evil":"x","tag":"a","sort":["b"]}');
		expect(loadFilters().toString()).toBe('tag=a');
	});

	it('is empty and silent without localStorage (the server)', () => {
		vi.unstubAllGlobals();
		vi.stubGlobal('localStorage', undefined);
		expect(loadFilters().size).toBe(0);
		expect(() => saveFilters(new URLSearchParams('sort=signal'))).not.toThrow();
	});
});
