/**
 * `NfxBeaconWatch` (found by the slice 5f exit run): beacons are ephemeral (NFX-04), so a play
 * holds a live subscription until one names a source, at most one republish interval; what
 * arrived is cached for a beacon's lifetime, bounded; the Watch page opens it ahead of a play.
 */
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { NfxVideo, NostrEvent, NostrFilter, RelayUrl } from '../../contracts/index.js';
import {
  KIND_BEACON,
  VideoAddr,
  beaconContentText,
  beaconFilter,
  beaconTags,
} from '../../nfx/index.js';
import {
  MAX_BEACON_BYTES,
  MAX_BEACONS_PER_S,
  MAX_BEACONS_PER_VIDEO,
  MAX_BEACON_VIDEOS,
  NFX_BEACON_KEEP_S,
  NFX_BEACON_RETRY_MAX_MS,
  NFX_BEACON_RETRY_MS,
  NFX_BEACON_WAIT_MS,
  NfxBeaconWatch,
} from '../nfx-beacon-watch.js';

const R1 = 'wss://scoped-1.test' as RelayUrl;
const R2 = 'wss://scoped-2.test' as RelayUrl;

function video(n: number): NfxVideo {
  return {
    id: `38504:${'a'.repeat(64)}:nfx:testnet:1:video-${String(n).padStart(7, '0')}`,
    namespace: 'nfx:testnet:1',
  } as unknown as NfxVideo;
}

/** A valid beacon for `v` dated `createdAt`: of a seeder of its own, or of `sk`. */
function beacon(v: NfxVideo, createdAt: number, sk = generateSecretKey()): NostrEvent {
  const addr = VideoAddr.parse(v.id.slice(v.id.indexOf('nfx:')));
  const tags = beaconTags(v.id, createdAt, 120);
  if (!addr.ok || !tags.ok) throw new Error('bad test beacon');
  const content = beaconContentText({
    v: 1,
    video: addr.value,
    endpoints: [{ t: 'https', url: 'https://origin.example/nfx' }],
    skipped: [],
    chunks: 'all',
    priceHint: 0n,
    acceptsMints: [],
    free: true,
  });
  return signed(sk, createdAt, tags.value, content);
}

function signed(
  sk: Uint8Array,
  createdAt: number,
  tags: readonly (readonly string[])[],
  content: string,
): NostrEvent {
  return finalizeEvent(
    { kind: KIND_BEACON, created_at: createdAt, tags: tags.map((t) => [...t]), content },
    sk,
  ) as unknown as NostrEvent;
}

interface Sub {
  readonly filter: NostrFilter;
  readonly relays: readonly RelayUrl[];
  readonly push: (e: NostrEvent) => void;
  /** The relay closing it (down, unreachable, the socket dropped). */
  readonly drop: (reason: string) => void;
  closed: boolean;
}

function rigged(): {
  readonly w: NfxBeaconWatch;
  readonly subs: Sub[];
  readonly clock: { now: number };
  readonly timers: { at: number; fn: () => void; dead: boolean }[];
  readonly advance: (ms: number) => void;
} {
  const subs: Sub[] = [];
  const clock = { now: 1_800_000_000 };
  const timers: { at: number; fn: () => void; dead: boolean }[] = [];
  let ms = 0;
  const w = new NfxBeaconWatch({
    subscribe: (filter, relays, onEvent, onClose) => {
      const s: Sub = {
        filter,
        relays,
        push: onEvent,
        drop: (reason) => onClose?.(reason),
        closed: false,
      };
      subs.push(s);
      return () => {
        s.closed = true;
      };
    },
    now: () => clock.now,
    timers: {
      setTimeout: (fn, delay) => {
        const t = { at: ms + delay, fn, dead: false };
        timers.push(t);
        return t;
      },
      clearTimeout: (h) => {
        (h as { dead: boolean }).dead = true;
      },
    },
  });
  const advance = (step: number): void => {
    const end = ms + step;
    for (;;) {
      const next = timers.filter((t) => !t.dead && t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (next === undefined) break;
      ms = next.at;
      clock.now = 1_800_000_000 + Math.floor(ms / 1000);
      next.dead = true;
      next.fn();
    }
    ms = end;
    clock.now = 1_800_000_000 + Math.floor(ms / 1000);
  };
  return { w, subs, clock, timers, advance };
}

const any = (evs: readonly NostrEvent[]): boolean => evs.length > 0;

describe('NfxBeaconWatch in core (ADR 0022)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("beaconFilter: kind 20464 with the video's namespace and address (NFX-04 §5)", () => {
    const v = video(1);
    expect(beaconFilter(v)).toEqual({
      kinds: [KIND_BEACON],
      '#n': ['nfx:testnet:1'],
      '#a': [v.id],
    });
  });

  it("runs on the runtime's own timers when none are passed (a browser has no unref)", async () => {
    vi.useFakeTimers();
    let closed = 0;
    const w = new NfxBeaconWatch({
      subscribe: () => () => {
        closed++;
      },
      now: () => Math.floor(Date.now() / 1000),
    });
    const waited = w.wait(video(2), [R1], (e) => e.length > 0, 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(waited).resolves.toEqual([]);
    expect(closed).toBe(0);
    await vi.advanceTimersByTimeAsync(NFX_BEACON_WAIT_MS * 2);
    expect(closed).toBe(1);
    w.close();
  });
});

describe('NfxBeaconWatch', () => {
  it('a waiting play opens on the first beacon that names a source, not before', async () => {
    const { w, subs, clock } = rigged();
    const v = video(1);
    const done: { v: NostrEvent[] | null } = { v: null };
    const p = w.wait(v, [R1], any).then((evs) => {
      done.v = evs;
    });
    expect(subs).toHaveLength(1);
    const [sub] = subs;
    // The video's beacons, live, from a little before now (none is ever stored).
    expect(sub?.filter).toMatchObject({ kinds: [20464], '#a': [v.id], '#n': [v.namespace] });
    expect(sub?.filter.since).toBe(clock.now - NFX_BEACON_KEEP_S);
    expect(sub?.relays).toEqual([R1]);
    await Promise.resolve();
    expect(done.v).toBeNull();
    const b = beacon(v, clock.now);
    sub?.push(b);
    await p;
    expect(done.v).toEqual([b]);
  });

  it('answers at once from what arrived earlier (the Watch page), within its lifetime', async () => {
    const { w, subs, clock, advance } = rigged();
    const v = video(2);
    w.watch(v, [R1]);
    const b = beacon(v, clock.now);
    subs[0]?.push(b);
    expect(await w.wait(v, [R1], any)).toEqual([b]);
    // One subscription served both.
    expect(subs).toHaveLength(1);
    // Past its lifetime it is gone, and a play waits again.
    advance((NFX_BEACON_KEEP_S + 1) * 1000);
    expect(w.seen(v)).toEqual([]);
  });

  it('with nobody seeding, the wait ends after one republish interval with nothing', async () => {
    const { w, subs, advance } = rigged();
    const v = video(3);
    const done: { v: NostrEvent[] | null } = { v: null };
    const p = w.wait(v, [R1], any).then((evs) => {
      done.v = evs;
    });
    advance(NFX_BEACON_WAIT_MS - 1);
    await Promise.resolve();
    expect(done.v).toBeNull();
    advance(1);
    await p;
    expect(done.v).toEqual([]);
    // The subscription stays for the warm-up, then closes on its own.
    expect(subs[0]?.closed).toBe(false);
    advance(120_000);
    expect(subs[0]?.closed).toBe(true);
  });

  it('a beacon that names no source keeps the play waiting', async () => {
    const { w, subs, clock, advance } = rigged();
    const v = video(4);
    const paid = beacon(v, clock.now);
    const free = beacon(v, clock.now);
    const done: { v: NostrEvent[] | null } = { v: null };
    const p = w
      .wait(v, [R1], (evs) => evs.some((e) => e.id === free.id))
      .then((evs) => {
        done.v = evs;
      });
    subs[0]?.push(paid);
    await Promise.resolve();
    expect(done.v).toBeNull();
    advance(1000);
    subs[0]?.push(free);
    await p;
    expect(done.v?.map((e) => e.id).sort()).toEqual([paid.id, free.id].sort());
  });

  it('no scoped relay: nothing to wait for', async () => {
    const { w, subs } = rigged();
    expect(await w.wait(video(5), [], any)).toEqual([]);
    w.watch(video(5), []);
    expect(subs).toEqual([]);
  });

  it('other relays: a new subscription on them, what was seen kept', () => {
    const { w, subs, clock } = rigged();
    const v = video(6);
    w.watch(v, [R1]);
    const b = beacon(v, clock.now);
    subs[0]?.push(b);
    w.watch(v, [R2]);
    expect(subs[0]?.closed).toBe(true);
    expect(subs[1]?.relays).toEqual([R2]);
    expect(w.seen(v)).toEqual([b]);
  });

  it('bounded: beacons per video, and idle videos', () => {
    const { w, subs, clock, advance } = rigged();
    const v = video(7);
    w.watch(v, [R1]);
    const sent = Array.from({ length: MAX_BEACONS_PER_VIDEO + 5 }, () => {
      const b = beacon(v, clock.now);
      subs[0]?.push(b);
      advance(1000);
      return b;
    });
    // The oldest went; newest first.
    expect(w.seen(v)).toEqual(sent.slice(5).reverse());
    for (let n = 100; n < 100 + MAX_BEACON_VIDEOS; n++) w.watch(video(n), [R1]);
    // The oldest idle video was dropped and its subscription closed.
    expect(w.seen(v)).toEqual([]);
    expect(subs[0]?.closed).toBe(true);
  });

  it("keeps one beacon per seeder, its newest valid one, so one key can't take every place", () => {
    const { w, subs, clock } = rigged();
    const v = video(13);
    w.watch(v, [R1, R2]);
    const sk = generateSecretKey();
    const other = beacon(v, clock.now - 5);
    const [older, newer] = [beacon(v, clock.now - 20, sk), beacon(v, clock.now - 10, sk)];
    subs[0]?.push(older);
    subs[0]?.push(other);
    subs[0]?.push(newer);
    // The older one again, from another relay; and a newer one that is no valid beacon.
    subs[1]?.push(older);
    subs[1]?.push(signed(sk, clock.now, [['a', v.id]], '{}'));
    expect(w.seen(v)).toEqual([other, newer]);
  });

  it("another video's beacon does not take the place of its seeder's for this one", () => {
    const { w, subs, clock } = rigged();
    const [v, other] = [video(19), video(20)];
    w.watch(v, [R1]);
    const sk = generateSecretKey();
    const own = beacon(v, clock.now - 10, sk);
    subs[0]?.push(own);
    // From a relay that does not keep to the filter.
    subs[0]?.push(beacon(other, clock.now, sk));
    subs[0]?.push(beacon(other, clock.now));
    expect(w.seen(v)).toEqual([own]);
  });

  it('beacons dated ahead neither stay longer nor push the honest ones out', () => {
    const { w, subs, clock, advance } = rigged();
    const v = video(14);
    w.watch(v, [R1]);
    // A full set from one sender, a key each, dated as far ahead as NFX-03 lets them be.
    const ahead = Array.from({ length: MAX_BEACONS_PER_VIDEO }, (_, i) => {
      if (i % MAX_BEACONS_PER_S === 0) advance(1000);
      const b = beacon(v, clock.now + 890);
      subs[0]?.push(b);
      return b;
    });
    expect(w.seen(v)).toHaveLength(MAX_BEACONS_PER_VIDEO);
    const honest = Array.from({ length: 20 }, () => {
      advance(1000);
      const b = beacon(v, clock.now);
      subs[0]?.push(b);
      return b;
    });
    const seen = w.seen(v);
    expect(seen).toHaveLength(MAX_BEACONS_PER_VIDEO);
    expect(seen.slice(0, 20)).toEqual([...honest].reverse());
    // Gone with their lifetime from the arrival on, whatever date they carry.
    advance((NFX_BEACON_KEEP_S - 19) * 1000);
    expect(w.seen(v).filter((e) => ahead.includes(e))).toEqual([]);
    expect(w.seen(v)).toHaveLength(20);
  });

  it("one dated ahead gives way to its sender's next one when its time is over", () => {
    const { w, subs, clock, advance } = rigged();
    const v = video(18);
    w.watch(v, [R1]);
    const sk = generateSecretKey();
    subs[0]?.push(beacon(v, clock.now + 890, sk));
    advance((NFX_BEACON_KEEP_S + 1) * 1000);
    const next = beacon(v, clock.now, sk);
    subs[0]?.push(next);
    expect(w.seen(v)).toEqual([next]);
  });

  it('a seeder whose clock is a little ahead is heard like the others', async () => {
    const { w, subs, clock } = rigged();
    const v = video(15);
    const p = w.wait(v, [R1], any);
    const b = beacon(v, clock.now + 300);
    subs[0]?.push(b);
    expect(await p).toEqual([b]);
  });

  it('what is no valid beacon, or too large, takes no place', () => {
    const { w, subs, clock } = rigged();
    const v = video(16);
    w.watch(v, [R1]);
    const good = beacon(v, clock.now);
    const tags = good.tags;
    // With a member that NFX-03 does not know, and a reader ignores: letters of two bytes each.
    const noted = (letters: number): NostrEvent => {
      const content = { ...(JSON.parse(good.content) as object), note: 'é'.repeat(letters) };
      return signed(generateSecretKey(), clock.now, tags, JSON.stringify(content));
    };
    for (const bad of [
      { ...good, sig: '0'.repeat(128) },
      signed(generateSecretKey(), clock.now, tags, 'not JSON'),
      signed(generateSecretKey(), clock.now, [], good.content),
      // Valid but for its size: blanks around the JSON.
      signed(generateSecretKey(), clock.now, tags, good.content.padEnd(MAX_BEACON_BYTES + 1)),
      noted(MAX_BEACON_BYTES / 2),
    ])
      subs[0]?.push(bad);
    expect(w.seen(v)).toEqual([]);
    const large = signed(
      generateSecretKey(),
      clock.now,
      tags,
      good.content.padEnd(MAX_BEACON_BYTES),
    );
    const short = noted(10);
    subs[0]?.push(large);
    subs[0]?.push(short);
    expect(w.seen(v)).toEqual([large, short]);
  });

  it('content of more letters than a beacon has bytes is not even encoded', () => {
    const { w, subs, clock } = rigged();
    const v = video(19);
    w.watch(v, [R1]);
    const { content, tags } = beacon(v, clock.now);
    const long = (letters: number): NostrEvent =>
      signed(generateSecretKey(), clock.now, tags, content.padEnd(letters));
    const [most, over] = [long(MAX_BEACON_BYTES), long(MAX_BEACON_BYTES + 1)];
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    try {
      subs[0]?.push(over);
      expect(encode).not.toHaveBeenCalled();
      subs[0]?.push(most);
      expect(encode).toHaveBeenCalledWith(most.content);
    } finally {
      encode.mockRestore();
    }
    expect(w.seen(v)).toEqual([most]);
  });

  it('a relay that floods is read no faster than MAX_BEACONS_PER_S; the others still are', () => {
    const { w, subs, clock, advance } = rigged();
    const v = video(17);
    w.watch(v, [R1, R2]);
    for (let i = 0; i < MAX_BEACONS_PER_S + 7; i++) subs[0]?.push(beacon(v, clock.now));
    expect(w.seen(v)).toHaveLength(MAX_BEACONS_PER_S);
    const other = beacon(v, clock.now);
    subs[1]?.push(other);
    expect(w.seen(v)).toContainEqual(other);
    advance(1000);
    const next = beacon(v, clock.now);
    subs[0]?.push(next);
    expect(w.seen(v)[0]).toEqual(next);
    expect(w.seen(v)).toHaveLength(MAX_BEACONS_PER_S + 2);
  });

  it('one subscription per relay (ADR 0026)', () => {
    const { w, subs, clock } = rigged();
    const v = video(9);
    w.watch(v, [R1, R2, R1]);
    expect(subs.map((x) => x.relays)).toEqual([[R1], [R2]]);
    const a = beacon(v, clock.now);
    const b = beacon(v, clock.now);
    subs[0]?.push(a);
    subs[1]?.push(b);
    expect(new Set(w.seen(v))).toEqual(new Set([a, b]));
  });

  it('a relay that closes the subscription is asked again, backing off; the others stay open', () => {
    const { w, subs, clock, advance } = rigged();
    const v = video(10);
    w.watch(v, [R1, R2], NFX_BEACON_WAIT_MS * 10);
    const r1 = (): Sub[] => subs.filter((x) => x.relays[0] === R1);
    subs[0]?.drop('connection failed');
    advance(NFX_BEACON_RETRY_MS - 1);
    expect(r1()).toHaveLength(1);
    advance(1);
    expect(r1()).toHaveLength(2);
    // Down again before it sent anything: twice the wait.
    r1()[1]?.drop('connection failed');
    advance(NFX_BEACON_RETRY_MS * 2 - 1);
    expect(r1()).toHaveLength(2);
    advance(1);
    expect(r1()).toHaveLength(3);
    // The wait stops doubling at the cap.
    for (let i = 0; i < 10; i++) {
      r1().at(-1)?.drop('connection failed');
      advance(NFX_BEACON_RETRY_MAX_MS);
    }
    expect(r1()).toHaveLength(13);
    // A relay that sent a beacon and then dropped is asked again after the first wait.
    const b = beacon(v, clock.now);
    r1().at(-1)?.push(b);
    r1().at(-1)?.drop('socket closed');
    advance(NFX_BEACON_RETRY_MS);
    expect(r1()).toHaveLength(14);
    expect(w.seen(v)).toContainEqual(b);
    // R2 was never touched.
    expect(subs.filter((x) => x.relays[0] === R2)).toHaveLength(1);
    expect(subs.find((x) => x.relays[0] === R2)?.closed).toBe(false);
  });

  it('no reopen once the watch ends or the watcher closes; a late close report is ignored', () => {
    const { w, subs, advance } = rigged();
    const v = video(11);
    w.watch(v, [R1], 1_000);
    subs[0]?.drop('connection failed');
    advance(1_000); // the reopen and the end of the watch fall due together
    const after = subs.length;
    advance(NFX_BEACON_RETRY_MAX_MS * 4);
    expect(subs.length).toBeLessThanOrEqual(after);
    expect(subs.every((x) => x.closed)).toBe(true);
    // After close(): a relay closing it now opens nothing.
    const u = rigged();
    u.w.watch(v, [R1]);
    u.w.close();
    u.subs[0]?.drop('closed by us');
    u.advance(NFX_BEACON_RETRY_MAX_MS * 2);
    expect(u.subs).toHaveLength(1);
  });

  it('a subscription that reports its close before it returns is not kept', () => {
    const subs: { closed: boolean }[] = [];
    const timers: (() => void)[] = [];
    const w = new NfxBeaconWatch({
      subscribe: (_f, _r, _on, onClose) => {
        const s = { closed: false };
        subs.push(s);
        if (subs.length === 1) onClose?.('no relay could be reached');
        return () => {
          s.closed = true;
        };
      },
      now: () => 1_800_000_000,
      timers: {
        setTimeout: (fn) => {
          timers.push(fn);
          return fn;
        },
        clearTimeout: () => undefined,
      },
    });
    w.watch(video(12), [R1]);
    expect(subs[0]?.closed).toBe(true);
    // The reopen is pending, the second is not called yet.
    expect(subs).toHaveLength(1);
    w.close();
  });

  it('close: every wait answers with what it has, every subscription closes', async () => {
    const { w, subs, clock } = rigged();
    const v = video(8);
    const b = beacon(v, clock.now);
    const p = w.wait(v, [R1], () => false);
    subs[0]?.push(b);
    w.close();
    expect(await p).toEqual([b]);
    expect(subs[0]?.closed).toBe(true);
    expect(await w.wait(v, [R1], any)).toEqual([]);
  });
});
