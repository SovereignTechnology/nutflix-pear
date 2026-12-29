/**
 * Opaque pagination cursors for `Page<T>`.
 *
 * Time cursor: `t:<until>:<id,id,…>` — `until` is the `created_at` of the oldest item on
 * the previous page, and the ids are every item on that page sharing that second, so the
 * next query can be `until`-inclusive without repeating or skipping same-second events.
 * Offset cursor: `o:<n>` for in-memory rankings (trending).
 */
import type { NostrEvent, NostrFilter, UnixSeconds } from '../contracts/index.js';

export interface TimeCursor {
  readonly until: UnixSeconds;
  readonly seen: readonly string[];
}

/** The longest cursor written: the apps take back a text of 4096 characters at most. */
const MAX_CURSOR = 4096;

/**
 * Where a feed goes on after `read` (newest first), which was read from `from`: at the last event's
 * second, without its ids there, and without `from`'s when it is the same second. Without those,
 * more events in one second than one read holds would send it round between them for good.
 */
export function advance(
  read: readonly NostrEvent[],
  from: TimeCursor | undefined,
): TimeCursor | undefined {
  const last = read[read.length - 1];
  if (!last) return from;
  const seen = new Set(from?.until === last.created_at ? from.seen : []);
  for (const e of read) if (e.created_at === last.created_at) seen.add(e.id);
  return { until: last.created_at as UnixSeconds, seen: [...seen] };
}

/**
 * A time cursor from its parts: read on from `until`, skipping `seen` at that second. A second with
 * more ids than a cursor can carry (some sixty) is left there: the feed goes on with the one before.
 */
export function timeCursor(until: number, seen: Iterable<string>): string {
  const cursor = `t:${until}:${[...seen].join(',')}`;
  return cursor.length <= MAX_CURSOR || until === 0 ? cursor : `t:${until - 1}:`;
}

export function decodeTimeCursor(cursor: string | undefined): TimeCursor | undefined {
  if (cursor === undefined) return undefined;
  const m = /^t:(\d{1,12}):([0-9a-f,]*)$/.exec(cursor);
  const ids = m?.[2];
  if (!m || ids === undefined) return undefined;
  return {
    until: Number(m[1]) as UnixSeconds,
    seen: ids === '' ? [] : ids.split(','),
  };
}

/** Apply a time cursor to a filter (`until`), and return the post-filter to drop `seen`. */
export function applyTimeCursor(
  filter: NostrFilter,
  cursor: TimeCursor | undefined,
): { readonly filter: NostrFilter; readonly keep: (ev: NostrEvent) => boolean } {
  if (!cursor) return { filter, keep: () => true };
  const seen = new Set(cursor.seen);
  return {
    filter: { ...filter, until: cursor.until },
    keep: (ev) => !(ev.created_at === cursor.until && seen.has(ev.id)),
  };
}

export const encodeOffsetCursor = (n: number): string => `o:${n}`;

export function decodeOffsetCursor(cursor: string | undefined): number {
  if (cursor === undefined) return 0;
  const m = /^o:(\d{1,9})$/.exec(cursor);
  return m ? Number(m[1]) : 0;
}
