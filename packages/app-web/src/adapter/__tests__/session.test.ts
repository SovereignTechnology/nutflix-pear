/**
 * The `element` source of a web play (contracts v14): one element at a time, everything the
 * player started stopped on detach and close, the player's refusal kept, renditions from its
 * levels by their rendition ids, and what the play allows handed to the player (pear #97).
 */
import { describe, expect, it, vi } from 'vitest';

import type { MediaElementLike, NfxAddress } from '@sovit/core';

import { FakeNfxPlayer } from '../../__tests__/support/fake-nfx-lib.js';
import { tick } from '../../__tests__/support/nfx.js';
import { WebAdapterError } from '../../errors.js';
import {
  START_WAIT_NOTICE_MS,
  WEB_MAX_PLAY_PROBLEMS,
  WebNfxSession,
  originSource,
  problemOf,
} from '../session.js';

const ADDR = `38504:${'a'.repeat(64)}:nfx:testnet:1:v` as NfxAddress;

const L360 = { index: 0, id: '360p', width: 640, height: 360, bitrate: 950_000 };
const L720 = { index: 1, id: '720p', width: 1280, height: 720, bitrate: 2_800_000 };

function session(player: FakeNfxPlayer, o: { pin?: string; renditions?: string[] } = {}) {
  const closed: WebNfxSession[] = [];
  const s = new WebNfxSession({
    videoId: ADDR,
    manifestJson: '{"kind":38504}',
    origins: [{ url: 'https://o.example/o' }],
    renditions: o.renditions,
    meshRelays: [],
    iceServers: [],
    pin: o.pin,
    player: () => player.init().then(() => player),
    onClose: (x) => closed.push(x),
  });
  return { s, closed };
}

function attach(s: WebNfxSession, el: MediaElementLike): () => void {
  return s.source.attach(el);
}

describe('WebNfxSession', () => {
  it('origins reach the player bare when they serve every rendition, else with their list', () => {
    expect(originSource({ url: 'https://a.example/o' })).toBe('https://a.example/o');
    expect(originSource({ url: 'https://a.example/o', renditions: ['360p'] })).toEqual({
      url: 'https://a.example/o',
      renditions: ['360p'],
    });
    expect(originSource({ url: 'https://a.example/o', renditions: [] })).toEqual({
      url: 'https://a.example/o',
      renditions: [],
    });
  });

  it('pear #97: the player gets the allowed renditions and each origin’s list, as given', async () => {
    const player = new FakeNfxPlayer();
    const s = new WebNfxSession({
      videoId: ADDR,
      manifestJson: '{}',
      origins: [
        { url: 'https://a.example/o', renditions: ['360p'] },
        { url: 'https://b.example/o' },
      ],
      renditions: ['360p', '720p'],
      meshRelays: [],
      iceServers: [],
      player: () => Promise.resolve(player),
    });
    attach(s, document.createElement('video'));
    await tick();
    expect(player.last.options.origins).toEqual([
      { url: 'https://a.example/o', renditions: ['360p'] },
      'https://b.example/o',
    ]);
    expect(player.last.options.renditions).toEqual(['360p', '720p']);
    // Nothing to restrict: no list at all (the library allows every rendition).
    const plain = new FakeNfxPlayer();
    attach(session(plain).s, document.createElement('video'));
    await tick();
    expect('renditions' in plain.last.options).toBe(false);
    expect(plain.last.options.origins).toEqual(['https://o.example/o']);
    await s.close();
  });

  it('attaching a second element detaches the first; detaching a stale one changes nothing', async () => {
    const player = new FakeNfxPlayer();
    const { s } = session(player);
    const a = document.createElement('video');
    const b = document.createElement('video');
    const offA = attach(s, a);
    await tick();
    const first = player.last;
    attach(s, b);
    await tick();
    expect(first.session.destroyed).toBe(1);
    expect(first.options.signal?.aborted).toBe(true);
    expect(player.last.el).toBe(b);
    offA();
    expect(player.last.session.destroyed).toBe(0);
    await s.close();
    expect(player.last.session.destroyed).toBe(1);
  });

  it('a detach before the player opened: the session it opens is destroyed at once', async () => {
    const player = new FakeNfxPlayer();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const s = new WebNfxSession({
      videoId: ADDR,
      manifestJson: '{}',
      origins: [{ url: 'https://o.example/o' }],
      meshRelays: ['wss://signal.example'],
      iceServers: [{ urls: ['stun:s.example:3478'] }],
      player: () => gate.then(() => player),
    });
    const off = attach(s, document.createElement('video'));
    off();
    release();
    await tick();
    expect(player.opens).toHaveLength(0);
  });

  it('closing is idempotent, told once, and an attach after it does nothing', async () => {
    const player = new FakeNfxPlayer();
    const { s, closed } = session(player);
    await s.close();
    await s.close();
    expect(closed).toEqual([s]);
    expect(s.closed).toBe(true);
    attach(s, document.createElement('video'))();
    await tick();
    expect(player.opens).toHaveLength(0);
  });

  it('the player’s refusal and its fatal errors are kept; events after a detach are not', async () => {
    const player = new FakeNfxPlayer();
    player.refuse = 'no origin served a hash list that verifies';
    const { s } = session(player);
    attach(s, document.createElement('video'));
    await tick();
    expect(s.error).toBe('no origin served a hash list that verifies');
    player.refuse = null;
    const off = attach(s, document.createElement('video'));
    await tick();
    const lib = player.last.session;
    lib.emit({ type: 'error', message: 'networkError:fragLoadError' });
    expect(s.error).toBe('networkError:fragLoadError');
    off();
    lib.emit({ type: 'error', message: 'late' });
    lib.parsed([{ index: 0, id: '360p', width: 1, height: 1, bitrate: 1 }]);
    expect(s.error).toBe('networkError:fragLoadError');
    expect(s.renditions).toEqual([]);
  });

  it('levels the player already has at open are the renditions, by id; one without a size has no resolution', async () => {
    const player = new FakeNfxPlayer();
    player.levels = [
      { index: 0, id: 'audio', width: 0, height: 0, bitrate: 96_000 },
      { index: 1, id: '1080p', width: 1920, height: 1080, bitrate: 5_000_000 },
      // The same rendition twice (a master playlist may list a variant twice): listed once.
      { index: 2, id: '1080p', width: 1920, height: 1080, bitrate: 5_000_000 },
    ];
    const { s } = session(player, { pin: '1080p' });
    expect(s.rendition).toBe('1080p');
    attach(s, document.createElement('video'));
    await tick();
    expect('level' in player.last.options).toBe(false);
    expect(player.last.session.setLevelCalls).toEqual([1]);
    expect(s.rendition).toBe('1080p');
    expect(s.renditions).toEqual([
      { id: 'audio', bandwidth: 96_000 },
      { id: '1080p', bandwidth: 5_000_000, resolution: '1920x1080' },
    ]);
  });

  it('setRendition before the player opened, or after a detach, is invalid-argument', async () => {
    const player = new FakeNfxPlayer();
    const { s } = session(player);
    await expect(s.setRendition('360p')).rejects.toBeInstanceOf(WebAdapterError);
    player.levels = [L360];
    const off = attach(s, document.createElement('video'));
    await tick();
    await s.setRendition('360p');
    off();
    await expect(s.setRendition('360p')).rejects.toMatchObject({ code: 'invalid-argument' });
  });

  it('a level the player itself refuses is invalid-argument', async () => {
    const player = new FakeNfxPlayer();
    player.levels = [L360];
    const { s } = session(player);
    attach(s, document.createElement('video'));
    await tick();
    player.last.session.levels = [];
    await expect(s.setRendition('360p')).rejects.toMatchObject({ code: 'invalid-argument' });
  });

  it('a viewer’s pick is played once the levels list it, by id, whatever its index; else hls.js picks', async () => {
    // The levels arrive after open, the pick at index 1.
    const later = new FakeNfxPlayer();
    const { s: a } = session(later, { pin: '720p' });
    attach(a, document.createElement('video'));
    await tick();
    expect(later.last.session.setLevelCalls).toEqual([]);
    later.last.session.parsed([L360, L720]);
    expect(later.last.session.setLevelCalls).toEqual([1]);
    expect(a.rendition).toBe('720p');
    // Once: a later levels event changes nothing.
    later.last.session.parsed([L360, L720]);
    expect(later.last.session.setLevelCalls).toEqual([1]);

    // The play does not offer it (not allowed, or its origin does not serve it): automatic.
    const cut = new FakeNfxPlayer();
    const { s: b } = session(cut, { pin: '720p', renditions: ['360p'] });
    expect(b.rendition).toBe('720p');
    attach(b, document.createElement('video'));
    await tick();
    cut.last.session.parsed([L360]);
    expect(cut.last.session.setLevelCalls).toEqual([]);
    expect(b.rendition).toBe('auto');
    expect(b.renditions.map((r) => r.id)).toEqual(['360p']);

    // No pick: nothing is set.
    const free = new FakeNfxPlayer();
    free.levels = [L360, L720];
    const { s: c } = session(free);
    attach(c, document.createElement('video'));
    await tick();
    expect(free.last.session.setLevelCalls).toEqual([]);
    expect(c.rendition).toBe('auto');
    await Promise.all([a.close(), b.close(), c.close()]);
  });

  it('only a <video> element is taken', () => {
    const { s } = session(new FakeNfxPlayer());
    expect(() => attach(s, { currentTime: 0, paused: true })).toThrow(/^invalid-argument: /);
    expect(() => attach(s, document.createElement('audio'))).toThrow(WebAdapterError);
  });

  it('a player whose init fails is tried again on the next attach', async () => {
    const player = new FakeNfxPlayer();
    player.failInit = true;
    const { s } = session(player);
    attach(s, document.createElement('video'));
    await tick();
    expect(s.error).toBe('wasm did not load');
    attach(s, document.createElement('video'));
    await tick();
    expect(player.opens).toHaveLength(1);
  });

  it('v15: renditions that arrive after attach, and every problem, are told to onChange', async () => {
    const player = new FakeNfxPlayer();
    const { s } = session(player);
    let told = 0;
    const off = s.onChange(() => {
      told += 1;
    });
    attach(s, document.createElement('video'));
    await tick();
    expect(s.renditions).toEqual([]);
    expect(told).toBe(0);
    const lib = player.last.session;
    lib.parsed([L360, L720]);
    expect(told).toBe(1);
    expect(s.renditions.map((r) => r.id)).toEqual(['360p', '720p']);
    await s.setRendition('720p');
    expect(lib.setLevelCalls).toEqual([1]);
    expect(told).toBe(2);
    expect(s.rendition).toBe('720p');
    lib.emit({
      type: 'origin',
      origin: 'https://a.example/o',
      ok: false,
      why: 'hash list: HTTP 503',
    });
    lib.emit({ type: 'origin', origin: 'https://b.example/o', ok: true });
    lib.emit({
      type: 'rejected',
      sha256: 'f'.repeat(64),
      url: 'https://b.example/o/' + 'e'.repeat(64) + '.m4s',
      why: 'sha256 mismatch',
    });
    lib.emit({ type: 'verified', sha256: 'f'.repeat(64), url: 'https://b.example/o/x.m4s' });
    lib.emit({ type: 'playing' });
    lib.emit({ type: 'error', message: 'play: NotAllowedError' });
    lib.emit({ type: 'error', message: 'networkError:fragLoadError' });
    expect(s.problems).toEqual([
      { kind: 'origin', message: 'https://a.example/o: hash list: HTTP 503' },
      { kind: 'refused', message: `Refused b.example/…/${'e'.repeat(64)}.m4s: sha256 mismatch` },
      { kind: 'stopped', message: 'networkError:fragLoadError' },
    ]);
    expect(told).toBe(5);
    expect(s.error).toBe('networkError:fragLoadError');
    off();
    lib.emit({ type: 'error', message: 'again' });
    expect(told).toBe(5);
    expect(s.problems).toHaveLength(4);
  });

  it('v20: a blocked mesh is a peers problem; waiting for a peer is told, and its end', async () => {
    const player = new FakeNfxPlayer();
    const { s } = session(player);
    let told = 0;
    s.onChange(() => {
      told += 1;
    });
    attach(s, document.createElement('video'));
    await tick();
    const lib = player.last.session;
    expect(s.waiting).toBeNull();
    lib.emit({ type: 'mesh', state: 'blocked', why: 'WebRTC gathered no network candidate' });
    expect(s.problems).toEqual([
      { kind: 'peers', message: 'WebRTC gathered no network candidate' },
    ]);
    expect(told).toBe(1);
    lib.emit({ type: 'waiting', reason: 'no-peer', peers: 0 });
    expect(s.waiting).toBe('no-peer');
    lib.emit({ type: 'waiting', reason: 'no-peer', peers: 0 });
    expect(told).toBe(2);
    lib.emit({ type: 'waiting', reason: 'slow', peers: 2 });
    expect(s.waiting).toBe('slow');
    lib.emit({ type: 'rescue', url: 'https://o.example/o/x.m4s' });
    expect(told).toBe(3);
    lib.emit({ type: 'resumed' });
    expect(s.waiting).toBeNull();
    expect(told).toBe(4);
    expect(s.problems).toHaveLength(1);
    expect(
      (['waiting', 'resumed', 'rescue'] as const).map((type) =>
        problemOf(
          type === 'waiting'
            ? { type, reason: 'slow', peers: 1 }
            : type === 'rescue'
              ? { type, url: 'x' }
              : { type },
        ),
      ),
    ).toEqual([null, null, null]);
  });

  it('ADR 0025: the segment source goes to the player with the mesh, and not without one', async () => {
    const player = new FakeNfxPlayer();
    const make = (meshRelays: string[]): WebNfxSession =>
      new WebNfxSession({
        videoId: ADDR,
        manifestJson: '{"kind":38504}',
        origins: [{ url: 'https://o.example/o' }],
        meshRelays,
        segmentSource: 'peers-then-https',
        iceServers: [],
        player: () => player.init().then(() => player),
      });
    attach(make(['wss://relay.example']), document.createElement('video'));
    await tick();
    expect(player.last.options.signaling).toEqual({
      kind: 'nostr',
      relays: ['wss://relay.example'],
    });
    expect(player.last.options.segmentSource).toBe('peers-then-https');
    attach(make([]), document.createElement('video'));
    await tick();
    expect(player.last.options.signaling).toBeUndefined();
    expect(player.last.options.segmentSource).toBeUndefined();
  });

  it('v20: the No HTTPS switch tells the player, is kept, and starts the next open with it', async () => {
    const player = new FakeNfxPlayer();
    const kept: boolean[] = [];
    const s = new WebNfxSession({
      videoId: ADDR,
      manifestJson: '{"kind":38504}',
      origins: [{ url: 'https://o.example/o' }],
      meshRelays: ['wss://relay.example'],
      segmentSource: 'peers-then-https',
      onPeersOnly: (on) => kept.push(on),
      iceServers: [],
      player: () => player.init().then(() => player),
    });
    let told = 0;
    s.onChange(() => {
      told += 1;
    });
    // Before the player opened: nothing to tell yet, but the choice holds.
    await s.setPeersOnly?.(true);
    expect(kept).toEqual([true]);
    expect(told).toBe(1);
    const detach = attach(s, document.createElement('video'));
    await tick();
    expect(player.last.options.segmentSource).toBe('peers-only');
    const lib = player.last.session;
    await s.setPeersOnly?.(false);
    expect(lib.segmentSources).toEqual(['peers-then-https']);
    await s.setPeersOnly?.(true);
    expect(lib.segmentSources).toEqual(['peers-then-https', 'peers-only']);
    expect(kept).toEqual([true, false, true]);
    // A value the player refuses is not kept.
    lib.refuseSegmentSource = true;
    await expect(s.setPeersOnly?.(false)).rejects.toMatchObject({ code: 'invalid-argument' });
    expect(kept).toEqual([true, false, true]);
    detach();
    attach(s, document.createElement('video'));
    await tick();
    expect(player.last.options.segmentSource).toBe('peers-only');
    await s.close();
    await expect(s.setPeersOnly?.(false)).rejects.toMatchObject({ code: 'invalid-argument' });
  });

  const switchable = (player: FakeNfxPlayer, kept: boolean[]): WebNfxSession =>
    new WebNfxSession({
      videoId: ADDR,
      manifestJson: '{"kind":38504}',
      origins: [{ url: 'https://o.example/o' }],
      meshRelays: ['wss://relay.example'],
      segmentSource: 'peers-then-https',
      onPeersOnly: (on) => kept.push(on),
      iceServers: [],
      player: () => player.init().then(() => player),
    });

  it('v20: waiting ends with the player that waited, and a detached one cannot set it', async () => {
    const player = new FakeNfxPlayer();
    const { s } = session(player);
    const detach = attach(s, document.createElement('video'));
    await tick();
    const lib = player.last.session;
    lib.emit({ type: 'waiting', reason: 'no-peer', peers: 0 });
    expect(s.waiting).toBe('no-peer');
    let told = 0;
    s.onChange(() => {
      told += 1;
    });
    detach();
    expect(s.waiting).toBeNull();
    expect(told).toBe(1);
    lib.emit({ type: 'waiting', reason: 'slow', peers: 1 });
    expect(s.waiting).toBeNull();
    expect(told).toBe(1);
    // Not waiting: detaching again says nothing.
    attach(s, document.createElement('video'))();
    expect(told).toBe(1);
  });

  it('v20: a player that cannot switch its segment source refuses the switch', async () => {
    const player = new FakeNfxPlayer();
    const kept: boolean[] = [];
    const s = switchable(player, kept);
    player.onSession = (lib) => {
      delete lib.setSegmentSource;
    };
    const detach = attach(s, document.createElement('video'));
    await tick();
    let told = 0;
    s.onChange(() => {
      told += 1;
    });
    await expect(s.setPeersOnly?.(true)).rejects.toMatchObject({ code: 'invalid-argument' });
    expect(kept).toEqual([]);
    expect(told).toBe(0);
    detach();
    attach(s, document.createElement('video'));
    await tick();
    expect(player.last.options.segmentSource).toBe('peers-then-https');
  });

  it('v20: a switch while the player opens reaches it, and a refused one stops the play', async () => {
    for (const refuse of [false, true]) {
      const player = new FakeNfxPlayer();
      const kept: boolean[] = [];
      const s = switchable(player, kept);
      let open = (): void => undefined;
      player.hold = new Promise((resolve) => {
        open = resolve;
      });
      player.onSession = (lib) => {
        lib.refuseSegmentSource = refuse;
      };
      attach(s, document.createElement('video'));
      await tick();
      const lib = player.last.session;
      expect(player.last.options.segmentSource).toBe('peers-then-https');
      await s.setPeersOnly?.(true);
      expect(kept).toEqual([true]);
      expect(lib.segmentSources).toEqual([]);
      open();
      await tick();
      if (refuse) {
        expect(lib.destroyed).toBe(1);
        expect(s.error).toBe('nfx: segmentSource peers-only needs signaling');
      } else {
        expect(lib.segmentSources).toEqual(['peers-only']);
        expect(lib.destroyed).toBe(0);
        expect(s.error).toBeNull();
      }
    }
  });

  it('nutflix #142: a player that opens with HTTPS off waits for peers, and the play says so until it opens', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const player = new FakeNfxPlayer();
      const s = switchable(player, []);
      let told = 0;
      s.onChange(() => {
        told += 1;
      });
      let open = (): void => undefined;
      player.hold = new Promise((resolve) => {
        open = resolve;
      });
      // Peers first: an origin starts the play when no peer does, so nothing is said.
      const detach = attach(s, document.createElement('video'));
      await vi.advanceTimersByTimeAsync(START_WAIT_NOTICE_MS * 2);
      expect(player.last.options.segmentSource).toBe('peers-then-https');
      expect(s.waiting).toBeNull();
      detach();

      // HTTPS off: no origin is asked for the files the video starts with, so the player opens
      // only once a peer has sent them.
      await s.setPeersOnly?.(true);
      told = 0;
      attach(s, document.createElement('video'));
      await vi.advanceTimersByTimeAsync(START_WAIT_NOTICE_MS - 1);
      expect(player.last.options.segmentSource).toBe('peers-only');
      expect(s.waiting).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      expect(s.waiting).toBe('no-peer');
      expect(told).toBe(1);
      // It opens: what it waits for from then on is the player's to say.
      open();
      await vi.advanceTimersByTimeAsync(0);
      expect(s.waiting).toBeNull();
      expect(told).toBe(2);
      expect(s.error).toBeNull();
      player.last.session.emit({ type: 'waiting', reason: 'slow', peers: 1 });
      expect(s.waiting).toBe('slow');
      await s.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('nutflix #142: while the player opens, the stats already say where the segments come from', async () => {
    const player = new FakeNfxPlayer();
    const s = switchable(player, []);
    expect(await s.stats()).toEqual({ sources: [], transport: { source: 'peers-then-https' } });
    await s.setPeersOnly?.(true);
    let open = (): void => undefined;
    player.hold = new Promise((resolve) => {
      open = resolve;
    });
    attach(s, document.createElement('video'));
    await tick();
    // Stats for nerds draws its switch from this: on, with HTTPS off, before any peer came.
    expect(await s.stats()).toEqual({ sources: [], transport: { source: 'peers-only' } });
    open();
    await tick();
    // Open: the player's own numbers from here on (this fake's have no mesh).
    expect((await s.stats()).transport).toBeUndefined();
    await s.close();
    expect(await s.stats()).toEqual({ sources: [] });
    // A play without the switch says nothing of it.
    const plain = session(new FakeNfxPlayer()).s;
    expect(await plain.stats()).toEqual({ sources: [] });
  });

  it('nutflix #142: a player that opens in time, or fails, leaves no notice of waiting', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const player = new FakeNfxPlayer();
      const s = switchable(player, []);
      await s.setPeersOnly?.(true);
      // Opened before the notice was due: none comes later.
      attach(s, document.createElement('video'));
      await vi.advanceTimersByTimeAsync(START_WAIT_NOTICE_MS * 2);
      expect(player.opens).toHaveLength(1);
      expect(s.waiting).toBeNull();
      // One that waited and then failed (its browser's WebRTC is blocked, say) is a stop.
      let fail = (): void => undefined;
      player.hold = new Promise((_, reject) => {
        fail = (): void => {
          reject(new Error('nfx: peers only, and this browser’s WebRTC is blocked'));
        };
      });
      attach(s, document.createElement('video'));
      await vi.advanceTimersByTimeAsync(START_WAIT_NOTICE_MS);
      expect(s.waiting).toBe('no-peer');
      fail();
      await vi.advanceTimersByTimeAsync(0);
      expect(s.waiting).toBeNull();
      expect(s.error).toBe('nfx: peers only, and this browser’s WebRTC is blocked');
      await s.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('nutflix #142: HTTPS switched back on while such a player opens: it is given up, and one opens with peers first', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const player = new FakeNfxPlayer();
      const kept: boolean[] = [];
      const s = switchable(player, kept);
      await s.setPeersOnly?.(true);
      let open = (): void => undefined;
      player.hold = new Promise((resolve) => {
        open = resolve;
      });
      const el = document.createElement('video');
      attach(s, el);
      await vi.advanceTimersByTimeAsync(START_WAIT_NOTICE_MS);
      const waited = player.last;
      expect(waited.options.segmentSource).toBe('peers-only');
      expect(s.waiting).toBe('no-peer');

      player.hold = null;
      await s.setPeersOnly?.(false);
      expect(kept).toEqual([true, false]);
      // The notice went with the player that waited, which was told to stop.
      expect(s.waiting).toBeNull();
      expect(waited.options.signal?.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(player.opens).toHaveLength(2);
      expect(player.last.el).toBe(el);
      expect(player.last.options.segmentSource).toBe('peers-then-https');
      expect(player.last.options.signal?.aborted).toBe(false);
      // Should the first one open after all, it is destroyed, and what it says is not heard.
      open();
      await vi.advanceTimersByTimeAsync(0);
      expect(waited.session.destroyed).toBe(1);
      waited.session.emit({ type: 'waiting', reason: 'no-peer', peers: 0 });
      expect(s.waiting).toBeNull();
      expect(player.last.session.destroyed).toBe(0);
      // Open: a switch from here on goes to the player, as before.
      await s.setPeersOnly?.(true);
      expect(player.opens).toHaveLength(2);
      expect(player.last.session.segmentSources).toEqual(['peers-only']);
      await s.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('v20: no switch without a mesh, or without a segment source to switch', () => {
    const player = new FakeNfxPlayer();
    const base = {
      videoId: ADDR,
      manifestJson: '{"kind":38504}',
      origins: [{ url: 'https://o.example/o' }],
      iceServers: [],
      player: () => player.init().then(() => player),
    };
    expect(
      new WebNfxSession({ ...base, meshRelays: [], segmentSource: 'peers-then-https' })
        .setPeersOnly,
    ).toBeUndefined();
    expect(
      new WebNfxSession({ ...base, meshRelays: ['wss://relay.example'] }).setPeersOnly,
    ).toBeUndefined();
    expect(
      typeof new WebNfxSession({
        ...base,
        meshRelays: ['wss://relay.example'],
        segmentSource: 'peers-only',
      }).setPeersOnly,
    ).toBe('function');
  });

  it('v15: a refusal at open is a stopped problem; nothing is told after close', async () => {
    const player = new FakeNfxPlayer();
    player.refuse =
      'no origin served a hash list that verifies (https://a.example/o: hash list: HTTP 503)';
    const { s } = session(player);
    const seen: string[] = [];
    s.onChange(() => {
      seen.push(s.problems.at(-1)?.kind ?? 'none');
    });
    attach(s, document.createElement('video'));
    await tick();
    expect(seen).toEqual(['stopped']);
    expect(s.problems[0]?.message).toMatch(/^no origin served a hash list that verifies/);
    await s.close();
    let late = 0;
    s.onChange(() => {
      late += 1;
    })();
    expect(late).toBe(0);
  });

  it('v15: problems are capped at the newest WEB_MAX_PLAY_PROBLEMS', async () => {
    const player = new FakeNfxPlayer();
    const { s } = session(player);
    attach(s, document.createElement('video'));
    await tick();
    for (let i = 0; i < WEB_MAX_PLAY_PROBLEMS + 5; i++) {
      player.last.session.emit({ type: 'error', message: `e${String(i)}` });
    }
    expect(s.problems).toHaveLength(WEB_MAX_PLAY_PROBLEMS);
    expect(s.problems[0]?.message).toBe('e5');
  });

  it('v15: the mesh’s refused segments, which nfx’s player only logs, are refusals too', () => {
    expect(
      problemOf({
        type: 'log',
        message: 'mesh: rejected p2p bytes for https://o.example/o/abc.m4s: sha256 mismatch',
      }),
    ).toEqual({
      kind: 'refused',
      message: 'Refused o.example/…/abc.m4s from a peer: sha256 mismatch',
    });
    expect(
      problemOf({
        type: 'log',
        message: 'mesh: rejected http bytes for https://o.example/o/abc.m4s: not on the hash list',
      }),
    ).toEqual({
      kind: 'refused',
      message: 'Refused o.example/…/abc.m4s from an origin: not on the hash list',
    });
    expect(problemOf({ type: 'log', message: 'levels: 360p 720p' })).toBeNull();
  });

  it('nutflix #142: the library’s keep event is no problem and changes nothing', async () => {
    const player = new FakeNfxPlayer();
    const { s } = session(player);
    let told = 0;
    s.onChange(() => {
      told += 1;
    });
    attach(s, document.createElement('video'));
    await tick();
    // This client passes no keep store, so the library never sends it; were it to, nothing shows.
    expect(Object.hasOwn(player.last.options, 'keep')).toBe(false);
    player.last.session.emit({ type: 'keep', state: 'failed', why: 'the store could not be read' });
    expect(problemOf({ type: 'keep', state: 'keeping' })).toBeNull();
    expect(s.problems).toEqual([]);
    expect(told).toBe(0);
  });
});
