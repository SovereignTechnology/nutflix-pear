/**
 * Persisted ban list keyed on BOTH the Noise public key (transport identity, what
 * hyperswarm's firewall sees) and the Nostr pubkey (payment identity bound in `HELLO`).
 * Spike S-A finding 6 / SECURITY.md invariant 6: a banned peer must be refused on either.
 *
 * File: `<dataDir>/bans.json`. Reloaded on start. Writes are serialised and atomic.
 */
import type { BanEntry, NostrPubkey, UnixSeconds } from '@sovit/core';

import type { SeederCrypto } from '../adapters/crypto.js';
import type { SeederFs } from '../adapters/fs.js';
import { fromHex, isHex, toHex } from '../util/hex.js';
import { JsonStore } from './json-store.js';

export const BAN_FILE = 'bans.json' as const;

export interface PersistedBan {
  readonly pubkey: string | null;
  readonly noiseKey: string | null;
  readonly reason: string;
  readonly at: number;
}

interface BanFile {
  readonly version: 1;
  readonly bans: readonly PersistedBan[];
}

function validateBanFile(raw: unknown): BanFile | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  if (o['version'] !== 1 || !Array.isArray(o['bans'])) return null;
  const bans: PersistedBan[] = [];
  for (const b of o['bans'] as unknown[]) {
    if (typeof b !== 'object' || b === null) return null;
    const e = b as Record<string, unknown>;
    const pubkey = e['pubkey'];
    const noiseKey = e['noiseKey'];
    if (pubkey !== null && (typeof pubkey !== 'string' || !isHex(pubkey, 32))) return null;
    if (noiseKey !== null && (typeof noiseKey !== 'string' || !isHex(noiseKey, 32))) return null;
    if (pubkey === null && noiseKey === null) return null;
    if (typeof e['reason'] !== 'string' || typeof e['at'] !== 'number') return null;
    bans.push({
      pubkey,
      noiseKey,
      reason: e['reason'],
      at: e['at'],
    });
  }
  return { version: 1, bans };
}

/** `Map.set` leaves a key that is there already at its old place. */
function setLast<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
}

export interface BanListOptions {
  readonly fs: SeederFs;
  readonly crypto: SeederCrypto;
  readonly dataDir: string;
  readonly now?: () => UnixSeconds;
}

export class BanList {
  /**
   * The last ban of each pair of account and device. All three maps are in the order the bans were
   * made, which `at` (seconds) cannot tell; so is the file.
   */
  private readonly records = new Map<string, PersistedBan>();
  private readonly byPubkey = new Map<string, PersistedBan>();
  private readonly byNoise = new Map<string, PersistedBan>();
  private readonly store: JsonStore<BanFile>;
  private readonly now: () => UnixSeconds;
  private writeChain: Promise<void> = Promise.resolve();
  private loaded = false;
  private closed = false;
  /** True if the file on disk was unparseable and has been ignored (caller logs it). */
  corruptOnLoad = false;
  /** Why the last write failed, if it did (caller logs it; bans stay effective in memory). */
  lastPersistError: Error | null = null;

  constructor(opts: BanListOptions) {
    this.store = new JsonStore<BanFile>(
      opts.fs,
      opts.crypto,
      opts.fs.join(opts.dataDir, BAN_FILE),
      validateBanFile,
      () => ({ version: 1, bans: [] }),
    );
    this.now = opts.now ?? ((): UnixSeconds => Math.floor(Date.now() / 1000) as UnixSeconds);
  }

  async load(): Promise<void> {
    const { value, corrupt } = await this.store.load();
    this.corruptOnLoad = corrupt;
    this.clear();
    for (const b of value.bans) this.index(b);
    this.loaded = true;
  }

  /** Ban by Nostr pubkey and/or Noise key. At least one must be given. Persists. */
  ban(entry: {
    readonly pubkey?: NostrPubkey | null;
    readonly noiseKey?: Uint8Array | null;
    readonly reason: string;
  }): PersistedBan {
    this.assertLoaded();
    const pubkey = entry.pubkey ?? null;
    const noiseKey = entry.noiseKey ? toHex(entry.noiseKey) : null;
    if (pubkey === null && noiseKey === null) throw new Error('ban needs a pubkey or a noise key');
    const b: PersistedBan = { pubkey, noiseKey, reason: entry.reason, at: this.now() };
    this.index(b);
    this.persist();
    return b;
  }

  /**
   * What an unban of `key` lifts, `key` itself included: an account with every device it was banned
   * on, a device (in hex) with the accounts that were banned on it and their other devices.
   */
  linked(key: { readonly pubkey?: NostrPubkey; readonly noiseKey?: Uint8Array }): {
    readonly accounts: ReadonlySet<string>;
    readonly devices: ReadonlySet<string>;
  } {
    const accounts = new Set<string>(key.pubkey !== undefined ? [key.pubkey] : []);
    const devices = new Set<string>(key.noiseKey !== undefined ? [toHex(key.noiseKey)] : []);
    const both = [...this.records.values()].flatMap(({ pubkey, noiseKey }) =>
      pubkey !== null && noiseKey !== null ? [{ pubkey, noiseKey }] : [],
    );
    for (const b of both) if (devices.has(b.noiseKey)) accounts.add(b.pubkey);
    for (const b of both) if (accounts.has(b.pubkey)) devices.add(b.noiseKey);
    return { accounts, devices };
  }

  /**
   * Lifts every ban of what is `linked()` to `key`. Another account that was banned on one of the
   * devices stays banned itself; the device does not. Persists.
   */
  unban(key: { readonly pubkey?: NostrPubkey; readonly noiseKey?: Uint8Array }): boolean {
    this.assertLoaded();
    const { accounts, devices } = this.linked(key);
    const all = this.entries();
    this.clear();
    let lifted = false;
    for (const b of all) {
      const account = b.pubkey !== null && accounts.has(b.pubkey);
      const device = b.noiseKey !== null && devices.has(b.noiseKey);
      if (account || device) lifted = true;
      if (!account && !device) this.index(b);
      else if (!account && b.pubkey !== null) this.index({ ...b, noiseKey: null });
    }
    if (lifted) this.persist();
    return lifted;
  }

  isPubkeyBanned(pubkey: string): boolean {
    return this.byPubkey.has(pubkey);
  }

  entryFor(pubkey: string): PersistedBan | undefined {
    return this.byPubkey.get(pubkey);
  }

  isNoiseBanned(noiseKey: Uint8Array | string): boolean {
    return this.byNoise.has(typeof noiseKey === 'string' ? noiseKey : toHex(noiseKey));
  }

  /** hyperswarm `firewall` predicate: `true` = reject. */
  readonly firewall = (remotePublicKey: Uint8Array): boolean => this.isNoiseBanned(remotePublicKey);

  entries(): readonly PersistedBan[] {
    return [...this.records.values()];
  }

  /** Contract-shaped view (`PaymentEngineSeeder.bans()`): each banned account once, its newest ban. */
  asBanEntries(): readonly BanEntry[] {
    return [...this.byPubkey.values()]
      .sort((a, b) => a.at - b.at)
      .map((b) => ({
        pubkey: b.pubkey as NostrPubkey,
        reason: b.reason,
        at: b.at as UnixSeconds,
        ...(b.noiseKey !== null ? { noiseKey: fromHex(b.noiseKey) } : {}),
      }));
  }

  /** Resolves once every ban issued so far has hit the disk. */
  flushed(): Promise<void> {
    return this.writeChain;
  }

  /**
   * Resolves once every ban is on disk, also those that come meanwhile. From then on nothing is
   * written: a late ban counts in this process only. The file may belong to the next seeder by then,
   * and a write would replace its bans with the ones of here.
   */
  async close(): Promise<void> {
    let written: Promise<void>;
    do {
      written = this.writeChain;
      await written;
    } while (written !== this.writeChain);
    this.closed = true;
  }

  private clear(): void {
    this.records.clear();
    this.byPubkey.clear();
    this.byNoise.clear();
  }

  private index(b: PersistedBan): void {
    setLast(this.records, JSON.stringify([b.pubkey, b.noiseKey]), b);
    if (b.pubkey !== null) setLast(this.byPubkey, b.pubkey, b);
    if (b.noiseKey !== null) setLast(this.byNoise, b.noiseKey, b);
  }

  private persist(): void {
    if (this.closed) return;
    const snapshot: BanFile = { version: 1, bans: this.entries() };
    this.writeChain = this.writeChain
      .then(() => this.store.save(snapshot))
      .then(() => {
        this.lastPersistError = null; // each write has all bans
      })
      .catch((err: unknown) => {
        this.lastPersistError = err instanceof Error ? err : new Error(String(err));
      });
  }

  private assertLoaded(): void {
    // Never clobber a file we have not read yet.
    if (!this.loaded) throw new Error('BanList: call load() before mutating');
  }
}
