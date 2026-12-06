import { describe, expect, it } from 'vitest';

import type { PeerSpend, UnixSeconds } from '../../contracts/index.js';
import { CHANNELS, fakeHex64, ME, MINTS, NFX_VIDEOS, VIDEOS } from '../fixtures.js';
import { MockNetworkAdapter } from '../mock-network-adapter.js';
import { MockWallet } from '../mock-wallet.js';

describe('fixtures', () => {
  it('are deterministic and internally consistent', () => {
    expect(VIDEOS.length).toBe(12);
    for (const v of VIDEOS) {
      expect(v.id).toMatch(/^[0-9a-f]{64}$/);
      expect(CHANNELS.some((c) => c.pubkey === v.author)).toBe(true);
      expect(v.renditions.length).toBe(v.kind === 22 ? 1 : 3);
      for (const r of v.renditions)
        expect(r.hyper.blob.blockLength).toBe(Math.ceil(r.size / 65_536));
      expect(v.price.split.seeder + v.price.split.creator).toBe(100);
      expect(v.event.tags.filter((t) => t[0] === 'imeta').length).toBe(v.renditions.length);
    }
  });

  it('fakeHex64 does not collide across fixture ids (L4 finding: channels shared pubkeys)', () => {
    const pubkeys = new Set(CHANNELS.map((c) => c.pubkey));
    expect(pubkeys.size).toBe(CHANNELS.length);
    const ids = new Set(VIDEOS.map((v) => v.id));
    expect(ids.size).toBe(VIDEOS.length);
    const cores = new Set(VIDEOS.flatMap((v) => v.renditions.map((r) => r.hyper.core)));
    expect(cores.size).toBe(VIDEOS.reduce((n, v) => n + v.renditions.length, 0));
    const many = new Set<string>();
    for (let i = 0; i < 5000; i++) many.add(fakeHex64(`pk:x${i}`));
    expect(many.size).toBe(5000);
  });
});

describe('MockNetworkAdapter', () => {
  it('feeds page and filter', async () => {
    const a = new MockNetworkAdapter();
    const p1 = await a.feed({ source: 'trending', limit: 5 });
    expect(p1.items.length).toBe(5);
    expect(p1.next).toBeDefined();
    const p2 = await a.feed({ source: 'trending', limit: 5, cursor: p1.next! });
    expect(p2.items[0]?.id).not.toBe(p1.items[0]?.id);
    const shorts = await a.feed({ source: 'shorts' });
    expect(shorts.items.every((v) => v.kind === 22)).toBe(true);
    const subs = await a.feed({ source: 'subscriptions' });
    const subd = await a.subscriptions();
    expect(subs.items.every((v) => subd.includes(v.author))).toBe(true);
  });

  it('the network feed (v13) lists the NFX videos newest first, and nothing without NFX', async () => {
    const on = await new MockNetworkAdapter({ nfx: true }).feed({ source: 'network', limit: 50 });
    expect(on.items.length).toBeGreaterThan(0);
    expect(on.items.every((v) => v.kind === 38504)).toBe(true);
    const times = on.items.map((v) => v.publishedAt);
    expect(times).toEqual([...times].sort((a, b) => b - a));
    expect((await new MockNetworkAdapter().feed({ source: 'network' })).items).toEqual([]);
  });

  it('v21: library.forget stops keeping a video as watched, with or without a history entry', async () => {
    const a = new MockNetworkAdapter({ nfx: true });
    const v = NFX_VIDEOS[0]!.id;
    a.setKept({ video: v, reasons: ['watched', 'downloaded'], state: 'seeding', held: ['720p'] });
    await a.library.forget(v);
    expect((await a.kept.list()).map((k) => [k.video, k.reasons])).toEqual([[v, ['downloaded']]]);
  });

  it('v21: the Seed switch moves held videos between seeding and kept, and says so', async () => {
    const a = new MockNetworkAdapter({ nfx: true });
    const on = { enabled: true, network: 'nfx:testnet:1', scopedRelays: [] } as const;
    await a.updateSettings({ nfx: on });
    const [v0, v1] = [NFX_VIDEOS[0]!.id, NFX_VIDEOS[1]!.id];
    a.setKept({ video: v0, reasons: ['watched'], state: 'seeding', held: ['720p'] });
    a.setKept({ video: v1, reasons: ['watched'], state: 'failed', held: [], error: 'x' });
    const changed: string[] = [];
    a.kept.onChange((v) => changed.push(v));
    const states = async (): Promise<string[][]> =>
      (await a.kept.list()).map((k) => [k.video, k.state]).sort();
    await a.updateSettings({ nfx: { ...on, seed: false } });
    expect(await states()).toEqual(
      [
        [v0, 'kept'],
        [v1, 'failed'],
      ].sort(),
    );
    expect(changed).toEqual([v0]);
    await a.updateSettings({ nfx: { ...on, seed: false }, history: true });
    expect(changed).toEqual([v0]);
    await a.updateSettings({ nfx: on });
    expect((await states()).find((x) => x[0] === v0)?.[1]).toBe('seeding');
    expect(changed).toEqual([v0, v0]);
  });

  it('v21: with the history off a paid play records no position; existing ones stay', async () => {
    const a = new MockNetworkAdapter();
    const [v0, v1] = [VIDEOS[0]!.id, VIDEOS[1]!.id];
    await a.library.recordProgress(v0, 30);
    await a.updateSettings({ history: false });
    await a.library.recordProgress(v1, 40);
    await a.library.recordProgress(v0, 99);
    await a.updateSettings({ history: true });
    expect((await a.library.history()).items.map((i) => [i.video.id, i.positionSec])).toEqual([
      [v0, 30],
    ]);
  });

  it('v21: marking a free play watched keeps a saved resume position', async () => {
    const a = new MockNetworkAdapter({ nfx: true });
    await a.updateSettings({
      nfx: { enabled: true, network: 'nfx:testnet:1', scopedRelays: [] },
    });
    const v = NFX_VIDEOS[0]!.id;
    a.setNfxHistory(v, 300, 1 as UnixSeconds);
    const s = await a.playNfx(v);
    await s.markWatched?.();
    const page = await a.library.nfxHistory();
    expect(page.items.map((i) => [i.address, i.positionSec])).toEqual([[v, 300]]);
  });

  it('search + related + stats', async () => {
    const a = new MockNetworkAdapter();
    expect((await a.search({ text: 'ceramics' })).items.length).toBeGreaterThan(0);
    const v = VIDEOS[0]!;
    const rel = await a.related(v.id, 3);
    expect(rel.length).toBe(3);
    expect(rel.every((r) => r.id !== v.id)).toBe(true);
    expect((await a.stats(v.id)).seedersOnline).toBeGreaterThan(0);
  });

  it('reactions (v4): like/dislike counts, newest reaction wins, unreact returns to neutral', async () => {
    const a = new MockNetworkAdapter();
    const v = VIDEOS[0]!;
    const base = await a.stats(v.id);
    expect(base.myReaction).toBeUndefined();
    expect(base.reactions).toBe(base.likes + base.dislikes);

    await a.react(v.id, '+');
    const liked = await a.stats(v.id);
    expect(liked).toMatchObject({
      myReaction: 'like',
      likes: base.likes + 1,
      dislikes: base.dislikes,
    });

    await a.react(v.id, '-'); // replaces the like, never stacks
    const disliked = await a.stats(v.id);
    expect(disliked).toMatchObject({
      myReaction: 'dislike',
      likes: base.likes,
      dislikes: base.dislikes + 1,
    });

    await a.unreact(v.id); // neutral — un-like/un-dislike is NOT a `-` reaction
    const neutral = await a.stats(v.id);
    expect(neutral.myReaction).toBeUndefined();
    expect(neutral).toMatchObject({ likes: base.likes, dislikes: base.dislikes });
    expect((await a.library.liked()).some((x) => x.id === v.id)).toBe(false);
  });

  it('comments: sort, page, and post', async () => {
    const a = new MockNetworkAdapter();
    const v = VIDEOS[1]!;
    const top = await a.comments(v.id, 'top');
    for (let i = 1; i < top.items.length; i++)
      expect(top.items[i - 1]!.reactions).toBeGreaterThanOrEqual(top.items[i]!.reactions);
    const mine = await a.comment(v.id, 'hello');
    expect(mine.author).toBe(ME);
    expect((await a.comments(v.id, 'new')).items[0]?.id).toBe(mine.id);
  });

  it('play: charges the wallet and reports per-peer spend; pause stops paying', async () => {
    let tickFn: (() => void) | null = null;
    const wallet = new MockWallet({ balances: { [MINTS.a]: 1000 } });
    const a = new MockNetworkAdapter({
      wallet,
      setInterval: (fn) => ((tickFn = fn), () => (tickFn = null)),
      blocksPerSecond: 4,
    });
    const v = VIDEOS[0]!; // 1 sat/block on mint a
    const s = await a.play(v.id);
    let peers: readonly PeerSpend[] = [];
    s.onPeers((p) => (peers = p));
    (tickFn as unknown as () => void)();
    expect(await wallet.balance(MINTS.a)).toBe(996);
    expect(peers.reduce((n, p) => n + p.blocks, 0)).toBe(4);
    s.pause();
    (tickFn as unknown as () => void)();
    expect(await wallet.balance(MINTS.a)).toBe(996);
    await s.close();
    expect(tickFn).toBeNull();
  });

  it('error states are reachable by option', async () => {
    const v = VIDEOS[0]!;
    await expect(new MockNetworkAdapter({ failWith: 'no-seeders' }).play(v.id)).rejects.toThrow(
      /no-seeders/,
    );
    await expect(new MockNetworkAdapter({ failWith: 'no-balance' }).play(v.id)).rejects.toThrow(
      /no-balance/,
    );
    expect((await new MockNetworkAdapter({ failWith: 'no-signer' }).signer()).pubkey).toBeNull();
    await expect(
      new MockNetworkAdapter({ failWith: 'relay-down' }).feed({ source: 'trending' }),
    ).rejects.toThrow(/relay-down/);
  });

  it('wallet: quote → poll → balance, and send/receive round-trip', async () => {
    const w = new MockWallet({ balances: { [MINTS.a]: 10 }, quotePollsUntilPaid: 2 });
    const q = await w.mintQuote(MINTS.a, 90 as never);
    expect((await w.pollQuote(q)).state).toBe('UNPAID');
    expect((await w.pollQuote(q)).state).toBe('ISSUED');
    expect(await w.balance(MINTS.a)).toBe(100);
    const set = await w.send(6 as never, { p2pk: '02aa' as never, mint: MINTS.a });
    expect(set.proofs.map((p) => p.amount)).toEqual([4, 2]);
    expect(await w.balance(MINTS.a)).toBe(94);
    await expect(w.send(1000 as never, { p2pk: '02aa' as never, mint: MINTS.a })).rejects.toThrow(
      /insufficient/,
    );
    expect((await w.history({ limit: 1 }))[0]?.direction).toBe('out');
  });
});
