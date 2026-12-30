/** The time cursor's bounds: how much of one second it carries, and where a feed goes on without. */
import { describe, expect, it } from 'vitest';

import type { NostrEvent, UnixSeconds } from '../../contracts/index.js';
import { advance, applyTimeCursor, decodeTimeCursor, timeCursor } from '../cursor.js';

const at = (n: number): UnixSeconds => n as UnixSeconds;
/** Ids that differ in their first digits, as hashes do. */
const id = (n: number): string => n.toString(16).padStart(4, '0').repeat(16);
const ids = (n: number): string[] => Array.from({ length: n }, (_, i) => id(i));
const event = (n: number, second: number): NostrEvent =>
  ({ id: id(n), created_at: second }) as unknown as NostrEvent;

describe('a time cursor', () => {
  it('names 240 events of one second in the 4096 characters the apps take', () => {
    const text = timeCursor(1_700_000_000, ids(240));
    expect(text.length).toBeLessThanOrEqual(4096);
    const { filter, keep } = applyTimeCursor({ kinds: [21] }, decodeTimeCursor(text));
    expect(filter).toEqual({ kinds: [21], until: 1_700_000_000 });
    expect(ids(240).filter((_, n) => keep(event(n, 1_700_000_000)))).toEqual([]);
    expect(keep(event(240, 1_700_000_000))).toBe(true);
    // The same ids mean nothing in another second.
    expect(keep(event(0, 1_699_999_999))).toBe(true);
  });

  it('leaves a second with more than that for the one before', () => {
    expect(timeCursor(1_700_000_000, ids(241))).toBe('t:1699999999:');
  });

  it('names an event once, whether its id came whole or from another cursor', () => {
    const seen = decodeTimeCursor(timeCursor(5, [id(1)]))?.seen ?? [];
    expect(timeCursor(5, [...seen, id(1)])).toBe(timeCursor(5, [id(1)]));
  });
});

describe('advance', () => {
  it('goes on at the last event’s second, past all that was read there', () => {
    const first = advance([event(1, 9), event(2, 8), event(3, 8)], undefined);
    expect(first).toEqual(decodeTimeCursor(timeCursor(8, [id(2), id(3)])));
    expect(advance([event(4, 8)], first)).toEqual(
      decodeTimeCursor(timeCursor(8, [id(2), id(3), id(4)])),
    );
    expect(advance([event(4, 7)], first)).toEqual(decodeTimeCursor(timeCursor(7, [id(4)])));
  });

  it('without anything new, on to the second before, and never before the first', () => {
    expect(advance([], { until: at(8), seen: ids(3) })).toEqual({ until: 7, seen: [] });
    expect(advance([], { until: at(0), seen: ids(3) })).toBeUndefined();
  });
});
