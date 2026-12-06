/**
 * Contracts v21 (ADR 0027): the host's side of keeping what is watched. A minute played keeps the
 * video only while a history is kept and NFX is on; the author goes into `seeded.json` first; the
 * list is named by address; a stalled keep resumes only against the same manifest root, from the
 * seeders its beacons name now.
 */
import type { NfxAddress, NfxVideo, NostrPubkey, Settings, Sha256Hex } from '@sovit/core';
import { describe, expect, it } from 'vitest';

import type { SessionId } from '../../ipc/protocol.js';
import type { NfxKeptVideoWire } from '../../ipc/worker-protocol.js';
import { silentLogger } from '../log.js';
import type { NfxHistory } from '../nfx/history.js';
import { NfxKeepingHost, videoOfAddress, type NfxKeepingDeps } from '../nfx/keeping.js';
import type { SeededVideo } from '../nfx/seeded.js';
import { DEFAULT_NFX, DEFAULT_SETTINGS } from '../settings/settings.js';

const AUTHOR = 'ab'.repeat(32) as NostrPubkey;
const ROOT = 'cd'.repeat(32) as Sha256Hex;
const D = 'nfx:testnet:1:video-aaaa';
const ADDR = `38504:${AUTHOR}:${D}` as NfxAddress;
const SID = 'sid-1' as SessionId;
const VIDEO = { id: ADDR, author: AUTHOR, root: ROOT, segs: 4 } as unknown as NfxVideo;

const wire = (o: Partial<NfxKeptVideoWire> = {}): NfxKeptVideoWire => ({
  video: D,
  root: ROOT,
  segs: 4,
  held: ['720p'],
  filling: null,
  reasons: ['watched'],
  job: null,
  ...o,
});

function rig(
  o: {
    settings?: Partial<Settings>;
    kept?: NfxKeptVideoWire[];
    historyFails?: boolean;
    /** The seeded write waits for `releaseSeeded()`. */
    holdSeeded?: boolean;
  } = {},
) {
  const calls: string[] = [];
  /** Who is signed in, and whom each history change was asked for. */
  let who = 'user-a';
  const asked: (string | null)[] = [];
  let releaseSeeded = (): void => undefined;
  const seeded: SeededVideo[] = [];
  let kept = o.kept ?? [];
  const resumed: unknown[] = [];
  let manifest: NfxVideo | null = VIDEO;
  let sources: { peers: never[]; iroh: { node: string }[] } | null = {
    peers: [],
    iroh: [{ node: 'n1' }],
  };
  const settings: Settings = { ...DEFAULT_SETTINGS, ...o.settings };
  const deps: NfxKeepingDeps = {
    settings: () => settings,
    history: {
      signedIn: () => Promise.resolve(who),
      markWatched: async (a: NfxAddress, as?: Promise<string | null>) => {
        calls.push(`history:${a}`);
        asked.push(as === undefined ? null : await as);
        return o.historyFails === true
          ? Promise.reject(new Error('nfx history: the stored list cannot be read now'))
          : Promise.resolve();
      },
      forget: (a: NfxAddress) => {
        calls.push(`forget:${a}`);
        return o.historyFails === true
          ? Promise.reject(new Error('nfx history: the stored list cannot be read now'))
          : Promise.resolve(true);
      },
    } as unknown as NfxHistory,
    seeded: {
      list: () => seeded,
      add: (v) => {
        calls.push('seeded');
        seeded.push(v);
        if (o.holdSeeded !== true) return Promise.resolve();
        return new Promise<void>((resolve) => {
          releaseSeeded = resolve;
        });
      },
    },
    keepPlay: (sid, reason) => {
      calls.push(`keep:${sid}:${reason}`);
      return Promise.resolve({ state: 'filling' });
    },
    list: () => Promise.resolve(kept),
    drop: (video, reason) => {
      calls.push(`drop:${video}:${reason}`);
      kept = kept.filter((k) => k.video !== video);
      return Promise.resolve(true);
    },
    resume: (a) => {
      resumed.push(a);
      return Promise.resolve();
    },
    manifest: () => Promise.resolve(manifest),
    sources: () => Promise.resolve(sources as never),
    log: silentLogger,
  };
  const k = new NfxKeepingHost(deps);
  return {
    k,
    deps,
    calls,
    seeded,
    resumed,
    asked,
    signIn: (u: string) => {
      who = u;
    },
    releaseSeeded: () => {
      releaseSeeded();
    },
    setManifest: (m: NfxVideo | null) => {
      manifest = m;
    },
    setSources: (s: typeof sources) => {
      sources = s;
    },
  };
}

describe('NfxKeepingHost (ADR 0027)', () => {
  it('names a video by `<namespace>:<id>` from its address', () => {
    expect(videoOfAddress(ADDR)).toBe(D);
    expect(videoOfAddress('38504')).toBeNull();
  });

  it('marks watched: author first, then the history, then the worker keeps it', async () => {
    const r = rig();
    expect(await r.k.markWatched(SID, VIDEO)).toBe('fetching');
    expect(r.calls).toEqual(['seeded', `history:${ADDR}`, `keep:${SID}:watched`]);
    expect(r.seeded).toEqual([{ video: D, author: AUTHOR, root: ROOT }]);
  });

  it('a worker that will not keep it answers `failed`, the video still in the history', async () => {
    const r = rig();
    const k = new NfxKeepingHost({
      ...r.deps,
      keepPlay: () => Promise.reject(new Error('forbidden: over the cap')),
    });
    expect(await k.markWatched(SID, VIDEO)).toBe('failed');
    expect(r.calls).toEqual(['seeded', `history:${ADDR}`]);
  });

  it('keeps nothing while the history is off, or NFX is', async () => {
    const off = rig({ settings: { history: false } });
    expect(await off.k.markWatched(SID, VIDEO)).toBeNull();
    expect(off.calls).toEqual([]);
    const noNfx = rig({ settings: { nfx: { ...DEFAULT_NFX, enabled: false } } });
    expect(await noNfx.k.markWatched(SID, VIDEO)).toBeNull();
    expect(noNfx.calls).toEqual([]);
  });

  it('lists by address with the state the viewer reads; one with no recorded author is left out', async () => {
    const r = rig({
      kept: [
        wire(),
        wire({
          held: [],
          filling: { rendition: '720p', done: 2, total: 6 },
          job: { state: 'fetching' },
        }),
        wire({ video: 'nfx:testnet:1:video-other' }),
      ],
    });
    r.seeded.push({ video: D, author: AUTHOR, root: ROOT });
    const list = await r.k.list();
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ video: ADDR, state: 'seeding', held: ['720p'] });
    expect(list[1]).toMatchObject({
      state: 'fetching',
      filling: { rendition: '720p', done: 2, total: 6 },
    });
    const noSeed = rig({
      settings: { nfx: { ...DEFAULT_NFX, seed: false } },
      kept: [wire({ job: { state: 'failed', error: 'disk-cap' } }), wire()],
    });
    noSeed.seeded.push({ video: D, author: AUTHOR, root: ROOT });
    const [failed, kept] = await noSeed.k.list();
    expect(failed).toMatchObject({ state: 'failed' });
    expect(failed?.error).toMatch(/space/);
    expect(kept?.state).toBe('kept');
  });

  it('forget: out of the history, and no longer kept as watched (downloaded stays)', async () => {
    const r = rig({ kept: [wire()] });
    await r.k.forget(ADDR);
    expect(r.calls).toEqual([`forget:${ADDR}`, `drop:${D}:watched`]);
    const all = rig({ kept: [wire()] });
    await all.k.remove(ADDR);
    expect(all.calls).toEqual([`drop:${D}:watched`, `drop:${D}:downloaded`]);
  });

  it('the history entry is for the user signed in when it was asked, not after the seeded write', async () => {
    const r = rig({ holdSeeded: true });
    const marking = r.k.markWatched(SID, VIDEO);
    // Another key signs in while the seeded record is being written.
    r.signIn('user-b');
    r.releaseSeeded();
    expect(await marking).toBe('fetching');
    expect(r.asked).toEqual(['user-a']);
  });

  it('a history that cannot be changed now: nothing is kept, and Remove keeps the copy', async () => {
    const r = rig({ kept: [wire()], historyFails: true });
    await expect(r.k.markWatched(SID, VIDEO)).rejects.toThrow('cannot be read');
    await expect(r.k.forget(ADDR)).rejects.toThrow('cannot be read');
    // No keep asked for, no copy dropped.
    expect(r.calls).toEqual(['seeded', `history:${ADDR}`, `forget:${ADDR}`]);
  });

  it('retries a failed keep from the seeders its beacons name now, against the same root only', async () => {
    const filling = { rendition: '720p', done: 1, total: 6 };
    const r = rig({
      kept: [wire({ held: [], filling, job: { state: 'failed', error: 'fetch' } })],
    });
    await r.k.retry(ADDR);
    expect(r.resumed).toEqual([
      { video: D, root: ROOT, segs: 4, rendition: '720p', peers: [], iroh: [{ node: 'n1' }] },
    ]);
    // A manifest that moved on to another root is never fetched for.
    r.setManifest({ ...VIDEO, root: 'ef'.repeat(32) } as NfxVideo);
    await expect(r.k.retry(ADDR)).rejects.toThrow(/not-found|changed/);
    r.setManifest(VIDEO);
    r.setSources(null);
    await expect(r.k.retry(ADDR)).rejects.toThrow(/no-seeders|nobody/);
    // A job that is running is left alone.
    const busy = rig({ kept: [wire({ held: [], filling, job: { state: 'fetching' } })] });
    await busy.k.retry(ADDR);
    expect(busy.resumed).toEqual([]);
  });

  it('resumes stalled keeps at start, skipping running jobs and unknown authors; never throws', async () => {
    const filling = { rendition: '720p', done: 1, total: 6 };
    const r = rig({
      kept: [
        wire({ held: [], filling }),
        wire({ held: [], filling, job: { state: 'fetching' } }),
        wire({ video: 'nfx:testnet:1:video-other', held: [], filling }),
      ],
    });
    r.seeded.push({ video: D, author: AUTHOR, root: ROOT });
    expect(await r.k.resumeAll()).toBe(1);
    r.setSources(null);
    expect(await r.k.resumeAll()).toBe(0);
  });

  it('a worker change reaches listeners by address', () => {
    const r = rig();
    r.seeded.push({ video: D, author: AUTHOR, root: ROOT });
    const got: NfxAddress[] = [];
    const off = r.k.onChange((a) => got.push(a));
    r.k.changed(D);
    r.k.changed('nfx:testnet:1:video-unknown');
    off();
    r.k.changed(D);
    expect(got).toEqual([ADDR]);
  });
});
