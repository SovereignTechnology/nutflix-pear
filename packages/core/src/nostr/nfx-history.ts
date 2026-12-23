/**
 * Contracts v21 (ADR 0027): the NFX history, the free videos a user watched for at least a minute.
 *
 * One private NIP-78 event (kind 30078, `d` = `NFX_HISTORY_D`) whose items are
 * `["nfx", <address>, <positionSec>, <at>]`, all private: encrypted to the user's own key exactly
 * as a NIP-51 set's private items are (`buildSetEvent`), so relays see only that the user keeps
 * some app data. It is not a NIP-51 set (kind 30005) on purpose: an older build of this app lists
 * every 30005 set it does not know as a playlist, and its `recordProgress` would rewrite
 * `d=history` without items it cannot read.
 *
 * The pure helpers (`parseNfxHistoryItems`, `upsertNfxHistory`, `withoutNfxHistory`) serve the
 * signed-out history on a device as well, so both hold the same entries by the same rules: one per
 * address, the newest first, at most `MAX_NFX_HISTORY`.
 */
import type { NfxAddress, NostrTag, UnixSeconds } from '../contracts/index.js';
import { MAX_NFX_HISTORY, NostrKind } from '../contracts/index.js';
import { parseATag } from '../nfx/beacon.js';
import type { NostrClient } from './client.js';
import { fetchSet, publishSet } from './sets.js';

/** The `d` of the history's event. */
export const NFX_HISTORY_D = 'nutflix/nfx-history';

/** The longest position kept, in seconds (a week of video). */
export const MAX_NFX_HISTORY_POSITION_SEC = 7 * 24 * 3600;

export interface NfxHistoryEntry {
  readonly address: NfxAddress;
  readonly positionSec: number;
  readonly at: UnixSeconds;
}

/** `a` if it is an NFX manifest address in its one canonical form, else `null`. */
export function canonicalNfxAddress(a: unknown): NfxAddress | null {
  if (typeof a !== 'string' || a.length > 256) return null;
  const parsed = parseATag(a);
  if (!parsed.ok) return null;
  const canonical = `38504:${parsed.value.creator}:${parsed.value.addr.toString()}`;
  return canonical === a ? (a as NfxAddress) : null;
}

/** A position as it is kept: whole seconds, 0 … `MAX_NFX_HISTORY_POSITION_SEC`. */
export function nfxHistoryPosition(positionSec: number): number {
  if (!Number.isFinite(positionSec) || positionSec <= 0) return 0;
  return Math.min(MAX_NFX_HISTORY_POSITION_SEC, Math.round(positionSec));
}

/**
 * Items → entries, newest first, one per address (the newest wins), at most `MAX_NFX_HISTORY`.
 * Anything else in the list (another app's item, a bad number) is skipped, never an error.
 */
export function parseNfxHistoryItems(items: readonly NostrTag[]): NfxHistoryEntry[] {
  const all: NfxHistoryEntry[] = [];
  for (const t of items) {
    if (t[0] !== 'nfx') continue;
    const address = canonicalNfxAddress(t[1]);
    const pos = Number(t[2]);
    const at = Number(t[3]);
    if (address === null || !Number.isFinite(pos) || pos < 0) continue;
    if (!Number.isSafeInteger(at) || at < 0) continue;
    all.push({ address, positionSec: nfxHistoryPosition(pos), at: at as UnixSeconds });
  }
  return newestFirst(all);
}

/** Entries → items, oldest first (the order they are stored in). */
export function nfxHistoryItems(entries: readonly NfxHistoryEntry[]): NostrTag[] {
  return newestFirst(entries)
    .reverse()
    .map((e) => ['nfx', e.address, String(e.positionSec), String(e.at)]);
}

/** `entries` with `entry` in, replacing its address's entry, capped. */
export function upsertNfxHistory(
  entries: readonly NfxHistoryEntry[],
  entry: NfxHistoryEntry,
): NfxHistoryEntry[] {
  return newestFirst([entry, ...entries.filter((e) => e.address !== entry.address)]);
}

/** `entries` without `address`'s entry. */
export function withoutNfxHistory(
  entries: readonly NfxHistoryEntry[],
  address: NfxAddress,
): NfxHistoryEntry[] {
  return entries.filter((e) => e.address !== address);
}

function newestFirst(entries: readonly NfxHistoryEntry[]): NfxHistoryEntry[] {
  const seen = new Set<string>();
  const out: NfxHistoryEntry[] = [];
  for (const e of [...entries].sort((a, b) => b.at - a.at)) {
    if (seen.has(e.address)) continue;
    seen.add(e.address);
    out.push(e);
    if (out.length === MAX_NFX_HISTORY) break;
  }
  return out;
}

/**
 * What reading the history found: `none` (no event on the relays asked), `ok`, or `unreadable`
 * (no relay answered, or an event whose private items could not be decrypted now: no signer, a
 * signer that refused or failed, or a format this build does not read). Writing after `unreadable` would replace a list
 * nobody has read, so a writer must not.
 */
export interface NfxHistoryRead {
  readonly state: 'none' | 'ok' | 'unreadable';
  readonly entries: readonly NfxHistoryEntry[];
  /** The `created_at` of the event read (absent for `none`): a write replacing it is later. */
  readonly at?: UnixSeconds;
}

/** The signed-in user's NFX history, newest first. Signed out: `none`. */
export async function fetchNfxHistory(client: NostrClient): Promise<NfxHistoryRead> {
  const me = await client.me();
  if (me === null) return { state: 'none', entries: [] };
  const set = await fetchSet(client, me, NostrKind.AppData, NFX_HISTORY_D);
  if (set === null) return { state: client.readsUnanswered ? 'unreadable' : 'none', entries: [] };
  const at = set.event.created_at as UnixSeconds;
  if (set.privateStatus === 'none') return { state: 'ok', entries: [], at };
  if (set.privateStatus !== 'decrypted') return { state: 'unreadable', entries: [], at };
  return { state: 'ok', entries: parseNfxHistoryItems(set.privateItems), at };
}

/**
 * Replace the signed-in user's NFX history with `entries` (one event; private items only), made
 * later than `after` (the `created_at` of the list it replaces), so two changes within one second
 * do not tie. Resolves the event's `created_at`.
 */
export async function publishNfxHistory(
  client: NostrClient,
  entries: readonly NfxHistoryEntry[],
  after?: UnixSeconds,
): Promise<UnixSeconds> {
  const ev = await publishSet(
    client,
    {
      kind: NostrKind.AppData,
      d: NFX_HISTORY_D,
      publicItems: [],
      privateItems: nfxHistoryItems(entries),
    },
    after,
  );
  return ev.created_at as UnixSeconds;
}
