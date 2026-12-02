/**
 * Contracts v21 (ADR 0027): the NFX history on the host — the free videos the user watched for at
 * least a minute, each with how far they got.
 *
 * - **Signed in**, it is the user's private NIP-78 event (core's `fetchNfxHistory` and
 *   `publishNfxHistory`), so it follows the key to another device, readable by no relay.
 * - **Signed out**, it is `<userData>/nfx/history.json` on this device. The two are separate: a
 *   history kept signed out stays on the device and is not published when the user signs in.
 *
 * Every change is a read-modify-write of the whole list, one at a time (a chain), as the NIP-71
 * history's is. Two rules keep a write from losing what it did not read:
 *
 * - a list the signer cannot decrypt now (`unreadable`) is never written over: the change is
 *   refused (it rejects), so a caller does not go on as if it were made;
 * - when the relays return no event, or one older than the list this run last read or wrote (a
 *   relay that is behind), that list is the base: such a relay must not empty the history or
 *   bring back what a later change removed. A newer list is taken as it is, even an empty one.
 *
 * A change reads and publishes as one user: the one signed in when it was asked for. It is
 * refused if another user is signed in when its turn comes (a change waits for the one before
 * it), and `read` and `publish` refuse when the signer is someone else by then, so a list read for
 * one key is never published under another. A change asked for while signed out goes to this
 * device's file whoever is signed in later.
 */
import { join } from 'node:path';

import type { NfxAddress, NostrPubkey, NostrTag, UnixSeconds } from '@sovit/core';
import { nostr } from '@sovit/core';

import type { Logger } from '../log.js';
import { JsonFile } from '../settings/json-file.js';

export const NFX_HISTORY_FILE = 'history.json';

type Entry = nostr.NfxHistoryEntry;

/** A user's list and the `created_at` it was read or published at (`undefined`: not known). */
interface Snapshot {
  readonly entries: readonly Entry[];
  readonly at: UnixSeconds | undefined;
}

interface LocalHistoryFile {
  readonly v: 1;
  /** `nostr.nfxHistoryItems` form, oldest first. */
  readonly items: readonly NostrTag[];
}

function parseLocalHistory(raw: unknown): LocalHistoryFile | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const items = r['items'];
  if (r['v'] !== 1 || !Array.isArray(items) || items.length > 4 * 500) return null;
  const tags = items.filter(
    (t): t is NostrTag =>
      Array.isArray(t) && t.length <= 8 && t.every((x) => typeof x === 'string' && x.length <= 512),
  );
  return { v: 1, items: tags };
}

export interface NfxHistoryDeps {
  /** `<userData>/nfx`; absent: no history is kept while signed out. */
  readonly dir?: string;
  /** The signed-in user, or `null`. */
  readonly me: () => Promise<NostrPubkey | null>;
  /** `user`'s list from the relays; `unreadable` when the signer is not `user` now. */
  readonly read: (user: NostrPubkey) => Promise<nostr.NfxHistoryRead>;
  /**
   * Replace `user`'s list on the relays, later than `after` (the `created_at` of the newest list
   * known); resolves the new list's `created_at`. Throws (and sends nothing) when the signer is
   * not `user`.
   */
  readonly publish: (
    user: NostrPubkey,
    entries: readonly Entry[],
    after: UnixSeconds | undefined,
  ) => Promise<UnixSeconds>;
  readonly now: () => UnixSeconds;
  readonly log: Logger;
}

export class NfxHistory {
  private readonly d: NfxHistoryDeps;
  private readonly file: JsonFile<LocalHistoryFile> | null;
  /** Each user's list as last read or written in this run, with its time (see the header). */
  private readonly seen = new Map<NostrPubkey, Snapshot>();
  /** Bumped by every change that sets `seen`: a read begun before it must not set it after. */
  private writes = 0;
  /** The newest `created_at` known of each user's list (read or published): a publish is later. */
  private readonly at = new Map<NostrPubkey, UnixSeconds>();
  private chain: Promise<unknown> = Promise.resolve();

  constructor(d: NfxHistoryDeps) {
    this.d = d;
    this.file =
      d.dir === undefined
        ? null
        : new JsonFile(join(d.dir, NFX_HISTORY_FILE), parseLocalHistory, d.log);
  }

  /** The current list, newest first. Never throws for a relay or file it cannot read. */
  async entries(): Promise<readonly Entry[]> {
    const user = await this.d.me();
    if (user === null) return this.readLocal();
    const writes = this.writes;
    const r = await this.d.read(user).catch(() => null);
    if (r?.state === 'ok') {
      this.saw(user, r.at);
      if (this.older(user, r.at)) return this.seen.get(user)?.entries ?? [];
      // A change that finished meanwhile wrote a newer list than this read can have seen.
      if (this.writes === writes) this.seen.set(user, { entries: r.entries, at: r.at });
      return r.entries;
    }
    return this.seen.get(user)?.entries ?? [];
  }

  /**
   * Who a change asked for now is for. A caller that awaits something before asking passes it to
   * the change, so the change stays that user's whoever signs in meanwhile.
   */
  signedIn(): Promise<NostrPubkey | null> {
    return this.d.me();
  }

  /**
   * `address` was watched for a minute: in the list now, keeping a position it had. `as`: who it
   * is for (`signedIn()` when the watch was asked about); absent, the user signed in now.
   */
  markWatched(address: NfxAddress, as?: Promise<NostrPubkey | null>): Promise<void> {
    return this.change((list) => {
      const had = list.find((e) => e.address === address);
      return nostr.upsertNfxHistory(list, {
        address,
        positionSec: had?.positionSec ?? 0,
        at: this.d.now(),
      });
    }, as);
  }

  /** How far into `address` the viewer got; nothing for a video that is not in the list. */
  record(address: NfxAddress, positionSec: number): Promise<void> {
    return this.change((list) =>
      list.some((e) => e.address === address)
        ? nostr.upsertNfxHistory(list, {
            address,
            positionSec: nostr.nfxHistoryPosition(positionSec),
            at: this.d.now(),
          })
        : null,
    );
  }

  /** `address` out of the list. Resolves whether it was in it. */
  async forget(address: NfxAddress): Promise<boolean> {
    let was = false;
    await this.change((list) => {
      was = list.some((e) => e.address === address);
      return was ? nostr.withoutNfxHistory(list, address) : null;
    });
    return was;
  }

  /** One read-modify-write; `f` returns `null` for no change. */
  private change(
    f: (list: readonly Entry[]) => readonly Entry[] | null,
    as?: Promise<NostrPubkey | null>,
  ): Promise<void> {
    // Who it is for: the user signed in now (or when `as` was asked), not when its turn comes.
    const asked = as ?? this.d.me();
    void asked.catch(() => undefined);
    const run = this.chain.then(async () => {
      const user = await asked;
      if (user !== null && (await this.d.me()) !== user) {
        throw new Error('nfx history: the signed-in user changed');
      }
      if (user === null) {
        const next = f(await this.readLocal());
        if (next !== null && this.file !== null)
          await this.file.save({ v: 1, items: nostr.nfxHistoryItems(next) });
        return;
      }
      const r = await this.d.read(user);
      this.saw(user, r.at);
      if (r.state === 'unreadable') {
        this.d.log.warn('NFX history not changed: the stored list cannot be decrypted now');
        throw new Error('nfx history: the stored list cannot be read now');
      }
      const base: Snapshot =
        r.state === 'ok' && !this.older(user, r.at)
          ? { entries: r.entries, at: r.at }
          : (this.seen.get(user) ?? { entries: [], at: undefined });
      // What was read is kept before the publish: a failed publish must not leave an older base
      // for the next change to fall back on.
      this.writes += 1;
      this.seen.set(user, base);
      const next = f(base.entries);
      if (next === null) return;
      // Signed out, or another key, since the read: the list is not that user's to write.
      if ((await this.d.me()) !== user) throw new Error('nfx history: the signed-in user changed');
      const at = await this.d.publish(user, next, this.at.get(user));
      this.saw(user, at);
      this.writes += 1;
      this.seen.set(user, { entries: next, at });
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** Whether a list read at `at` is older than the one this run last read or wrote for `user`. */
  private older(user: NostrPubkey, at: UnixSeconds | undefined): boolean {
    const had = this.seen.get(user)?.at;
    return at !== undefined && had !== undefined && at < had;
  }

  private saw(user: NostrPubkey, at: UnixSeconds | undefined): void {
    if (at !== undefined && at > (this.at.get(user) ?? -1)) this.at.set(user, at);
  }

  private async readLocal(): Promise<readonly Entry[]> {
    if (this.file === null) return [];
    const r = await this.file.load();
    return r.kind === 'ok' ? nostr.parseNfxHistoryItems(r.value.items) : [];
  }
}
