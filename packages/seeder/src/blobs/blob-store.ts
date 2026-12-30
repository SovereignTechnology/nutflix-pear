/**
 * BlobStore — Corestore + one Hyperblobs per named core, sha256 CAS index, disk cap.
 *
 * Put flow (`putBytes` / `putStream`): hash → dedupe against the index → reserve disk cap
 * → chunk into `blockSize` blocks through `Hyperblobs.createWriteStream()`, hashed again as they
 * are written → commit index, saved before the put is answered. A put that fails on the way, or is
 * stopped by `close()`, clears the blocks it wrote; puts of the same bytes at once are one write.
 * If the process dies meanwhile they stay, and no later start clears them: blocks that no entry
 * names may as well be a profile image, or a video whose index file could not be read.
 * For files the hash pass streams the file once before the write pass (two reads, zero
 * risk of writing a duplicate or overshooting the cap). The second `source()` is opened
 * LAZILY, only once the write pass actually starts: on the dedupe / disk-cap early returns
 * no second read stream exists, so a caller that unlinks the file right after the result
 * cannot leave an orphaned `createReadStream` behind to raise an uncaught ENOENT (found by
 * L3, docs/archive/lanes/L3.md).
 *
 * Lane W8b-p2p (round-8 review, LOW): opens of one core share ONE Hypercore session. Two callers
 * opening the same core at once (two thumbnails of one profile core) used to get two sessions:
 * the seeder's upload gate moved to the second, `closeCoreByKey` closed only the second, and the
 * first stayed open and replicating with no gate — served, uncounted, unannounced. Now a caller
 * joins the open in flight (by name, or by key), and an open that finds the core registered under
 * the other form meanwhile closes its own session and returns the registered one.
 *
 * Lane W8b-p2p, round 9 (F57): only a core this store has OPEN replicates to a remote that asks
 * for it — see `GatedCorestore`.
 */
import type { CoreKeyHex, HyperblobId, Sha256Hex } from '@sovit/core';
import Corestore from 'corestore';
import Hyperblobs from 'hyperblobs';
import type { BlobReadStream, BlobWriteStream } from 'hyperblobs';
import type Hypercore from 'hypercore';
import type { ProtocolMuxer, ReplicationStream, ReplicationStreamOptions } from 'hypercore';

import type { SeederCrypto } from '../adapters/crypto.js';
import type { SeederFs } from '../adapters/fs.js';
import type { Logger } from '../log/logger.js';
import type { CasEntry, CasIndex } from '../store/cas-index.js';
import type { DiskCap } from '../store/disk-cap.js';
import { bytesEqual, fromHex, toHex } from '../util/hex.js';

export const DEFAULT_CORE_NAME = 'blobs' as const;

/** The Protomux protocol Hypercore replicates on (hypercore 11.35.3 `lib/replicator.js`). */
const HYPERCORE_PROTOCOL = 'hypercore/alpha';

/**
 * How long `close` waits for the puts it stops. They end at once unless the core itself hangs: one
 * that Hypercore is still recovering takes no block until it is closed. Well below the 10 s after
 * which the desktop worker exits by force, of which its play sessions may have used 5 s.
 */
const CLOSE_WAIT_MS = 3_000;

const CLOSED = 'the store is closed';

/**
 * Lane W8b-p2p, round 9 (F57): the Corestore every seeder replicates — the desktop worker's
 * `PeerNode`, the daemon's swarm and the gateway (WS bridge and swarm) all call `replicate` on it.
 *
 * Corestore 7.12.2's `replicate` pairs a catch-all `hypercore/alpha` handler on the connection's
 * Protomux (`ondiscoverykey` → `_attachMaybe`): when a remote opens a channel for a discovery key
 * no local core is attached for, it opens ANY core in storage under that key
 * (`storage.hasCore`, `_openCore`) and attaches that core's replicator to the connection. Such a
 * core has no Hypercore session, so no `upload` listener: `BlobStore.onCoreOpened` never ran, the
 * seeder's upload gate never sees its blocks, no `PRICE` precedes them and nothing is counted —
 * and Hypercore serves them anyway (`Peer.isActive()` checks only paused / removed / frozen, and a
 * core with a peer attached is never idle). After a restart every sold core in storage was served
 * that way, free, to any connected peer that knew its key.
 *
 * Here that catch-all is replaced on every stream, right after Corestore installs it (`pair` under
 * the same key replaces the handler, protomux 3.11.0): a remote may open only a core this store
 * has open through `BlobStore` — its session carries the gate — and gets it through Hypercore's
 * public `replicate(muxer)`. Anything else is refused: the handler attaches nothing and Protomux
 * rejects the channel. Opening that core later (a play, an upload) attaches it to every live
 * stream through Corestore's own `ondownloading` path, gated.
 *
 * A core that is already open reached through the old path was never the problem: it is the same
 * Hypercore `Core` object, and `upload` / `peer-add` are emitted to every session of it that
 * listens (`core.monitors`) — the gate's session among them.
 */
class GatedCorestore extends Corestore {
  constructor(
    storage: string,
    private readonly servedCore: (discoveryKey: Uint8Array) => Hypercore | null,
  ) {
    super(storage);
  }

  override replicate(
    isInitiator: boolean | ReplicationStream,
    opts?: ReplicationStreamOptions,
  ): ReplicationStream {
    const stream = super.replicate(isInitiator, opts);
    const mux: unknown = stream.noiseStream.userData;
    if (!isProtocolMuxer(mux)) {
      // Fail closed: without the connection's muxer the catch-all cannot be replaced.
      stream.destroy(new Error('replication stream without a protocol muxer'));
      return stream;
    }
    mux.pair({ protocol: HYPERCORE_PROTOCOL }, (discoveryKey) => {
      if (!(discoveryKey instanceof Uint8Array) || discoveryKey.byteLength !== 32) return;
      const core = this.servedCore(discoveryKey);
      if (core !== null) core.replicate(mux);
    });
    return stream;
  }
}

function isProtocolMuxer(m: unknown): m is ProtocolMuxer {
  if (typeof m !== 'object' || m === null) return false;
  const x = m as { isProtomux?: unknown; pair?: unknown };
  return x.isProtomux === true && typeof x.pair === 'function';
}

export interface SeedCore {
  readonly name: string;
  readonly core: Hypercore;
  readonly blobs: Hyperblobs;
  readonly keyHex: CoreKeyHex;
}

export type PutError =
  | { readonly code: 'disk-cap'; readonly needed: number; readonly free: number }
  | { readonly code: 'size-mismatch'; readonly declared: number; readonly actual: number }
  | { readonly code: 'not-a-file'; readonly path: string }
  | { readonly code: 'write-failed'; readonly message: string };

export type PutResult =
  | { readonly ok: true; readonly entry: CasEntry; readonly deduplicated: boolean }
  | { readonly ok: false; readonly error: PutError };

const writeFailed = (err: unknown): PutResult => ({
  ok: false,
  error: { code: 'write-failed', message: err instanceof Error ? err.message : String(err) },
});

export interface PutOptions {
  readonly core?: string;
  readonly mime?: string;
  /**
   * Called when the disk cap has reserved room for the bytes, before the first of them is written.
   * Not for bytes that are stored already, or that do not fit.
   */
  readonly onReserved?: () => void;
}

/** Options of one `openCore` call. */
export interface OpenCoreOptions {
  /**
   * Called once, when THIS call opened the core: after it is ready and registered, before
   * `onCoreOpened` (the seeder's upload gate, and the terms it says to peers already paired) —
   * e.g. to mark it served free first. A caller that joins an open in flight gets that open's
   * core without its own hook running.
   */
  readonly beforeOpened?: (c: SeedCore) => void;
}

export interface BlobStoreOptions {
  readonly storageDir: string;
  readonly blockSize: number;
  readonly fs: SeederFs;
  readonly crypto: SeederCrypto;
  readonly index: CasIndex;
  readonly diskCap: DiskCap;
  readonly logger: Logger;
  /** Called for every core the store opens (the seeder attaches the upload gate + swarm join). */
  readonly onCoreOpened?: (c: SeedCore) => void;
  /**
   * Called when `closeCoreByKey` closes a core, before its session closes (the seeder detaches
   * that session's upload gate; a reopen gets a new session and a new gate — fix round 4).
   */
  readonly onCoreClosed?: (c: SeedCore) => void;
}

export class BlobStore {
  /** Gated (F57): a remote is served only the cores this store has open — `GatedCorestore`. */
  readonly store: Corestore;
  private readonly cores = new Map<string, SeedCore>();
  private readonly byKey = new Map<string, SeedCore>();
  /** Opens in flight, by name (`key:<hex>` for a key): concurrent callers share one (W8b-p2p). */
  private readonly opening = new Map<string, Promise<SeedCore>>();
  /** Puts and removals under way, by sha256. */
  private readonly busy = new Map<string, Promise<unknown>>();
  /** Blobs that are off the index, but not off the disk yet. */
  private readonly leaving = new Map<string, CasEntry>();
  /** The streams that the puts under way write to. */
  private readonly writing = new Set<BlobWriteStream>();
  private readonly log: Logger;
  private closed = false;
  /** Rejects when the store closes: for a wait that leaves nothing to clear. */
  private readonly closing: Promise<never>;
  private stopWaits: (reason: Error) => void = () => undefined;

  constructor(private readonly opts: BlobStoreOptions) {
    this.closing = new Promise<never>((_, reject) => {
      this.stopWaits = reject;
    });
    this.closing.catch(() => undefined);
    this.store = new GatedCorestore(opts.storageDir, (discoveryKey) =>
      this.servedCore(discoveryKey),
    );
    this.log = opts.logger.child({ component: 'blobs' });
  }

  /**
   * F57: the session of the core a remote names by `discoveryKey`, when this store has it open
   * (`openCore` / `openCoreByKey`, which hand it to `onCoreOpened` — the seeder's upload gate — in
   * the same tick they register it), else `null`: that core is not served.
   */
  private servedCore(discoveryKey: Uint8Array): Hypercore | null {
    if (this.closed) return null;
    for (const sc of this.byKey.values())
      if (!sc.core.closed && bytesEqual(sc.core.discoveryKey, discoveryKey)) return sc.core;
    return null;
  }

  get blockSize(): number {
    return this.opts.blockSize;
  }

  async ready(): Promise<void> {
    await this.store.ready();
  }

  /**
   * Open (or create) a named core and its Hyperblobs. Idempotent; concurrent calls share one open
   * (and one session). A core already open by key under that key takes the name (a core this
   * store writes to is never closed as a replica).
   */
  openCore(name: string = DEFAULT_CORE_NAME, opts: OpenCoreOptions = {}): Promise<SeedCore> {
    const existing = this.cores.get(name);
    if (existing) return Promise.resolve(existing);
    return this.shared(name, async () => {
      const core = await this.whenReady(this.store.get({ name }));
      const keyHex = toHex(core.key) as CoreKeyHex;
      const raced = this.byKey.get(keyHex);
      const sc: SeedCore =
        raced === undefined
          ? { name, core, blobs: new Hyperblobs(core, { blockSize: this.opts.blockSize }), keyHex }
          : { ...raced, name };
      if (raced !== undefined) {
        // Opened by key meanwhile: that session stays the only one, now under its name.
        await core.close().catch(() => undefined);
        this.cores.delete(raced.name);
        this.cores.set(name, sc);
        this.byKey.set(keyHex, sc);
        return sc;
      }
      await this.register(sc, opts.beforeOpened);
      this.log.info('core opened', { name, core: keyHex, length: core.length });
      return sc;
    });
  }

  /**
   * Open a core by key (read-only replica, e.g. a gateway fetching upstream). Concurrent calls
   * share one open (and one session); a core open by name already is returned as it is.
   */
  openCoreByKey(key: Uint8Array): Promise<SeedCore> {
    const hex = toHex(key);
    const existing = this.byKey.get(hex);
    if (existing) return Promise.resolve(existing);
    return this.shared(`key:${hex}`, async () => {
      const core = await this.whenReady(this.store.get({ key }));
      const raced = this.byKey.get(hex);
      if (raced !== undefined) {
        // Opened by name meanwhile: that session stays the only one.
        await core.close().catch(() => undefined);
        return raced;
      }
      const blobs = new Hyperblobs(core, { blockSize: this.opts.blockSize });
      const sc: SeedCore = { name: `key:${hex}`, core, blobs, keyHex: hex as CoreKeyHex };
      await this.register(sc);
      return sc;
    });
  }

  /**
   * Makes a core just opened one that is served, and runs its hooks in the same tick. One whose
   * hooks throw has no upload gate: it is closed again, and the next caller opens it afresh.
   */
  private async register(sc: SeedCore, beforeOpened?: (c: SeedCore) => void): Promise<void> {
    this.cores.set(sc.name, sc);
    this.byKey.set(sc.keyHex, sc);
    try {
      beforeOpened?.(sc);
      this.opts.onCoreOpened?.(sc);
    } catch (err) {
      this.cores.delete(sc.name);
      this.byKey.delete(sc.keyHex);
      await sc.core.close().catch(() => undefined);
      throw err;
    }
  }

  /** The open of `id` in flight, or `open()` started as it (lane W8b-p2p). */
  private shared(id: string, open: () => Promise<SeedCore>): Promise<SeedCore> {
    const pending = this.opening.get(id);
    if (pending !== undefined) return pending;
    const p = open().finally(() => {
      if (this.opening.get(id) === p) this.opening.delete(id);
    });
    this.opening.set(id, p);
    return p;
  }

  /** `core` once ready; a session that fails to open is closed (a retry opens a fresh one). */
  private async whenReady(core: Hypercore): Promise<Hypercore> {
    try {
      await core.ready();
    } catch (err) {
      await core.close().catch(() => undefined);
      throw err;
    }
    return core;
  }

  coreByKey(keyHex: string): SeedCore | undefined {
    return this.byKey.get(keyHex);
  }

  /**
   * ADR 0015: close a replica opened with `openCoreByKey` (a profile core read only for display),
   * so the corestore stops replicating — and serving — it. Refuses a core this store writes to.
   */
  async closeCoreByKey(keyHex: string): Promise<void> {
    const sc = this.byKey.get(keyHex);
    if (sc === undefined) return;
    if (sc.name !== `key:${keyHex}`) throw new Error('refusing to close a core opened by name');
    this.byKey.delete(keyHex);
    this.cores.delete(sc.name);
    this.opts.onCoreClosed?.(sc);
    await sc.core.close();
  }

  openCores(): readonly SeedCore[] {
    return [...this.cores.values()];
  }

  async putBytes(bytes: Uint8Array, opts: PutOptions = {}): Promise<PutResult> {
    const h = this.opts.crypto.createSha256();
    h.update(bytes);
    const sha = h.digestHex() as Sha256Hex;
    return this.writeHashed(sha, bytes.byteLength, () => [bytes], opts);
  }

  /** `source` must be re-iterable if it is a file; `size` is enforced. */
  async putStream(
    source: () => AsyncIterable<Uint8Array>,
    size: number,
    opts: PutOptions = {},
  ): Promise<PutResult> {
    const h = this.opts.crypto.createSha256();
    let seen = 0;
    for await (const chunk of source()) {
      h.update(chunk);
      seen += chunk.byteLength;
    }
    if (seen !== size)
      return { ok: false, error: { code: 'size-mismatch', declared: size, actual: seen } };
    const sha = h.digestHex() as Sha256Hex;
    return this.writeHashed(sha, size, source, opts);
  }

  async putFile(path: string, opts: PutOptions = {}): Promise<PutResult> {
    const st = await this.opts.fs.stat(path);
    if (!st?.isFile) return { ok: false, error: { code: 'not-a-file', path } };
    return this.putStream(() => this.opts.fs.readStream(path), st.size, opts);
  }

  has(sha256: string): boolean {
    return this.opts.index.has(sha256);
  }

  entry(sha256: string): CasEntry | undefined {
    return this.opts.index.get(sha256);
  }

  /**
   * The entry of a blob that is stored for good: one that the index file names. Waits for a put or
   * a removal of it, and saves an entry that one of those left unsaved. `entry` also finds one whose
   * put may still fail, which clears its blocks.
   */
  async stored(sha256: string): Promise<CasEntry | undefined> {
    return this.inTurn(sha256.toLowerCase(), async () => {
      const e = this.opts.index.get(sha256);
      if (e === undefined) return undefined;
      try {
        await this.saveLeftBehind(e);
        return e;
      } catch {
        return undefined;
      }
    });
  }

  /** What a blob takes of the disk cap: 0 once its removal is done, not while it is under way. */
  bytesOf(sha256: string): number {
    const e = this.opts.index.get(sha256) ?? this.leaving.get(sha256.toLowerCase());
    return e?.size ?? 0;
  }

  /** Read a whole blob by sha256 (null if unknown or not locally available). */
  async get(sha256: string, opts?: { readonly wait?: boolean }): Promise<Uint8Array | null> {
    const e = this.opts.index.get(sha256);
    if (!e) return null;
    const sc = this.byKey.get(e.coreKey);
    if (!sc) return null;
    return sc.blobs.get(e.blob, { wait: opts?.wait ?? false });
  }

  /** Range read as a stream (what the Blossom `GET /<sha256>` with `Range` needs). `end` is INCLUSIVE (Hyperblobs semantics). */
  createReadStream(
    sha256: string,
    opts?: { readonly start?: number; readonly end?: number; readonly wait?: boolean },
  ): BlobReadStream | null {
    const e = this.opts.index.get(sha256);
    if (!e) return null;
    const sc = this.byKey.get(e.coreKey);
    if (!sc) return null;
    return sc.blobs.createReadStream(e.blob, {
      wait: opts?.wait ?? false,
      ...(opts?.start !== undefined ? { start: opts.start } : {}),
      ...(opts?.end !== undefined ? { end: opts.end } : {}),
    });
  }

  /**
   * Drop the index entry, clear the blob's blocks locally, free the cap. Rejects when that fails:
   * the blob is then still indexed and counted, and can be removed later. Blocks whose entry is
   * gone from the file are found by nobody after a restart: that happens if the process dies before
   * they are cleared, or if clearing them fails and the entry cannot be saved again either.
   */
  async remove(sha256: string): Promise<boolean> {
    const sha = sha256.toLowerCase();
    // The blob that is there now, not one of the same bytes that is put while this waits its turn.
    const e = this.opts.index.get(sha) ?? this.leaving.get(sha);
    if (!e) return false;
    return this.inTurn(sha, async () => {
      if (this.opts.index.get(sha) !== e) return false;
      this.assertOpen();
      await this.drop(e);
      this.log.info('blob removed', { sha256: e.sha256, size: e.size });
      return true;
    });
  }

  /**
   * Take a blob out of the index, off the disk and out of the cap. If that fails on the way its
   * entry is put back: what is still on the disk stays counted, and can be removed later.
   */
  private async drop(e: CasEntry): Promise<void> {
    const { index } = this.opts;
    this.leaving.set(e.sha256, e);
    index.remove(e.sha256);
    try {
      // Named in the file without its blocks, the blob would be unreadable after a restart, and a
      // new put of its bytes would find it there and store nothing. A blob whose own put could not
      // save it may be in there all the same: a later save of another put named it too.
      await index.flushed();
      if (index.isSaved(e))
        throw index.lastPersistError ?? new Error('the index file still names the blob');
      await this.clearBlocks(e);
    } catch (err) {
      index.restore(e);
      throw err;
    } finally {
      this.leaving.delete(e.sha256);
    }
    this.opts.diskCap.free(e.size);
  }

  /**
   * An entry that is not in the index file: a put or a removal of it failed half-way, and its blocks
   * could not be cleared. Or one that a save asked for during that removal, and waiting since, is
   * about to take out. Saving it is all that is left to do, and takes no more room.
   */
  private async saveLeftBehind(e: CasEntry): Promise<void> {
    const { index } = this.opts;
    // Not for a save of other blobs: that one names it too, and can take for ever.
    if (index.staysSaved(e)) return;
    this.assertOpen();
    index.restore(e);
    await Promise.race([index.flushed(), this.closing]);
    // This save can fail after the one before it has named the entry: then nothing is missing.
    if (!index.staysSaved(e))
      throw index.lastPersistError ?? new Error('the index file does not name the blob');
  }

  /** Rejects only if the blocks are still there. */
  private async clearBlocks(e: CasEntry): Promise<void> {
    const { core, blobs } = await this.openCoreByKey(fromHex(e.coreKey));
    try {
      await blobs.clear(e.blob);
    } catch (err) {
      // Hypercore clears all of them or none, but saves its hints after that, which can fail too.
      if (await core.has(e.blob.blockOffset)) throw err;
    }
  }

  /** Blocks that no entry names. Those that cannot be cleared stay, and only the log says so. */
  private async clearLeftover(sc: SeedCore, id: HyperblobId): Promise<void> {
    await sc.blobs.clear(id).catch((error: unknown) => {
      this.log.error('blocks of a failed write were not cleared', { core: sc.keyHex, error });
    });
  }

  /**
   * Stop the puts under way, and give them the time to clear what they wrote: once their cores are
   * closed nothing can, and nothing finds those blocks again.
   */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.stopWaits(new Error(CLOSED));
    for (const ws of this.writing) ws.destroy(new Error(CLOSED));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = await Promise.race([
      Promise.allSettled([...this.busy.values()]).then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => {
          resolve(true);
        }, CLOSE_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
    if (late) this.log.warn('a put did not stop in time: blocks it wrote may be left behind');
    for (const sc of this.cores.values()) await sc.core.close();
    this.cores.clear();
    this.byKey.clear();
    await this.store.close();
  }

  private assertOpen(): void {
    if (this.closed) throw new Error(CLOSED);
  }

  /** Until no put or removal of these bytes is under way. */
  private async idle(sha: string): Promise<void> {
    for (let other = this.busy.get(sha); other !== undefined; other = this.busy.get(sha))
      await other.catch(() => undefined);
  }

  /** One put or removal of the same bytes at a time: the next one finds what this one has left. */
  private async inTurn<T>(sha: string, work: () => Promise<T>): Promise<T> {
    // Checked and taken without a wait between the two, or two callers take the same turn.
    while (this.busy.has(sha)) await this.idle(sha);
    const mine = work().finally(() => this.busy.delete(sha));
    this.busy.set(sha, mine);
    return mine;
  }

  /**
   * A put that comes while the same bytes are being put waits, then takes the entry, or writes the
   * bytes itself if that put failed. `open` is called at most once, and only when the write pass
   * really starts.
   */
  private async writeHashed(
    sha: Sha256Hex,
    size: number,
    open: () => Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
    opts: PutOptions,
  ): Promise<PutResult> {
    return this.inTurn<PutResult>(sha, async () => {
      if (this.closed) return writeFailed(new Error(CLOSED));
      const dup = this.opts.index.get(sha);
      if (!dup) return this.writeNew(sha, size, open, opts);
      try {
        await this.saveLeftBehind(dup);
      } catch (err) {
        return writeFailed(err);
      }
      return { ok: true, entry: dup, deduplicated: true };
    });
  }

  private async writeNew(
    sha: Sha256Hex,
    size: number,
    open: () => Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
    opts: PutOptions,
  ): Promise<PutResult> {
    const reservation = this.opts.diskCap.reserve(size);
    if (reservation === null) {
      this.log.warn('disk cap reached — refusing blob', {
        sha256: sha,
        needed: size,
        free: this.opts.diskCap.freeBytes,
      });
      return {
        ok: false,
        error: { code: 'disk-cap', needed: size, free: this.opts.diskCap.freeBytes },
      };
    }

    let entry: CasEntry | null = null;
    try {
      opts.onReserved?.();
      this.assertOpen();
      const sc = await this.openCore(opts.core ?? DEFAULT_CORE_NAME);
      this.assertOpen();
      const { id, sha256 } = await this.writeBlocks(sc, open());
      if (id.byteLength !== size) {
        await this.clearLeftover(sc, id);
        reservation.release();
        return {
          ok: false,
          error: { code: 'size-mismatch', declared: size, actual: id.byteLength },
        };
      }
      if (sha256 !== sha) {
        await this.clearLeftover(sc, id);
        throw new Error('the bytes changed while they were being stored');
      }
      reservation.commit();
      entry = this.opts.index.add({
        sha256: sha,
        coreKey: sc.keyHex,
        blob: id,
        size,
        ...(opts.mime !== undefined ? { mime: opts.mime } : {}),
      });
      // After a restart the index is all that knows of the blob.
      await this.opts.index.saved();
      this.log.info('blob stored', {
        sha256: sha,
        core: sc.keyHex,
        blocks: id.blockLength,
        size,
      });
      return { ok: true, entry, deduplicated: false };
    } catch (err) {
      reservation.release();
      // Stored already, but not saved in the index.
      if (entry !== null && (await this.keptAnyway(entry))) {
        this.log.warn('blob stored, after a save of the index had failed', {
          sha256: sha,
          error: err,
        });
        return { ok: true, entry, deduplicated: false };
      }
      this.log.error('blob write failed', { sha256: sha, error: err });
      return writeFailed(err);
    }
  }

  /**
   * Undo a put that could not save its entry. True if the blob is stored for good all the same: it
   * could not be taken back, and the index file names it, by a save of another put or by the one
   * that puts the entry back. Then the put has worked, and its caller has to know: the blob is
   * served, counted, and belongs to somebody.
   */
  private async keptAnyway(e: CasEntry): Promise<boolean> {
    const { index } = this.opts;
    try {
      await this.drop(e);
      return false;
    } catch (error) {
      await index.flushed();
      if (index.staysSaved(e)) return true;
      this.log.error('blocks of a blob that was not saved were not cleared', {
        sha256: e.sha256,
        error,
      });
      return false;
    }
  }

  /**
   * Chunk arbitrary input into exactly `blockSize` blocks (Hyperblobs writes 1 block per write),
   * and hash what is written. A write that fails clears the blocks it had appended.
   */
  private async writeBlocks(
    sc: SeedCore,
    source: Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
  ): Promise<{ readonly id: HyperblobId; readonly sha256: Sha256Hex }> {
    const ws: BlobWriteStream = sc.blobs.createWriteStream();
    this.writing.add(ws);
    const hash = this.opts.crypto.createSha256();
    // The stream has the core for itself from `open`, when its id gets its first block, to `close`:
    // the length read there is still the end of its own blocks.
    const at = { opened: false, closed: false, end: 0, error: null as Error | null };
    let goOn: () => void = () => undefined;
    ws.once('open', () => {
      at.opened = true;
    });
    ws.on('drain', () => {
      goOn();
    });
    ws.once('error', (err) => {
      at.error = err;
    });
    const closed = new Promise<void>((resolve) => {
      ws.once('close', () => {
        this.writing.delete(ws);
        at.closed = true;
        at.end = sc.core.length;
        resolve();
        goOn();
      });
    });
    const blockSize = this.opts.blockSize;

    const write = async (from: Uint8Array): Promise<void> => {
      // The stream keeps the block until it is appended, and `source` may use its buffer again. Not
      // `slice`: of a Buffer that is no copy.
      const block = new Uint8Array(from);
      hash.update(block);
      // Until it drains, or closes: a stream that failed never drains.
      if (!ws.write(block) && !at.closed)
        await new Promise<void>((resolve) => {
          goOn = resolve;
        });
      if (at.error !== null) throw at.error;
    };

    const writeAll = async (): Promise<void> => {
      let pending: Uint8Array | null = null;
      for await (const chunk of source) {
        let buf: Uint8Array = chunk;
        if (pending !== null) {
          const merged = new Uint8Array(pending.byteLength + chunk.byteLength);
          merged.set(pending, 0);
          merged.set(chunk, pending.byteLength);
          buf = merged;
          pending = null;
        }
        let off = 0;
        while (buf.byteLength - off >= blockSize) {
          await write(buf.subarray(off, off + blockSize));
          off += blockSize;
        }
        if (off < buf.byteLength) pending = new Uint8Array(buf.subarray(off));
      }
      if (pending !== null) await write(pending);
      ws.end();
    };

    try {
      // A stream that failed, or was stopped, ends the put even while `source` says nothing.
      await Promise.race([writeAll(), closed]);
      await closed;
      if (at.error !== null) throw at.error;
      return { id: ws.id, sha256: hash.digestHex() as Sha256Hex };
    } catch (err) {
      ws.destroy(err instanceof Error ? err : new Error(String(err)));
      await closed;
      // Before `open` the id says block 0, which is not this stream's.
      if (at.opened) {
        const blockLength = at.end - ws.id.blockOffset;
        await this.clearLeftover(sc, { ...ws.id, blockLength });
      }
      throw err;
    }
  }
}
