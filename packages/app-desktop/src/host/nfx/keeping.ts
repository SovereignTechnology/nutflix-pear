/**
 * Contracts v21 (ADR 0027, NFX-18): keeping what is watched, on the host.
 *
 * The worker does the keeping (`NfxKeeping`, P3c): it finishes a played rendition in the
 * background, stores it, and serves it. The host decides when to ask, and answers the renderer:
 *
 * - **Marked watched** (`NfxPlaySession.markWatched`, after a minute played): only while the user
 *   keeps a history (`Settings.history`) and NFX is on. The video goes into the NFX history, its
 *   author into `seeded.json` (a beacon names the manifest by its author, NFX-03 §1), and the
 *   worker is asked to keep the session's rendition (`nfx.play.keep`, which checks the minute
 *   again: the renderer's word is not enough).
 * - **The list** (`kept.list`) is the worker's (`nfx.keep.list`), each video named by its address
 *   again from `seeded.json`; one whose author was never recorded is not listed.
 * - **A keep that stalled** (after a restart, or a job that failed) is resumed from the seeders the
 *   video's live beacons name now (`nfx.keep.resume`): at start, and on `kept.retry`.
 * - **Changes** (`nfx.keep.changed`) reach the renderer as `kept.change`, by address.
 */
import type {
  KeepReason,
  KeptState,
  KeptVideo,
  NfxAddress,
  NfxVideo,
  NostrPubkey,
  Settings,
  Sha256Hex,
} from '@sovit/core';
import { MAX_KEPT_VIDEOS } from '@sovit/core';

import type { SessionId } from '../../ipc/protocol.js';
import type {
  NfxHyperdhtEndpointWire,
  NfxIrohEndpointWire,
  NfxKeepFailure,
  NfxKeptVideoWire,
  NfxKeepStateWire,
} from '../../ipc/worker-protocol.js';
import { NFX_KEEP_REASONS } from '../../ipc/worker-protocol.js';
import { fail } from '../errors.js';
import type { Logger } from '../log.js';
import type { NfxHistory } from './history.js';
import type { SeededVideo } from './seeded.js';

/** What a resume or retry fetches from: the endpoints a video's live beacons name. */
export interface NfxKeepSources {
  readonly peers: readonly NfxHyperdhtEndpointWire[];
  readonly iroh: readonly NfxIrohEndpointWire[];
}

export interface NfxKeepingDeps {
  readonly settings: () => Settings;
  readonly history: NfxHistory;
  /** `seeded.json`: list, and record (or replace) an author. */
  readonly seeded: {
    readonly list: () => readonly SeededVideo[];
    readonly add: (v: SeededVideo) => Promise<void>;
  } | null;
  readonly keepPlay: (
    sid: SessionId,
    reason: KeepReason,
  ) => Promise<{ readonly state: NfxKeepStateWire }>;
  readonly list: () => Promise<readonly NfxKeptVideoWire[]>;
  readonly drop: (video: string, reason: KeepReason) => Promise<boolean>;
  readonly resume: (a: {
    readonly video: string;
    readonly root: Sha256Hex;
    readonly segs: number;
    readonly rendition: string;
    readonly peers: readonly NfxHyperdhtEndpointWire[];
    readonly iroh: readonly NfxIrohEndpointWire[];
  }) => Promise<void>;
  /** The video's current manifest (`null`: gone), and who serves it now (`null`: nobody). */
  readonly manifest: (address: NfxAddress) => Promise<NfxVideo | null>;
  readonly sources: (video: NfxVideo) => Promise<NfxKeepSources | null>;
  readonly log: Logger;
}

/** What a viewer reads for a job that failed (`KeptVideo.error`): short, and never peer data. */
const FAILURE_TEXT: Readonly<Record<NfxKeepFailure, string>> = {
  fetch: 'No seeder sent a file it needed.',
  sources: 'None of its seeders could be reached from this app.',
  'too-large': 'A file is larger than this app keeps.',
  'disk-cap': 'It does not fit in the space set aside for seeding.',
  invalid: 'Its files did not match the video’s hash list.',
  busy: 'Another quality of it was being fetched.',
  store: 'It could not be written to disk.',
};

/** `<namespace>:<video-id>` of an address (`38504:<author>:<d>`), or `null`. */
export function videoOfAddress(address: string): string | null {
  const first = address.indexOf(':');
  const second = first < 0 ? -1 : address.indexOf(':', first + 1);
  return second < 0 ? null : address.slice(second + 1);
}

function authorOfAddress(address: string): string | null {
  const first = address.indexOf(':');
  const second = first < 0 ? -1 : address.indexOf(':', first + 1);
  return second < 0 ? null : address.slice(first + 1, second);
}

export class NfxKeepingHost {
  private readonly d: NfxKeepingDeps;
  private readonly listeners = new Set<(video: NfxAddress) => void>();

  constructor(d: NfxKeepingDeps) {
    this.d = d;
  }

  /** Whether watched videos are kept now: a history is kept and NFX is on. */
  keepsWatched(): boolean {
    const s = this.d.settings();
    return s.history !== false && s.nfx?.enabled === true;
  }

  /** Whether what is kept is served (seeded) now. */
  private seeds(): boolean {
    const s = this.d.settings();
    return s.nfx?.enabled === true && s.nfx.seed !== false;
  }

  /** `NfxPlaySession.markWatched` for session `sid` of `video`. */
  async markWatched(sid: SessionId, video: NfxVideo): Promise<KeptState | null> {
    if (!this.keepsWatched()) return null;
    const d = videoOfAddress(video.id);
    if (d === null) fail('invalid-argument', 'not an NFX address');
    // Whose history it goes into: the user signed in now, whoever signs in during the write below.
    const as = this.d.history.signedIn();
    void as.catch(() => undefined);
    // The author first: without it the kept video could not be listed (nor, later, beaconed).
    await this.d.seeded?.add({ video: d, author: video.author, root: video.root });
    await this.d.history.markWatched(video.id, as);
    // The video is in the history now. A worker that will not keep it (over the cap, the hour's
    // budget, a play it does not count as a minute) is answered as `failed`, never thrown: the page
    // would ask again, and every ask rewrites the history.
    let state: NfxKeepStateWire;
    try {
      state = (await this.d.keepPlay(sid, 'watched')).state;
    } catch {
      this.d.log.info('a watched NFX video was not kept');
      return 'failed';
    }
    if (state === 'filling') return 'fetching';
    return this.seeds() ? 'seeding' : 'kept';
  }

  /** `kept.list`: most recently used first, named by address. */
  async list(): Promise<readonly KeptVideo[]> {
    const authors = this.authors();
    const out: KeptVideo[] = [];
    for (const w of await this.d.list()) {
      const author = authors.get(`${w.video}|${w.root}`);
      if (author === undefined) continue;
      out.push(this.toKept(`38504:${author}:${w.video}` as NfxAddress, w));
      if (out.length === MAX_KEPT_VIDEOS) break;
    }
    return out;
  }

  /** `kept.remove`: drop `reason` (every reason when absent). */
  async remove(address: NfxAddress, reason?: KeepReason): Promise<void> {
    const d = videoOfAddress(address);
    if (d === null) fail('invalid-argument', 'not an NFX address');
    for (const r of reason === undefined ? NFX_KEEP_REASONS : [reason]) await this.d.drop(d, r);
  }

  /** `library.forget` of an NFX address: out of the history, and no longer kept as watched. */
  async forget(address: NfxAddress): Promise<void> {
    await this.d.history.forget(address);
    await this.remove(address, 'watched');
  }

  /**
   * `kept.retry`: go on fetching `address`'s filling rendition from the seeders its beacons name
   * now. Nothing to do when nothing of it is filling. `no-seeders` when nobody serves it.
   */
  async retry(address: NfxAddress): Promise<void> {
    const d = videoOfAddress(address);
    if (d === null) fail('invalid-argument', 'not an NFX address');
    const w = (await this.d.list()).find((x) => x.video === d);
    if (w?.filling === null || w === undefined) return;
    if (w.job !== null && w.job.state !== 'failed') return;
    await this.resumeOne(address, w);
  }

  /**
   * At start (and whenever the worker came back): every filling rendition with no job of this
   * run is resumed, one after another. A video nobody serves now waits for `kept.retry` or the
   * next start; nothing here throws.
   */
  async resumeAll(): Promise<number> {
    if (this.d.settings().nfx?.enabled !== true) return 0;
    const authors = this.authors();
    let resumed = 0;
    for (const w of await this.d.list().catch(() => [])) {
      if (w.filling === null || w.job !== null) continue;
      const author = authors.get(`${w.video}|${w.root}`);
      if (author === undefined) continue;
      try {
        if (await this.resumeOne(`38504:${author}:${w.video}` as NfxAddress, w)) resumed += 1;
      } catch {
        this.d.log.info('a kept video could not be resumed now');
      }
    }
    return resumed;
  }

  /** `kept.onChange`. */
  onChange(cb: (video: NfxAddress) => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  /** The worker's `nfx.keep.changed` for `video` (`<namespace>:<video-id>`). */
  changed(video: string): void {
    const authors = new Set<string>();
    for (const s of this.d.seeded?.list() ?? []) if (s.video === video) authors.add(s.author);
    for (const author of authors) {
      const address = `38504:${author}:${video}` as NfxAddress;
      for (const cb of this.listeners) {
        try {
          cb(address);
        } catch {
          this.d.log.warn('a kept-video listener threw');
        }
      }
    }
  }

  private async resumeOne(address: NfxAddress, w: NfxKeptVideoWire): Promise<boolean> {
    if (w.filling === null) return false;
    const video = await this.d.manifest(address);
    // A manifest that moved on (another root) or went is not fetched for: its files would not
    // verify against the kept hash list.
    if (video?.root !== w.root || authorOfAddress(address) !== video.author) {
      fail('not-found', 'this video’s manifest changed or is gone');
    }
    const sources = await this.d.sources(video);
    if (sources === null || sources.peers.length + sources.iroh.length === 0)
      fail('no-seeders', 'nobody seeding this NFX video is online');
    await this.d.resume({
      video: w.video,
      root: w.root,
      segs: w.segs,
      rendition: w.filling.rendition,
      peers: sources.peers,
      iroh: sources.iroh,
    });
    return true;
  }

  private authors(): Map<string, NostrPubkey> {
    const m = new Map<string, NostrPubkey>();
    for (const s of this.d.seeded?.list() ?? []) m.set(`${s.video}|${s.root}`, s.author);
    return m;
  }

  private toKept(address: NfxAddress, w: NfxKeptVideoWire): KeptVideo {
    const base = {
      video: address,
      reasons: w.reasons,
      held: w.held,
      ...(w.filling === null
        ? {}
        : {
            filling: {
              rendition: w.filling.rendition,
              done: w.filling.done,
              total: w.filling.total,
            },
          }),
    };
    const job = w.job;
    if (job?.state === 'failed')
      return { ...base, state: 'failed', error: FAILURE_TEXT[job.error] };
    if (job?.state === 'fetching') return { ...base, state: 'fetching' };
    if (job?.state === 'waiting') return { ...base, state: 'waiting' };
    if (w.held.length === 0) return { ...base, state: 'waiting' };
    return { ...base, state: this.seeds() ? 'seeding' : 'kept' };
  }
}
