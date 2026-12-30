/**
 * Reading a feed by time, a page at a time.
 *
 * Relays also hold events that are no item of a feed: another app's videos under the same kind,
 * malformed comments, anything somebody sends. They take no place on a page and never end the
 * feed: whether there is more is judged by how much was READ, not by how much of it was listed.
 */
import type { NostrEvent, NostrFilter, Page, RelayUrl } from '../contracts/index.js';
import type { NostrClient } from './client.js';
import {
  advance,
  applyTimeCursor,
  decodeTimeCursor,
  timeCursor,
  type TimeCursor,
} from './cursor.js';

/** The most new events one read asks for. A relay may cap its answers, but not below this. */
export const MAX_READ = 100;
/** How many reads one page may take, when little of what they find belongs on it. */
const READS_PER_PAGE = 3;

export interface Batch {
  /** The newest events after the cursor, with none of any relay's left out between them. */
  readonly events: readonly NostrEvent[];
  /** Whether the relays may hold more after them. */
  readonly more: boolean;
}

/** `size` new events of `base`, or a few more, newest first, from `from` on. */
export async function readBatch(
  client: NostrClient,
  base: NostrFilter,
  size: number,
  from: TimeCursor | undefined,
  relays?: readonly RelayUrl[],
): Promise<Batch> {
  // The cursor's own ids at its second come back, and are dropped here: they are asked for on top.
  const limit = size + (from?.seen.length ?? 0);
  const { filter, keep } = applyTimeCursor({ ...base, limit }, from);
  const read = await client.query(filter, relays);
  // Every relay sends its newest ones, `sure` of them or all it has. Past the first `sure` of them
  // all, one relay's may be older than some that another did not send.
  const sure = Math.min(limit, MAX_READ);
  // One at the cursor's own second passes over nothing: the next read is from that second again.
  const events = read.filter((ev, i) => (i < sure || ev.created_at === from?.until) && keep(ev));
  return { events, more: read.length >= sure };
}

/** `items` as a page that goes on at `at`: the last page when there is nothing after it. */
export function pageUpTo<T>(items: T[], at: TimeCursor | undefined): Page<T> {
  return at === undefined ? { items } : { items, next: timeCursor(at.until, at.seen) };
}

/**
 * One page of at most `limit` items, newest first; `take` makes an event an item or refuses it. A
 * page that refusals leave short reads on, `READS_PER_PAGE` times in all. What it has then may be
 * short, or empty, and still has a `next`: only a page without one is the last.
 */
export async function timePage<T>(
  client: NostrClient,
  base: NostrFilter,
  limit: number,
  cursor: string | undefined,
  take: (ev: NostrEvent) => T | undefined,
): Promise<Page<T>> {
  const items: T[] = [];
  let at = decodeTimeCursor(cursor);
  // A few more than the page, so that a stray event does not cost a second read.
  let size = Math.min(MAX_READ, limit + 5);
  for (let reads = 1; ; reads++) {
    const { events, more } = await readBatch(client, base, size, at);
    let used = 0;
    for (const ev of events) {
      if (items.length === limit) break;
      used++;
      const item = take(ev);
      if (item !== undefined) items.push(item);
    }
    if (items.length < limit && !more) return { items };
    at = advance(events.slice(0, used), at);
    if (at === undefined || items.length === limit || reads === READS_PER_PAGE)
      return pageUpTo(items, at);
    size = MAX_READ;
  }
}
