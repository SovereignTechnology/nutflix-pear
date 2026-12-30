/**
 * NfxWatch (ADR 0020): a free NFX video's page shows what it is (contracts v9) and plays it, free,
 * from its seeders (v11). Nothing on it pays, reacts or saves; a same-author NIP-71 twin's
 * comments show (slice 5d-4).
 */
import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mocks } from '@sovit/core';
import type {
  KeptState,
  MediaElementLike,
  NfxAddress,
  NfxPlayProblem,
  NfxPlaySession,
  NfxRenditionInfo,
  UnixSeconds,
} from '@sovit/core';
import { click, fire, render, type Rendered } from '../../../components/testing/render.js';
import type { Route } from '../../shared/route.js';
import { NfxWatch } from '../NfxWatch.js';

const { MockNetworkAdapter, NFX_VIDEOS, CHANNELS } = mocks;
const NFX = NFX_VIDEOS[0]!;

async function flush(rounds = 8): Promise<void> {
  await act(async () => {
    for (let i = 0; i < rounds; i++) await new Promise((r) => setTimeout(r, 0));
  });
}

let mounted: Rendered | undefined;
afterEach(() => {
  mounted?.unmount();
  mounted = undefined;
});

function mount(
  adapter: mocks.MockNetworkAdapter,
  videoId: NfxAddress = NFX.id,
): { r: Rendered; navigate: ReturnType<typeof vi.fn<(to: Route) => void>> } {
  const navigate = vi.fn<(to: Route) => void>();
  const r = render(createElement(NfxWatch, { adapter, navigate, videoId, now: mocks.FIXTURE_NOW }));
  mounted = r;
  return { r, navigate };
}

describe('NfxWatch', () => {
  it('shows the video and its channel, and a free Play', async () => {
    const adapter = new MockNetworkAdapter({ nfx: true });
    const { r, navigate } = mount(adapter);
    await flush();
    expect(r.get('.nf-watch__title').textContent).toBe(NFX.title);
    expect(r.get('.nf-nfxwatch__start button').textContent).toBe('Play — free');
    expect(r.container.textContent).toContain('Free · NFX');
    const channel = CHANNELS.find((c) => c.pubkey === NFX.author)!;
    expect(r.get('.nf-nfxwatch__channel').textContent).toContain(channel.profile.displayName);
    click(r.get('.nf-nfxwatch__channel'));
    expect(navigate).toHaveBeenLastCalledWith({ name: 'channel', pubkey: NFX.author });
  });

  it('plays only when asked, free: no paid session, stats, comments or money UI', async () => {
    const adapter = new MockNetworkAdapter({ nfx: true });
    const play = vi.spyOn(adapter, 'play');
    const playNfx = vi.spyOn(adapter, 'playNfx');
    const stats = vi.spyOn(adapter, 'stats');
    const comments = vi.spyOn(adapter, 'comments');
    const { r } = mount(adapter);
    await flush();
    expect(r.container.querySelector('video')).toBeNull();
    expect(playNfx).not.toHaveBeenCalled();
    click(r.get('.nf-nfxwatch__start button'));
    await flush();
    expect(playNfx).toHaveBeenCalledWith(NFX.id);
    const video = r.get('video.nf-nfxwatch__video');
    expect(video.getAttribute('src')).toBe(`fixture://nfx/${NFX.eventId}/720p`);
    for (const sel of [
      '.nf-sats--price',
      '.nf-reactions',
      '.nf-watch__actions',
      '.nf-watch__comments',
    ]) {
      expect(r.container.querySelector(sel), sel).toBeNull();
    }
    expect(play).not.toHaveBeenCalled();
    expect(stats).not.toHaveBeenCalled();
    expect(comments).not.toHaveBeenCalled();
  });

  it('v19: stats for nerds opens from the button, the video menu and n; addresses only on ask', async () => {
    const adapter = new MockNetworkAdapter({ nfx: true });
    const { r } = mount(adapter);
    await flush();
    click(r.get('.nf-nfxwatch__start button'));
    await flush();
    expect(r.container.querySelector('[data-testid="nerd-stats"]')).toBeNull();

    // The button.
    click(r.get('.nf-nfxwatch__nerd-toggle'));
    await flush();
    const panel = r.get('[data-testid="nerd-stats"]');
    expect(panel.textContent).toContain('origin.example');
    expect(panel.textContent).toContain('abababab'); // the fixture peer, by 8 hex
    expect(panel.textContent).not.toContain('ab'.repeat(32));
    expect(r.all('.nf-nerd__addr')).toHaveLength(0);
    expect(panel.textContent).not.toContain('203.0.113');

    // Addresses behind the switch, with the banner.
    click(r.get('.nf-nerd__switch input'));
    await flush();
    expect(r.get('.nf-nerd__banner')).toBeTruthy();
    expect(r.all('.nf-nerd__addr').map((e) => e.textContent)).toContain('203.0.113.7:50000');

    // n closes it; the video's own menu opens it again, with addresses off.
    fire(
      document.body,
      new KeyboardEvent('keydown', { key: 'n', bubbles: true, cancelable: true }),
    );
    await flush();
    expect(r.container.querySelector('[data-testid="nerd-stats"]')).toBeNull();
    fire(
      r.get('.nf-nfxwatch__screen'),
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }),
    );
    click(r.get('.nf-nerd-menu button'));
    await flush();
    expect(r.get('[data-testid="nerd-stats"]')).toBeTruthy();
    expect((r.get('.nf-nerd__switch input') as HTMLInputElement).checked).toBe(false);
    expect(r.all('.nf-nerd__addr')).toHaveLength(0);
    // Typing in a field never toggles it.
    const input = document.createElement('input');
    document.body.append(input);
    fire(input, new KeyboardEvent('keydown', { key: 'n', bubbles: true, cancelable: true }));
    input.remove();
    expect(r.get('[data-testid="nerd-stats"]')).toBeTruthy();
  });

  it("slice 5d-4: a NIP-71 video's NFX copy shows that event's comments, same author only", async () => {
    const legacy = mocks.VIDEOS.find((v) => v.author !== NFX.author)!;
    const same = new MockNetworkAdapter({ nfx: true });
    vi.spyOn(same, 'nfxVideo').mockResolvedValue({
      ...NFX,
      author: legacy.author,
      legacyId: legacy.id,
    });
    const asked = vi.spyOn(same, 'comments');
    const first = mount(same);
    await flush();
    expect(first.r.get('.nf-watch__comments')).toBeTruthy();
    expect(asked.mock.calls[0]?.[0]).toBe(legacy.id);
    first.r.unmount();
    mounted = undefined;

    // Another author's event: no thread at all, and nothing asked for it.
    const other = new MockNetworkAdapter({ nfx: true });
    vi.spyOn(other, 'nfxVideo').mockResolvedValue({ ...NFX, legacyId: legacy.id });
    const notAsked = vi.spyOn(other, 'comments');
    const { r } = mount(other);
    await flush();
    expect(r.container.querySelector('.nf-watch__comments')).toBeNull();
    expect(notAsked).not.toHaveBeenCalled();
  });

  it('switching quality closes the session and opens the other rendition', async () => {
    const adapter = new MockNetworkAdapter({ nfx: true });
    const closes: string[] = [];
    const real = adapter.playNfx.bind(adapter);
    const spy = vi.spyOn(adapter, 'playNfx').mockImplementation(async (addr, rendition) => {
      const s = await real(addr, rendition);
      return {
        ...s,
        close: () => {
          closes.push(s.rendition);
          return Promise.resolve();
        },
      };
    });
    const { r } = mount(adapter);
    await flush();
    click(r.get('.nf-nfxwatch__start button'));
    await flush();
    const select = r.get('.nf-nfxwatch__quality select') as HTMLSelectElement;
    expect([...select.options].map((o) => o.value)).toEqual(['720p', '360p']);
    act(() => {
      select.value = '360p';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();
    expect(spy).toHaveBeenLastCalledWith(NFX.id, '360p');
    expect(closes).toEqual(['720p']);
    expect(r.get('video').getAttribute('src')).toBe(`fixture://nfx/${NFX.eventId}/360p`);
    r.unmount();
    mounted = undefined;
    await flush();
    expect(closes).toEqual(['720p', '360p']);
  });

  it("v14: an element source is attached to the page's <video>, with no src, and detached when the page goes", async () => {
    const adapter = new MockNetworkAdapter({ nfx: true });
    const real = adapter.playNfx.bind(adapter);
    const attached: MediaElementLike[] = [];
    let detached = 0;
    vi.spyOn(adapter, 'playNfx').mockImplementation(async (addr, rendition) => {
      const s = await real(addr, rendition);
      return {
        ...s,
        source: {
          kind: 'element',
          attach: (el) => {
            attached.push(el);
            return () => {
              detached++;
            };
          },
        },
      };
    });
    const { r } = mount(adapter);
    await flush();
    click(r.get('.nf-nfxwatch__start button'));
    await flush();
    const video = r.get('video.nf-nfxwatch__video');
    expect(attached).toEqual([video]);
    expect(video.hasAttribute('src')).toBe(false);
    expect(detached).toBe(0);
    r.unmount();
    mounted = undefined;
    await flush();
    expect(detached).toBe(1);
  });

  it('v14: a session with setRendition switches quality in place; one that fails is reopened', async () => {
    const adapter = new MockNetworkAdapter({ nfx: true });
    const real = adapter.playNfx.bind(adapter);
    const asked: string[] = [];
    let fail = false;
    const opened: NfxPlaySession[] = [];
    const playNfx = vi.spyOn(adapter, 'playNfx').mockImplementation(async (addr, rendition) => {
      const s = await real(addr, rendition);
      const session: NfxPlaySession = {
        ...s,
        setRendition: (id) => {
          asked.push(id);
          return fail ? Promise.reject(new Error('relay-down: gone')) : Promise.resolve();
        },
      };
      opened.push(session);
      return session;
    });
    const { r } = mount(adapter);
    await flush();
    click(r.get('.nf-nfxwatch__start button'));
    await flush();
    const choose = (id: string): void => {
      const select = r.get('.nf-nfxwatch__quality select') as HTMLSelectElement;
      act(() => {
        select.value = id;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
    };
    choose('360p');
    await flush();
    expect(asked).toEqual(['360p']);
    expect(playNfx).toHaveBeenCalledTimes(1);
    expect((r.get('.nf-nfxwatch__quality select') as HTMLSelectElement).value).toBe('360p');

    fail = true;
    choose('720p');
    await flush();
    expect(asked).toEqual(['360p', '720p']);
    expect(playNfx).toHaveBeenCalledTimes(2);
    expect(playNfx).toHaveBeenLastCalledWith(NFX.id, '720p');
    expect(opened).toHaveLength(2);
  });

  it('v15: renditions an element source learns after attach reach the quality picker', async () => {
    const adapter = new MockNetworkAdapter({ nfx: true });
    const real = adapter.playNfx.bind(adapter);
    let renditions: readonly NfxRenditionInfo[] = [];
    const listeners = new Set<() => void>();
    vi.spyOn(adapter, 'playNfx').mockImplementation(async (addr, rendition) => {
      const s = await real(addr, rendition);
      return {
        videoId: s.videoId,
        rendition: 'auto',
        get renditions() {
          return renditions;
        },
        source: { kind: 'element', attach: () => () => undefined },
        setRendition: () => Promise.resolve(),
        onChange: (cb) => {
          listeners.add(cb);
          return () => listeners.delete(cb);
        },
        close: () => Promise.resolve(),
      };
    });
    const { r } = mount(adapter);
    await flush();
    click(r.get('.nf-nfxwatch__start button'));
    await flush();
    expect(r.container.querySelector('.nf-nfxwatch__quality')).toBeNull();
    expect(listeners.size).toBe(1);
    renditions = [
      { id: 'l0', bandwidth: 800_000, resolution: '640x360' },
      { id: 'l1', bandwidth: 2_500_000, resolution: '1280x720' },
    ];
    act(() => {
      for (const cb of listeners) cb();
    });
    const select = r.get('.nf-nfxwatch__quality select') as HTMLSelectElement;
    expect([...select.options].map((o) => o.textContent)).toEqual(['Auto', '640x360', '1280x720']);
    expect(select.value).toBe('');
    r.unmount();
    mounted = undefined;
    expect(listeners.size).toBe(0);
  });

  it('v15: the problems a session reports are shown, and a stopped play can be tried again', async () => {
    const adapter = new MockNetworkAdapter({ nfx: true });
    const real = adapter.playNfx.bind(adapter);
    let problems: NfxPlayProblem[] = [];
    let tell: () => void = () => undefined;
    const playNfx = vi.spyOn(adapter, 'playNfx').mockImplementation(async (addr, rendition) => {
      const s = await real(addr, rendition);
      return {
        ...s,
        get problems() {
          return problems;
        },
        onChange: (cb) => {
          tell = cb;
          return () => undefined;
        },
      };
    });
    const { r } = mount(adapter);
    await flush();
    click(r.get('.nf-nfxwatch__start button'));
    await flush();
    expect(r.container.querySelector('.nf-nfxwatch__problems')).toBeNull();
    problems = [
      { kind: 'origin', message: 'https://a.example/o: hash list: HTTP 503' },
      { kind: 'refused', message: 'Refused b.example/…/x.m4s: sha256 mismatch' },
      { kind: 'refused', message: 'Refused b.example/…/y.m4s: sha256 mismatch' },
    ];
    act(() => {
      tell();
    });
    const text = r.get('.nf-nfxwatch__problems').textContent;
    expect(text).toContain('2 files did not match the video’s hash list and were refused.');
    expect(text).toContain('Refused b.example/…/y.m4s: sha256 mismatch');
    expect(text).toContain('An origin did not serve a hash list that verifies, so it was skipped.');
    expect(r.container.querySelector('[role="alert"]')).toBeNull();
    problems = [
      ...problems,
      { kind: 'stopped', message: 'no origin served a hash list that verifies' },
    ];
    act(() => {
      tell();
    });
    expect(r.get('[role="alert"]').textContent).toContain(
      'Playback stopped. no origin served a hash list that verifies',
    );
    problems = [];
    click(r.get('.nf-nfxwatch__problem--stopped button'));
    await flush();
    expect(playNfx).toHaveBeenCalledTimes(2);
    expect(playNfx).toHaveBeenLastCalledWith(NFX.id);
  });

  it('v20: says when no peer can be reached, and while the play waits for one', async () => {
    const adapter = new MockNetworkAdapter({ nfx: true });
    const real = adapter.playNfx.bind(adapter);
    let problems: NfxPlayProblem[] = [];
    let waiting: 'no-peer' | 'slow' | null = null;
    let tell: () => void = () => undefined;
    vi.spyOn(adapter, 'playNfx').mockImplementation(async (addr, rendition) => {
      const s = await real(addr, rendition);
      return {
        ...s,
        get problems() {
          return problems;
        },
        get waiting() {
          return waiting;
        },
        onChange: (cb) => {
          tell = cb;
          return () => undefined;
        },
      };
    });
    const { r } = mount(adapter);
    await flush();
    click(r.get('.nf-nfxwatch__start button'));
    await flush();
    expect(r.container.querySelector('.nf-nfxwatch__problems')).toBeNull();
    waiting = 'no-peer';
    act(() => {
      tell();
    });
    expect(r.get('[data-testid="nfx-waiting"]').textContent).toContain(
      'Waiting for peers… No peer that holds this video is connected yet.',
    );
    waiting = 'slow';
    act(() => {
      tell();
    });
    expect(r.get('[data-testid="nfx-waiting"]').textContent).toContain(
      'The peers connected have not sent the next part yet.',
    );
    waiting = null;
    act(() => {
      tell();
    });
    expect(r.container.querySelector('.nf-nfxwatch__problems')).toBeNull();
    problems = [{ kind: 'peers', message: 'WebRTC gathered no network candidate' }];
    waiting = 'no-peer';
    act(() => {
      tell();
    });
    expect(r.get('[data-testid="nfx-peers-blocked"]').textContent).toContain(
      'This browser cannot connect to peers.',
    );
    // The reason it waits is the blocked WebRTC: one notice, not two.
    expect(r.container.querySelector('[data-testid="nfx-waiting"]')).toBeNull();
    expect(r.container.querySelector('[role="alert"]')).toBeNull();
  });

  it('v23: "No HTTPS" reads on, and turns off, in a play that has no numbers yet', async () => {
    const adapter = new MockNetworkAdapter({ nfx: true });
    const real = adapter.playNfx.bind(adapter);
    const flips: boolean[] = [];
    let peersOnly = true;
    vi.spyOn(adapter, 'playNfx').mockImplementation(async (addr, rendition) => {
      const s = await real(addr, rendition);
      return {
        ...s,
        waiting: 'no-peer',
        stats: () => Promise.resolve({ sources: [] }),
        get peersOnly() {
          return peersOnly;
        },
        setPeersOnly: (on) => {
          flips.push(on);
          peersOnly = on;
          return Promise.resolve();
        },
      };
    });
    const { r } = mount(adapter);
    await flush();
    click(r.get('.nf-nfxwatch__start button'));
    await flush();
    click(r.get('.nf-nfxwatch__nerd-toggle'));
    await flush();
    const box = (): HTMLInputElement =>
      r.get('[data-testid="nerd-peers-only"]') as HTMLInputElement;
    expect(box().checked).toBe(true);
    expect(r.get('[data-testid="nerd-https-off"]')).toBeTruthy();
    click(box());
    await flush();
    expect(flips).toEqual([false]);
    expect(box().checked).toBe(false);
    expect(r.container.querySelector('[data-testid="nerd-https-off"]')).toBeNull();
  });

  it('nobody seeding: says so, and Retry asks again', async () => {
    const adapter = new MockNetworkAdapter({ nfx: true, failWith: 'no-seeders' });
    const playNfx = vi.spyOn(adapter, 'playNfx');
    const { r } = mount(adapter);
    await flush();
    click(r.get('.nf-nfxwatch__start button'));
    await flush();
    expect(r.container.textContent).toContain('No seeders online');
    click(r.get('.nf-state--empty button'));
    await flush();
    expect(playNfx).toHaveBeenCalledTimes(2);
  });

  it('an unknown, deleted or priced address is "not found", with a way home', async () => {
    const adapter = new MockNetworkAdapter({ nfx: true });
    const missing = `38504:${NFX.author}:nfx:testnet:1:missing-video` as NfxAddress;
    const { r, navigate } = mount(adapter, missing);
    await flush();
    expect(r.container.textContent).toContain('Video not found');
    click(r.get('.nf-state--empty button'));
    expect(navigate).toHaveBeenLastCalledWith({ name: 'home' });
  });

  it('a relay failure shows a retryable error', async () => {
    const adapter = new MockNetworkAdapter({ nfx: true, failWith: 'relay-down' });
    const nfxVideo = vi.spyOn(adapter, 'nfxVideo');
    const { r } = mount(adapter);
    await flush();
    expect(r.container.textContent).toContain('Relay down');
    expect(nfxVideo).toHaveBeenCalledTimes(1);
    click(r.get('.nf-state--error button'));
    await flush();
    expect(nfxVideo).toHaveBeenCalledTimes(2);
  });

  describe('v21 (ADR 0027): keeping what is watched', () => {
    const NFX_ON = { enabled: true, network: 'nfx:testnet:1', scopedRelays: [] } as const;

    /** The player's element, made to look like it plays from `t`; `step(dt)` plays dt seconds. */
    function playing(r: Rendered): { el: HTMLVideoElement; step: (dt: number) => void } {
      const el = r.get('video.nf-nfxwatch__video') as HTMLVideoElement;
      let t = 0;
      Object.defineProperty(el, 'paused', { configurable: true, get: () => false });
      Object.defineProperty(el, 'currentTime', {
        configurable: true,
        get: () => t,
        set: (v: number) => {
          t = v;
        },
      });
      return {
        el,
        step: (dt: number) => {
          t += dt;
          fire(el, new Event('timeupdate'));
        },
      };
    }

    it('a minute played (a seek counts nothing) keeps it, once, and says so; pause saves the position', async () => {
      const adapter = new MockNetworkAdapter({ nfx: true });
      await adapter.updateSettings({ nfx: NFX_ON });
      const record = vi.spyOn(adapter.library, 'recordNfxProgress');
      const { r } = mount(adapter);
      await flush();
      click(r.get('.nf-nfxwatch__start button'));
      await flush();
      const { el, step } = playing(r);
      step(0);
      step(300); // a seek, not playing
      for (let i = 0; i < 58; i++) step(1);
      await flush();
      expect(r.container.querySelector('.nf-nfxwatch__kept')).toBeNull();
      expect((await adapter.library.nfxHistory()).items).toEqual([]);
      for (let i = 0; i < 3; i++) step(1);
      await flush();
      expect(r.get('.nf-nfxwatch__kept').textContent).toContain('seeding');
      const page = await adapter.library.nfxHistory();
      expect(page.items.map((i) => i.address)).toEqual([NFX.id]);
      expect((await adapter.kept.list()).map((k) => [k.video, k.state])).toEqual([
        [NFX.id, 'seeding'],
      ]);
      // Before the minute nothing was recorded; after it, a pause records where it is.
      expect(record).not.toHaveBeenCalled();
      fire(el, new Event('pause'));
      expect(record).toHaveBeenLastCalledWith(NFX.id, 361);
    });

    it('faster than 1× it waits for a minute of time too; slower, for a minute of the video', async () => {
      for (const [rate, dt, before, after] of [
        // 2×: 100 s of the video is 50 s of time, not yet; 122 s is 61 s.
        [2, 2, 50, 11],
        // 0.5×: 50 s of the video (100 s of time), not yet; 61 s is.
        [0.5, 0.5, 100, 22],
      ] as const) {
        const adapter = new MockNetworkAdapter({ nfx: true });
        await adapter.updateSettings({ nfx: NFX_ON });
        const { r } = mount(adapter);
        await flush();
        click(r.get('.nf-nfxwatch__start button'));
        await flush();
        const { el, step } = playing(r);
        Object.defineProperty(el, 'playbackRate', { configurable: true, get: () => rate });
        step(0);
        for (let i = 0; i < before; i++) step(dt);
        await flush();
        expect((await adapter.library.nfxHistory()).items).toEqual([]);
        for (let i = 0; i < after; i++) step(dt);
        await flush();
        expect((await adapter.library.nfxHistory()).items.map((i) => i.address)).toEqual([NFX.id]);
        mounted?.unmount();
        mounted = undefined;
      }
    });

    it('a short visit to a video already in the history saves where it got to', async () => {
      const adapter = new MockNetworkAdapter({ nfx: true });
      await adapter.updateSettings({ nfx: NFX_ON });
      adapter.setNfxHistory(NFX.id, 300, 1000 as UnixSeconds);
      const { r } = mount(adapter);
      await flush();
      click(r.get('.nf-nfxwatch__start button'));
      await flush();
      const { el, step } = playing(r);
      for (let i = 0; i < 30; i++) step(1);
      fire(el, new Event('pause'));
      await flush();
      const page = await adapter.library.nfxHistory();
      expect(page.items.map((i) => [i.address, i.positionSec])).toEqual([[NFX.id, 30]]);
    });

    it('a rate change between two ticks never counts time ahead of the clock', async () => {
      const adapter = new MockNetworkAdapter({ nfx: true });
      await adapter.updateSettings({ nfx: NFX_ON });
      const { r } = mount(adapter);
      await flush();
      click(r.get('.nf-nfxwatch__start button'));
      await flush();
      const { el, step } = playing(r);
      let rate = 2;
      Object.defineProperty(el, 'playbackRate', { configurable: true, get: () => rate });
      step(0);
      // 58 s of time at 2×.
      for (let i = 0; i < 58; i++) step(2);
      // Slowed to 0.5×; the next step was still played at 2× (1 s of time, not 4).
      rate = 0.5;
      step(2);
      await flush();
      expect((await adapter.library.nfxHistory()).items).toEqual([]);
      step(0.5);
      await flush();
      expect((await adapter.library.nfxHistory()).items.map((i) => i.address)).toEqual([NFX.id]);
    });

    it('a video left within a minute leaves nothing', async () => {
      const adapter = new MockNetworkAdapter({ nfx: true });
      await adapter.updateSettings({ nfx: NFX_ON });
      const record = vi.spyOn(adapter.library, 'recordNfxProgress');
      const { r } = mount(adapter);
      await flush();
      click(r.get('.nf-nfxwatch__start button'));
      await flush();
      const { el, step } = playing(r);
      for (let i = 0; i < 40; i++) step(1);
      fire(el, new Event('pause'));
      mounted?.unmount();
      mounted = undefined;
      await flush();
      // Asked (it would update an entry the history had), but nothing went in.
      expect(record).toHaveBeenCalledWith(NFX.id, 40);
      expect((await adapter.library.nfxHistory()).items).toEqual([]);
      expect(await adapter.kept.list()).toEqual([]);
    });

    it('with the history off a minute keeps nothing', async () => {
      const adapter = new MockNetworkAdapter({ nfx: true });
      await adapter.updateSettings({ nfx: NFX_ON, history: false });
      const { r } = mount(adapter);
      await flush();
      click(r.get('.nf-nfxwatch__start button'));
      await flush();
      const { step } = playing(r);
      for (let i = 0; i < 70; i++) step(1);
      await flush();
      expect(r.container.querySelector('.nf-nfxwatch__kept')).toBeNull();
      expect(await adapter.kept.list()).toEqual([]);
    });

    it('a player that goes while the mark is pending records where it was once that answers', async () => {
      const adapter = new MockNetworkAdapter({ nfx: true });
      await adapter.updateSettings({ nfx: NFX_ON });
      const record = vi.spyOn(adapter.library, 'recordNfxProgress');
      let answer = (): void => undefined;
      const realPlay = adapter.playNfx.bind(adapter);
      vi.spyOn(adapter, 'playNfx').mockImplementation(
        async (...args: Parameters<typeof realPlay>) => {
          const s = await realPlay(...args);
          const mark = s.markWatched?.bind(s);
          return Object.assign(s, {
            markWatched: () =>
              new Promise<KeptState | null>((resolve) => {
                answer = () => {
                  void mark?.().then(resolve);
                };
              }),
          });
        },
      );
      const { r } = mount(adapter);
      await flush();
      click(r.get('.nf-nfxwatch__start button'));
      await flush();
      const { step } = playing(r);
      step(0);
      for (let i = 0; i < 61; i++) step(1);
      await flush();
      mounted?.unmount();
      mounted = undefined;
      expect(record).not.toHaveBeenCalled();
      answer();
      await flush();
      expect(record).toHaveBeenCalledTimes(1);
      expect(record).toHaveBeenLastCalledWith(NFX.id, 61);
    });

    it('a pause while the mark is pending is recorded once it answers with a state', async () => {
      const adapter = new MockNetworkAdapter({ nfx: true });
      await adapter.updateSettings({ nfx: NFX_ON });
      const record = vi.spyOn(adapter.library, 'recordNfxProgress');
      let answer = (): void => undefined;
      const realPlay = adapter.playNfx.bind(adapter);
      vi.spyOn(adapter, 'playNfx').mockImplementation(
        async (...args: Parameters<typeof realPlay>) => {
          const s = await realPlay(...args);
          const mark = s.markWatched?.bind(s);
          return Object.assign(s, {
            markWatched: () =>
              new Promise<KeptState | null>((resolve) => {
                answer = () => {
                  void mark?.().then(resolve);
                };
              }),
          });
        },
      );
      const { r } = mount(adapter);
      await flush();
      click(r.get('.nf-nfxwatch__start button'));
      await flush();
      const { el, step } = playing(r);
      step(0);
      for (let i = 0; i < 61; i++) step(1);
      fire(el, new Event('pause'));
      await flush();
      expect(record).not.toHaveBeenCalled();
      answer();
      await flush();
      expect(record).toHaveBeenCalledTimes(1);
      expect(record).toHaveBeenLastCalledWith(NFX.id, 61);
    });

    it('what the page says follows the keep after the first answer (no second mark)', async () => {
      const adapter = new MockNetworkAdapter({ nfx: true });
      await adapter.updateSettings({ nfx: NFX_ON });
      const { r } = mount(adapter);
      await flush();
      click(r.get('.nf-nfxwatch__start button'));
      await flush();
      const { step } = playing(r);
      step(0);
      for (let i = 0; i < 61; i++) step(1);
      await flush();
      expect(r.get('.nf-nfxwatch__kept').textContent).toContain('seeding');
      adapter.setKept({
        video: NFX.id,
        reasons: ['watched'],
        state: 'failed',
        held: [],
        error: 'No seeder sent a file it needed.',
      });
      await flush();
      expect(r.get('.nf-nfxwatch__kept').textContent).toBe(
        'In your history, but this device could not keep it.',
      );
      // Another video's change is not this one's.
      adapter.setKept({
        video: NFX_VIDEOS[1]!.id,
        reasons: ['watched'],
        state: 'seeding',
        held: [],
      });
      await flush();
      expect(r.get('.nf-nfxwatch__kept').textContent).toContain('could not keep it');
    });

    it('resumes from `startAt` once the element knows its duration', async () => {
      const adapter = new MockNetworkAdapter({ nfx: true });
      const navigate = vi.fn<(to: Route) => void>();
      const r = render(
        createElement(NfxWatch, {
          adapter,
          navigate,
          videoId: NFX.id,
          now: mocks.FIXTURE_NOW,
          startAt: 95,
        }),
      );
      mounted = r;
      await flush();
      click(r.get('.nf-nfxwatch__start button'));
      await flush();
      const { el } = playing(r);
      Object.defineProperty(el, 'duration', { configurable: true, get: () => 600 });
      fire(el, new Event('loadedmetadata'));
      expect(el.currentTime).toBe(95);
    });

    it('shows the one-time notice while keeping is on, and Got it dismisses it for good', async () => {
      const adapter = new MockNetworkAdapter({ nfx: true });
      await adapter.updateSettings({ nfx: NFX_ON });
      const { r } = mount(adapter);
      await flush();
      expect(r.get('.nf-nfxwatch__notice').textContent).toContain('seeds it to other viewers');
      click(r.get('.nf-nfxwatch__notice-actions button'));
      await flush();
      expect(r.container.querySelector('.nf-nfxwatch__notice')).toBeNull();
      expect((await adapter.settings()).notices?.keep).toEqual(expect.any(Number));
      r.unmount();
      const again = mount(adapter);
      await flush();
      expect(again.r.container.querySelector('.nf-nfxwatch__notice')).toBeNull();
      // Seeding free videos off: no notice.
      const off = new MockNetworkAdapter({ nfx: true });
      await off.updateSettings({ nfx: { ...NFX_ON, seed: false } });
      mounted?.unmount();
      const third = mount(off);
      await flush();
      expect(third.r.container.querySelector('.nf-nfxwatch__notice')).toBeNull();
    });
  });
});
