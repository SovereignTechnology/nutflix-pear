/**
 * Watching one free NFX video (ADR 0020 slice 5d, spike S-E): one rendition served as one
 * progressive fMP4, layout C (`media.planNfxPlayback`) — the init, one global `sidx`, then each
 * segment from its `moof`.
 *
 * Transport-agnostic: files come from an `NfxFetcher` (whole files, sha256-checked by the
 * transport), so iroh (NFX-06) can plug in beside NFX-12's HyperDHT (`./hyperdht-fetcher.ts`).
 *
 * `open` fetches the hash list (sha = the manifest `root`), verifies it against the manifest,
 * picks the rendition, fetches its playlist, its init and its first segment, plans layout C and
 * spools each file to `<dir>/<sha>`; it answers once segment 0 is spooled. The rest are then
 * fetched in the background, in order from where the player reads, at most `concurrency` at a
 * time and `prefetchSeconds` of media ahead (a segment a read waits for goes first). Each is
 * checked against the plan on arrival (`media.checkNfxSegment`): the byte offsets were promised to
 * the player, so a mismatch — or a file no source serves — fails the session. A failed session
 * still serves what it spooled; a read of anything else is refused.
 *
 * The disk: the durations and sizes are the creator's word, so the window ahead has a limit in
 * bytes too (`MAX_AHEAD_BYTES`), and so has the spool (`MAX_SPOOL_BYTES`). Past it, the segments
 * farthest from where the player reads are deleted, before anything more is written; they are
 * fetched again when it comes back. A disk on which nothing can be deleted then fails the session,
 * as one that takes no more does.
 *
 * `close` refuses every waiting read, closes the fetcher (its fetches and connections) and
 * deletes the spool.
 *
 * Keeping what is watched (NFX-18, plan P3): the session keeps the verified hash list, the
 * rendition it plays and that rendition's playlist (`keepable`), counts the media its player has
 * read (`mediaReadMs`: each segment read once, by its duration), and, when a keep asks for it
 * (`keepOnClose`), hands the files it spooled whole to that keep at `close`, before the spool is
 * deleted. A hand-over that fails is logged and never stops the close.
 */
import type { PlaySourceAddress, PlaySourceStat } from '@sovit/core';
import { media, nfx } from '@sovit/core';
import type { Logger, SeederFs } from '@sovit/seeder';

import { IpcError } from '../../ipc/errors.js';
import type { ErrorCode } from '../../ipc/protocol.js';
import { isNfxRenditionWire } from '../../ipc/worker-guards.js';
import type { NfxRenditionWire } from '../../ipc/worker-protocol.js';
import { MAX_NFX_RENDITIONS } from '../../ipc/worker-protocol.js';

/**
 * How an `NfxFetcher` gives up: one short constant per source it tried (`missing`, `unreachable`,
 * …), never peer data, so a failed open says why.
 */
export class NfxFetchError extends Error {
  readonly reasons: readonly string[];
  constructor(reasons: readonly string[]) {
    super(`nfx: no source served the file (${reasons.join(', ') || 'none left to ask'})`);
    this.reasons = reasons;
  }
}

/** Pear #123 (ADR 0024): what one fetcher has fetched so far. Never an address. */
export interface NfxFetcherStats {
  /** One row per source it has been connected to or fetched from. */
  readonly sources: readonly PlaySourceStat[];
  /** What its sources sent that the hash list contradicts (never used). */
  readonly refused: number;
}

/** Where a session's files come from. */
export interface NfxFetcher {
  /**
   * File `sha`: exactly `size` bytes, or with `exact: false` at most `size` (the hash list), whose
   * sha256 the transport checked against `sha`. Rejects when no source serves it (with an
   * `NfxFetchError`, which says why).
   */
  fetch(sha: string, size: number, exact: boolean): Promise<Uint8Array>;
  /**
   * Slice 5e-4: file `sha`'s bytes, which another fetcher of the session served and checked
   * against `sha`. A fetcher that places files by what it has seen (iroh, NFX-06 §2) takes the
   * hash list and playlists from here too; others need not implement it.
   */
  learn?(sha: string, bytes: Uint8Array): void;
  /** Abandon every fetch in flight (they reject) and close what this fetcher opened. */
  close(): Promise<void>;
  /** Pear #123 (ADR 0024): its numbers for stats for nerds, per source. */
  stats?(): NfxFetcherStats;
  /**
   * Pear #123: where each source it is connected to goes now, read when called. Other hosts'
   * addresses: asked for only while the viewer shows them, and never logged.
   */
  addresses?(): Promise<readonly PlaySourceAddress[]>;
}

/**
 * The most bytes one listed file may have here, checked before it is fetched (a fetch is held in
 * memory until it is spooled): the packager's own cap for a segment, far above a 2 s segment.
 */
export const MAX_NFX_PLAY_FILE_BYTES = 64 * 1024 * 1024;
/** Segments fetched at once in the background (NFX-12 §4 allows 8 requests per channel, free). */
export const NFX_FETCH_CONCURRENCY = 4;
/** How long a read waits for a segment that has not arrived yet. */
export const NFX_READ_WAIT_MS = 30_000;
/** NFX-18: stretches read of one segment that are remembered; one more, apart, is not counted. */
const MAX_READ_RANGES = 64;
/** Segments past the one being read that are always fetched, whatever `prefetchSeconds` says. */
const MIN_AHEAD_SEGMENTS = 2;
/** The most fetched ahead, whatever `prefetchSeconds` says: two minutes at 35 Mbit/s. */
export const MAX_AHEAD_BYTES = 512 * 1024 * 1024;
/** The most one session keeps on the disk: over an hour of 1080p. */
export const MAX_SPOOL_BYTES = 4 * 1024 * 1024 * 1024;

export interface NfxWatchSessionOptions {
  readonly video: nfx.VideoAddr;
  /** The manifest `root` and `segs`. */
  readonly root: string;
  readonly segs: number;
  /**
   * A rendition id; absent: the one most of the session's seeders hold (`held`), at equal
   * holders the highest bandwidth; without `held`, the highest-bandwidth one.
   */
  readonly rendition?: string;
  /**
   * Pear #97: which renditions the session's seeders hold. With it, a rendition nobody holds is
   * never played (asked for by id, it is `not-found`) and is not reported. Absent: all are held.
   */
  readonly held?: nfx.RenditionAvailability;
  readonly prefetchSeconds: number;
  readonly fetcher: NfxFetcher;
  readonly fs: SeederFs;
  /** Remove a directory and everything in it; a missing one is fine. */
  readonly rmTree: (path: string) => Promise<void>;
  /** This session's spool directory (created on the first write, deleted by `close`). */
  readonly dir: string;
  readonly logger: Logger;
  /** Tests: `NFX_READ_WAIT_MS`, `NFX_FETCH_CONCURRENCY`, `MAX_AHEAD_BYTES`, `MAX_SPOOL_BYTES`. */
  readonly waitMs?: number;
  readonly concurrency?: number;
  readonly maxAheadBytes?: number;
  readonly maxSpoolBytes?: number;
}

export interface NfxWatchOpened {
  /** The rendition served. */
  readonly rendition: string;
  /** The hash list's renditions, highest bandwidth first (at most `MAX_NFX_RENDITIONS`). */
  readonly renditions: readonly NfxRenditionWire[];
  readonly layout: nfx.ProgressiveLayout;
}

/** What a keep of the rendition played needs from the session (NFX-18), once `open` answered. */
export interface NfxWatchKeepable {
  /** The hash list, verified against the manifest `root`. */
  readonly hashListBytes: Uint8Array;
  /** The rendition served, its playlist's sha256 and its playlist (checked by the transport). */
  readonly rendition: string;
  readonly playlistSha: string;
  readonly playlistBytes: Uint8Array;
}

/** The files a session spooled whole, as `close` hands them to a keep (NFX-18). */
export interface NfxSpool {
  readonly shas: readonly string[];
  /** File `sha` as spooled; `null` when it cannot be read. Never checked here: the store does. */
  read(sha: string): Promise<Uint8Array | null>;
}

type SegmentState = 'pending' | 'fetching' | 'ready';

/** The segments from the one the player reads to where the fetches ahead of it end. */
interface Window {
  /** The first segment past it. */
  readonly end: number;
  /** All before this one were asked for. None is pending again: `makeRoom` leaves them alone. */
  next: number;
}

/** The segments that a write in need of room has not tried to delete yet. */
interface Unseen {
  /** Where the player was when it began to look: it starts again once the player is elsewhere. */
  readonly cursor: number;
  /** It has not looked at those from `first` to `last`. */
  first: number;
  last: number;
  /** These were being read or written when it did. */
  readonly busy: number[];
}

interface Waiter {
  resolve(): void;
  reject(err: Error): void;
}

function coded(code: ErrorCode, detail: string): IpcError {
  return new IpcError(code, `${code}: ${detail}`);
}

/** A listed size as a number, refused past `MAX_NFX_PLAY_FILE_BYTES`. */
function fileSize(f: nfx.FileEntry): number {
  if (f.size > BigInt(MAX_NFX_PLAY_FILE_BYTES))
    throw coded('unsupported-input', 'a file of this video is larger than this app plays');
  return Number(f.size);
}

/**
 * The renditions as they cross to the host, highest bandwidth first: one the wire cannot carry
 * (an id that is no label, a bandwidth past 2^53) is left out, an odd `resolution` dropped.
 */
export function wireRenditions(list: readonly nfx.Rendition[]): NfxRenditionWire[] {
  const out: NfxRenditionWire[] = [];
  for (const r of list) {
    const base = { id: r.id, bandwidth: Number(r.bandwidth) };
    const full = r.resolution === undefined ? base : { ...base, resolution: r.resolution };
    if (isNfxRenditionWire(full)) out.push(full);
    else if (isNfxRenditionWire(base)) out.push(base);
  }
  return out.sort((a, b) => b.bandwidth - a.bandwidth);
}

export class NfxWatchSession {
  private readonly o: NfxWatchSessionOptions;
  private readonly waitMs: number;
  private readonly concurrency: number;
  private readonly maxAheadBytes: number;
  private readonly maxSpoolBytes: number;
  private state: 'idle' | 'opening' | 'open' | 'failed' | 'closed' = 'idle';
  private plan: media.NfxPlayPlan | null = null;
  private segments: SegmentState[] = [];
  /** Media time at each segment's start, ms (the prefetch window). */
  private startsMs: number[] = [];
  /** Each segment part of the layout → its index (`locate` hands the part objects back). */
  private readonly segmentOf = new Map<nfx.ProgressivePart, number>();
  private readonly waiters = new Map<number, Set<Waiter>>();
  /** Segments a read is waiting for: fetched first. */
  private readonly wanted = new Set<number>();
  /** Fetches in flight by sha (a sha listed twice is fetched once). */
  private readonly fetching = new Map<string, Promise<Uint8Array>>();
  /** Spool writes by sha; `close` waits for them before deleting the directory. */
  private readonly spooled = new Map<string, Promise<void>>();
  /** The spool writes that completed, with their sizes: the files a keep may take. */
  private readonly written = new Map<string, number>();
  /**
   * Files being deleted to make room, by sha, each with its segment if that did not work: the
   * writes that need the room wait for them, and so does a fetch of the same file.
   */
  private readonly dropping = new Map<string, Promise<number | null>>();
  /** How many reads use a file now, by sha: it is not deleted meanwhile. */
  private readonly reading = new Map<string, number>();
  /** Bytes in the spool: the writes under way too, and a file until its deletion succeeded. */
  private spoolBytes = 0;
  /** Those of them being deleted now. */
  private leavingBytes = 0;
  private dirReady: Promise<void> | null = null;
  /** NFX-18: set once `open` answered. */
  private kept: NfxWatchKeepable | null = null;
  /** NFX-18: the segments the player has read whole, and their media time in all (ms). */
  private readonly readSegments = new Set<number>();
  /** NFX-18: what it read of the others: stretches `[from, to)` that do not touch. */
  private readonly readRanges = new Map<number, readonly (readonly [number, number])[]>();
  private readMs = 0;
  /** NFX-18: takes the spooled files at `close`, before the spool goes. */
  private handOver: ((spool: NfxSpool) => Promise<void>) | null = null;
  private inFlight = 0;
  /** The segment the player read last. */
  private cursor = 0;
  /** The window from the cursor, once it was asked for. */
  private ahead: Window | null = null;
  /** Pear #123: files fetched, each checked against its sha256 by the transport that brought it. */
  private verified = 0;
  private closing: Promise<void> | null = null;

  constructor(o: NfxWatchSessionOptions) {
    this.o = o;
    this.waitMs = o.waitMs ?? NFX_READ_WAIT_MS;
    this.concurrency = o.concurrency ?? NFX_FETCH_CONCURRENCY;
    this.maxAheadBytes = o.maxAheadBytes ?? MAX_AHEAD_BYTES;
    this.maxSpoolBytes = o.maxSpoolBytes ?? MAX_SPOOL_BYTES;
  }

  /** A segment did not match the plan, or no source served one: what is not spooled is lost. */
  get failed(): boolean {
    return this.state === 'failed';
  }

  get closed(): boolean {
    return this.state === 'closed';
  }

  /** Layout C, once `open` answered (what the range server serves). */
  get layout(): nfx.ProgressiveLayout {
    if (this.plan === null) throw new Error('nfx: the session is not open');
    return this.plan.layout;
  }

  /** Segments spooled and checked so far. */
  get readySegments(): number {
    let n = 0;
    for (const s of this.segments) if (s === 'ready') n++;
    return n;
  }

  /**
   * Pear #123 (ADR 0024): the session's numbers now: its fetcher's sources, the files fetched
   * (each checked against the hash list) and those refused.
   */
  stats(): {
    readonly sources: readonly PlaySourceStat[];
    readonly verified: number;
    readonly refused: number;
  } {
    const s = this.o.fetcher.stats?.() ?? { sources: [], refused: 0 };
    return { sources: s.sources, verified: this.verified, refused: s.refused };
  }

  /** Pear #123: where each connected source goes, read now; nothing once closed. */
  addresses(): Promise<readonly PlaySourceAddress[]> {
    if (this.isClosed() || this.o.fetcher.addresses === undefined) return Promise.resolve([]);
    return this.o.fetcher.addresses();
  }

  /** NFX-18: what a keep of this play needs; `null` until `open` answered. */
  get keepable(): NfxWatchKeepable | null {
    return this.kept;
  }

  /** NFX-18: the media the player has read (ms): each segment read whole, once, by duration. */
  get mediaReadMs(): number {
    return this.readMs;
  }

  /** NFX-18: file `sha` if this session spooled it whole and is still open; else `null`. */
  spooledFile(sha: string): Promise<Uint8Array | null> {
    if (this.closing !== null) return Promise.resolve(null);
    return this.readSpooled(sha);
  }

  /**
   * NFX-18: at `close`, hand the files spooled whole to `take` before the spool is deleted (a
   * later call replaces an earlier one). `false` when the session is already closing: nothing
   * will be handed over.
   */
  keepOnClose(take: (spool: NfxSpool) => Promise<void>): boolean {
    if (this.closing !== null) return false;
    this.handOver = take;
    return true;
  }

  /** Fetch, verify, plan and spool up to segment 0. Throws `<code>: …` errors. */
  async open(): Promise<NfxWatchOpened> {
    if (this.state !== 'idle') throw coded('invalid-argument', 'the play session is already open');
    this.state = 'opening';
    const { video, root } = this.o;

    const listBytes = await this.fetch(root, nfx.MAX_HASH_LIST_BYTES, false, 'the hash list');
    const verified = nfx.verifyHashList(listBytes, root, video, BigInt(this.o.segs));
    if (!verified.ok) {
      this.o.logger.warn('nfx: a hash list did not verify', { reason: verified.error.reason });
      throw coded('invalid-argument', 'the hash list does not verify against its manifest');
    }
    const list = verified.value;
    const all = wireRenditions(list.renditions);
    // Pear #97: only renditions someone holds, the most-held first (the bandwidth breaks ties);
    // the menu keeps its highest-bandwidth-first order.
    const held = this.o.held;
    const preferred = held === undefined ? all : nfx.preferRenditions(all, held);
    const renditions = held === undefined ? all : all.filter((r) => preferred.includes(r));
    const chosen =
      this.o.rendition === undefined
        ? preferred[0]
        : renditions.find((r) => r.id === this.o.rendition);
    if (chosen === undefined)
      throw coded(
        'not-found',
        this.o.rendition !== undefined
          ? all.some((r) => r.id === this.o.rendition)
            ? 'nobody online holds that rendition'
            : 'no such rendition'
          : held === undefined
            ? 'no playable rendition'
            : 'nobody online holds a rendition of this video',
      );
    const rendition = list.renditions.find((r) => r.id === chosen.id);
    const playlist = list.files.find(
      (f) => f.role === 'playlist' && f.name === rendition?.playlist,
    );
    if (playlist === undefined) throw coded('not-found', 'the rendition has no playlist');

    const playlistBytes = await this.fetch(
      playlist.sha256,
      fileSize(playlist),
      true,
      'the playlist',
    );
    const members = nfx.renditionMembers(list, playlistBytes);
    if (!members.ok) {
      this.o.logger.warn('nfx: a rendition playlist was refused', { reason: members.error.reason });
      throw coded('unsupported-input', 'the rendition playlist does not resolve');
    }
    const { init } = members.value;
    const segments = members.value.segments.map((s) => ({
      sha256: s.sha256,
      size: fileSize(s),
      durMs: s.durMs === undefined ? 0 : Number(s.durMs),
    }));
    const head = segments[0];
    if (head === undefined) throw coded('unsupported-input', 'the rendition has no segments');
    const initSize = fileSize(init);

    const [initBytes, first] = await Promise.all([
      this.fetch(init.sha256, initSize, true, 'the init segment'),
      this.fetch(head.sha256, head.size, true, 'the first segment'),
    ]);
    const planned = media.planNfxPlayback({
      init: { sha256: init.sha256, size: initSize },
      initBytes,
      segments,
      first,
    });
    if (!planned.ok)
      throw coded('unsupported-input', `this rendition cannot play as one file: ${planned.reason}`);
    try {
      await Promise.all([this.spool(init.sha256, initBytes), this.spool(head.sha256, first)]);
    } catch {
      this.alive();
      throw coded('internal', 'the first files could not be spooled');
    }
    this.alive();

    const plan = planned.plan;
    this.plan = plan;
    this.segments = plan.segments.map((_, i) => (i === 0 ? 'ready' : 'pending'));
    let ms = 0;
    this.startsMs = plan.segments.map((s) => {
      const at = ms;
      ms += s.durMs;
      return at;
    });
    // Layout C: the init, the sidx, then segment i at part 2 + i.
    plan.layout.parts.slice(2).forEach((p, i) => {
      this.segmentOf.set(p.part, i);
    });
    this.state = 'open';
    this.kept = {
      hashListBytes: listBytes,
      rendition: chosen.id,
      playlistSha: playlist.sha256,
      playlistBytes,
    };
    this.pump();
    return { rendition: chosen.id, renditions: shown(renditions, chosen), layout: plan.layout };
  }

  /**
   * The bytes of one piece of the layout (`nfx.locate`). A segment not spooled yet is waited for
   * (bounded by `waitMs`, and fetched first); rejects once the session failed or closed without
   * it, or when the wait runs out.
   */
  async read(piece: nfx.ProgressivePiece): Promise<Uint8Array> {
    const { part } = piece;
    if (part.kind === 'bytes')
      return part.bytes.subarray(piece.offset, piece.offset + piece.length);
    if (this.plan === null || this.isClosed()) throw new Error('nfx: the session is not open');
    const i = this.segmentOf.get(part);
    return this.using(part.sha256, async (path) => {
      // No index: the init, spooled before `open` answered.
      if (i !== undefined) await this.whenReady(i);
      if (this.isClosed()) throw new Error('nfx: the session closed');
      const offset = (part.skip ?? 0) + piece.offset;
      const bytes =
        this.o.fs.readRange === undefined
          ? (await this.o.fs.readFile(path)).subarray(offset, offset + piece.length)
          : await this.o.fs.readRange(path, offset, piece.length);
      if (bytes.byteLength !== piece.length) throw new Error('nfx: a short read from the spool');
      if (i !== undefined) this.countRead(i, piece.offset, piece.length, part.size);
      return bytes;
    });
  }

  /** `read` of file `sha`, at its path: the file is not deleted before that has ended. */
  private async using<T>(sha: string, read: (path: string) => Promise<T>): Promise<T> {
    this.reading.set(sha, (this.reading.get(sha) ?? 0) + 1);
    try {
      return await read(this.o.fs.join(this.o.dir, sha));
    } finally {
      const others = (this.reading.get(sha) ?? 1) - 1;
      if (others > 0) this.reading.set(sha, others);
      else this.reading.delete(sha);
    }
  }

  /**
   * Stop for good: waiting reads are refused, fetches abandoned, the spooled files handed to a
   * keep that asked for them (NFX-18), the spool deleted.
   */
  close(): Promise<void> {
    this.closing ??= (async () => {
      this.state = 'closed';
      this.rejectWaiters(new Error('nfx: the session closed'));
      await this.o.fetcher.close().catch(() => undefined);
      // A write that started before the close lands first, so nothing is left behind.
      await Promise.allSettled([...this.spooled.values(), ...this.dropping.values()]);
      await this.handSpoolOver();
      try {
        await this.o.rmTree(this.o.dir);
      } catch (err) {
        this.o.logger.warn('nfx: a play spool could not be deleted', { error: err });
      }
    })();
    return this.closing;
  }

  /** NFX-18: the spooled files to the keep that asked, if any. Never throws. */
  private async handSpoolOver(): Promise<void> {
    const take = this.handOver;
    this.handOver = null;
    if (take === null) return;
    try {
      await take({ shas: [...this.written.keys()], read: (sha) => this.readSpooled(sha) });
    } catch (err) {
      this.o.logger.warn('nfx: a play spool could not be handed to its keep', { error: err });
    }
  }

  /** A file of the spool whose write completed; `null` when it cannot be read. */
  private async readSpooled(sha: string): Promise<Uint8Array | null> {
    if (!this.written.has(sha)) return null;
    try {
      return await this.using(sha, (path) => this.o.fs.readFile(path));
    } catch {
      return null;
    }
  }

  /**
   * NFX-18: the player read `length` bytes at `offset` of segment `i`, of `size` bytes; its media
   * time counts once every byte has been read.
   */
  private countRead(i: number, offset: number, length: number, size: number): void {
    if (this.readSegments.has(i)) return;
    let from = offset;
    let to = offset + length;
    const apart: (readonly [number, number])[] = [];
    for (const r of this.readRanges.get(i) ?? []) {
      if (r[1] < from || r[0] > to) apart.push(r);
      else {
        from = Math.min(from, r[0]);
        to = Math.max(to, r[1]);
      }
    }
    if (from > 0 || to < size) {
      if (apart.length < MAX_READ_RANGES) this.readRanges.set(i, [...apart, [from, to]]);
      return;
    }
    this.readRanges.delete(i);
    this.readSegments.add(i);
    this.readMs += this.plan?.segments[i]?.durMs ?? 0;
  }

  // ------------------------------------------------------------------ fetching

  /** One file for `open`, with its failure as an IPC error. */
  private async fetch(
    sha: string,
    size: number,
    exact: boolean,
    what: string,
  ): Promise<Uint8Array> {
    let bytes: Uint8Array;
    try {
      bytes = await this.fetchOnce(sha, size, exact);
    } catch (err) {
      this.alive();
      const why = err instanceof NfxFetchError ? ` (${err.reasons.join(', ')})` : '';
      throw coded('no-seeders', `no seeder served ${what}${why}`);
    }
    this.alive();
    return bytes;
  }

  private fetchOnce(sha: string, size: number, exact: boolean): Promise<Uint8Array> {
    let p = this.fetching.get(sha);
    if (p === undefined) {
      p = this.o.fetcher
        .fetch(sha, size, exact)
        .then((bytes) => {
          this.verified++;
          return bytes;
        })
        .finally(() => {
          this.fetching.delete(sha);
        });
      this.fetching.set(sha, p);
    }
    return p;
  }

  /** `open` goes on only while the session does. */
  private alive(): void {
    if (this.isClosed()) throw coded('session-closed', 'the play session closed');
  }

  /** Start background fetches while there is room and a segment to fetch. */
  private pump(): void {
    if (this.state !== 'open') return;
    while (this.inFlight < this.concurrency) {
      const i = this.nextSegment();
      if (i === undefined) return;
      this.segments[i] = 'fetching';
      this.wanted.delete(i);
      this.inFlight++;
      void this.fetchSegment(i).finally(() => {
        this.inFlight--;
        this.pump();
      });
    }
  }

  /** A segment a read waits for; else the next pending one from the cursor, within the window. */
  private nextSegment(): number | undefined {
    for (const i of this.wanted) if (this.segments[i] === 'pending') return i;
    const w = this.window();
    while (w.next < w.end && this.segments[w.next] !== 'pending') w.next++;
    return w.next < w.end ? w.next : undefined;
  }

  /** Worked out once for each place of the cursor: a window can have very many segments. */
  private window(): Window {
    return (this.ahead ??= { end: this.windowEnd(), next: this.cursor });
  }

  /** Where the window from the cursor ends: `prefetchSeconds` of media, `maxAheadBytes` at most. */
  private windowEnd(): number {
    const segments = this.plan?.segments ?? [];
    const limit = (this.startsMs[this.cursor] ?? 0) + this.o.prefetchSeconds * 1000;
    const always = this.cursor + 1 + MIN_AHEAD_SEGMENTS;
    let bytes = 0;
    let end = this.cursor;
    for (; end < segments.length; end++) {
      bytes += segments[end]?.size ?? 0;
      if (end < always) continue;
      if ((this.startsMs[end] ?? Infinity) >= limit || bytes > this.maxAheadBytes) break;
    }
    return end;
  }

  private async fetchSegment(i: number): Promise<void> {
    const plan = this.plan;
    const seg = plan?.segments[i];
    if (plan === null || seg === undefined) return;
    // Its file may be on its way out: one that could not be deleted is as good as before.
    await this.dropping.get(seg.sha256);
    if (this.segments[i] === 'ready' || this.state !== 'open') return;
    let bytes: Uint8Array;
    try {
      bytes = await this.fetchOnce(seg.sha256, seg.size, true);
    } catch (err) {
      const why = err instanceof NfxFetchError ? ` (${err.reasons.join(', ')})` : '';
      this.fail(`no seeder served segment ${String(i)}${why}`);
      return;
    }
    if (this.isClosed()) return;
    if (!media.checkNfxSegment(plan, i, bytes)) {
      this.fail(`segment ${String(i)} is not where the plan put it`);
      return;
    }
    try {
      await this.spool(seg.sha256, bytes);
    } catch {
      this.fail(`segment ${String(i)} could not be spooled`);
      return;
    }
    if (this.isClosed()) return;
    // Checked and spooled: servable even if the session failed meanwhile.
    this.arrived(i);
  }

  /** Segment `i` is in the spool: the reads that wait for it go on. */
  private arrived(i: number): void {
    this.segments[i] = 'ready';
    this.wanted.delete(i);
    const set = this.waiters.get(i);
    this.waiters.delete(i);
    for (const w of set ?? []) w.resolve();
  }

  /** Write `bytes` to the spool once per sha. Never called once the session is closed. */
  private spool(sha: string, bytes: Uint8Array): Promise<void> {
    let p = this.spooled.get(sha);
    if (p === undefined) {
      p = this.write(sha, bytes);
      this.spooled.set(sha, p);
    }
    return p;
  }

  private async write(sha: string, bytes: Uint8Array): Promise<void> {
    this.dirReady ??= this.o.fs.mkdir(this.o.dir, { recursive: true });
    await this.dirReady;
    if (!(await this.makeRoom(bytes.byteLength)))
      throw new Error('nfx: the spool is full, and its files cannot be deleted');
    // Its room stays taken if this fails: a part of the file may be there.
    await this.o.fs.writeFile(this.o.fs.join(this.o.dir, sha), bytes);
    this.written.set(sha, bytes.byteLength);
  }

  /**
   * Takes `size` bytes of the spool, and deletes segments until it is within its limit, the
   * farthest from the cursor first. What the player reads or is about to read stays, whatever the
   * limit. A file that cannot be deleted makes no room, and others go instead, each tried once.
   * When those were not enough it answers `false`, and the bytes are not taken.
   */
  private async makeRoom(size: number): Promise<boolean> {
    this.spoolBytes += size;
    if (this.plan === null) return true; // `open` writes the first two files.
    const stuck = new Set<number>();
    let left = this.unseen();
    while (this.spoolBytes > this.maxSpoolBytes) {
      // The player is elsewhere now: others may go, and in another order.
      if (left.cursor !== this.cursor) left = this.unseen();
      this.dropSome(left, stuck);
      if (this.dropping.size === 0) {
        if (stuck.size === 0) return true;
        this.spoolBytes -= size;
        return false;
      }
      for (const i of await Promise.all(this.dropping.values())) if (i !== null) stuck.add(i);
    }
    return true;
  }

  private unseen(): Unseen {
    return { cursor: this.cursor, first: 0, last: this.segments.length - 1, busy: [] };
  }

  /** Starts to delete files of `left`, as many as make the room that is missing, but for `stuck`. */
  private dropSome(left: Unseen, stuck: ReadonlySet<number>): void {
    const { end } = this.window();
    const busy = left.busy.splice(0);
    while (this.spoolBytes - this.leavingBytes > this.maxSpoolBytes) {
      const i = busy.shift() ?? this.farthest(left);
      if (i === undefined) break;
      const sha = this.plan?.segments[i]?.sha256;
      if (sha === undefined || this.segments[i] === 'pending' || stuck.has(i)) continue;
      // The window, and the segment before the cursor.
      if (i >= this.cursor - 1 && i < end) continue;
      if (this.segments[i] === 'ready' && !this.reading.has(sha)) this.drop(i, sha);
      else left.busy.push(i);
    }
    left.busy.push(...busy);
  }

  /** The next one to look at: the farthest from the cursor, of two as far the one behind it. */
  private farthest(left: Unseen): number | undefined {
    if (left.first > left.last) return undefined;
    return this.cursor - left.first >= left.last - this.cursor ? left.first++ : left.last--;
  }

  /** Deletes the file of segment `i`. One that cannot be deleted stays, and all is as before. */
  private drop(i: number, sha: string): void {
    const size = this.written.get(sha);
    if (size === undefined) return;
    this.written.delete(sha);
    this.spooled.delete(sha);
    // No other segment is ready by this file: it says when it starts, and no two start together.
    this.segments[i] = 'pending';
    this.leavingBytes += size;
    const ended = (deleted: boolean): number | null => {
      this.leavingBytes -= size;
      this.dropping.delete(sha);
      if (deleted) {
        this.spoolBytes -= size;
        return null;
      }
      this.written.set(sha, size);
      this.arrived(i);
      return i;
    };
    const gone = this.o.fs.unlink(this.o.fs.join(this.o.dir, sha)).then(
      () => ended(true),
      (err: unknown) => ended((err as { code?: unknown } | null)?.code === 'ENOENT'),
    );
    this.dropping.set(sha, gone);
  }

  private fail(reason: string): void {
    if (this.state !== 'open') return;
    this.state = 'failed';
    this.o.logger.warn('nfx: a play session failed', { reason });
    this.rejectWaiters(new Error('nfx: the session failed'));
  }

  private rejectWaiters(err: Error): void {
    const all = [...this.waiters.values()];
    this.waiters.clear();
    for (const set of all) for (const w of set) w.reject(err);
  }

  /** Segment `i` spooled, or a rejection (bounded). Moves the cursor: the player reads `i` now. */
  private async whenReady(i: number): Promise<void> {
    if (this.cursor !== i) {
      this.cursor = i;
      this.ahead = null;
      this.pump();
    }
    if (this.segments[i] === 'ready') return;
    if (this.state !== 'open') throw new Error('nfx: the segment is not available');
    this.wanted.add(i);
    this.pump();
    let set = this.waiters.get(i);
    if (set === undefined) {
      set = new Set();
      this.waiters.set(i, set);
    }
    const waiting = set;
    await new Promise<void>((resolve, reject) => {
      const w: Waiter = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      };
      const timer = setTimeout(() => {
        waiting.delete(w);
        reject(new Error('nfx: a segment did not arrive in time'));
      }, this.waitMs);
      waiting.add(w);
    });
  }

  /** Read fresh after an `await` (an earlier check's narrowing no longer holds). */
  private isClosed(): boolean {
    return this.state === 'closed';
  }
}

/** The renditions reported: the first `MAX_NFX_RENDITIONS`, always including the one served. */
function shown(all: readonly NfxRenditionWire[], chosen: NfxRenditionWire): NfxRenditionWire[] {
  const out = all.slice(0, MAX_NFX_RENDITIONS);
  if (!out.includes(chosen)) out[out.length - 1] = chosen;
  return out;
}
