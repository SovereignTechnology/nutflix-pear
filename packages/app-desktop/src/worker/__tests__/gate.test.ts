import { EventEmitter } from 'node:events';

import type Hypercore from 'hypercore';
import { silentLogger } from '@sovit/seeder';
import { describe, expect, it } from 'vitest';

import { CreditPool } from '../playback/credit.js';
import type { GateClock, GateWire } from '../playback/gate.js';
import {
  DEFAULT_BITRATE_KBPS,
  GIVE_UP_MS,
  PACE_HEADROOM,
  PlaybackGate,
  SWEEP_MS,
  SessionClosedError,
  bytesPerSecondOf,
  prefetchBlocksFor,
} from '../playback/gate.js';

const BS = 1000;

/** A hypercore stand-in: blocks become local when `deliver(i)` is called. */
class FakeCore extends EventEmitter {
  readonly key = new Uint8Array(32).fill(7);
  readonly opened = true;
  readonly local = new Set<number>();
  readonly gets: number[] = [];
  readonly downloads: { start: number; end: number }[] = [];
  closed = 0;
  /** While set, a `get` is still looking on the disk: it has not asked anybody yet. */
  onDisk: Promise<void> | null = null;
  private readonly waiting = new Map<number, Request[]>();

  /** Blocks somebody still waits for, by `get` or by range. */
  get open(): number[] {
    return [...this.waiting.keys()].sort((a, b) => a - b);
  }

  has(i: number): Promise<boolean> {
    return Promise.resolve(this.local.has(i));
  }
  ready(): Promise<void> {
    return Promise.resolve();
  }
  seek(bytes: number): Promise<[number, number]> {
    return Promise.resolve([Math.floor(bytes / BS), bytes % BS]);
  }
  async get(
    i: number,
    opts: { activeRequests?: unknown[]; onwait?: (i: number) => void } = {},
  ): Promise<Uint8Array> {
    this.gets.push(i);
    if (!this.local.has(i)) {
      if (this.onDisk !== null) await this.onDisk;
      opts.onwait?.(i);
      const { request, landed } = this.when(i);
      opts.activeRequests?.push(request);
      await landed;
    }
    return new Uint8Array(BS).fill(i);
  }
  /** hypercore's: ends the requests in `list`, their `get`s reject. */
  clearRequests(list: unknown[]): void {
    for (const request of list.splice(0) as Request[])
      this.end(request, new Error('REQUEST_CANCELLED'));
  }
  download(r: { start: number; end: number }): { done(): Promise<void>; destroy(): void } {
    this.downloads.push(r);
    const { request, landed } = this.when(r.start);
    return {
      done: () => landed,
      destroy: () => {
        this.end(request, null);
      },
    };
  }
  close(): Promise<void> {
    this.closed++;
    return Promise.resolve();
  }
  deliver(i: number): void {
    if (this.local.has(i)) return;
    this.local.add(i);
    this.emit('download', i, BS, { remotePublicKey: new Uint8Array(32) });
    for (const request of this.waiting.get(i) ?? []) request.end(null);
    this.waiting.delete(i);
  }
  private end(request: Request, err: Error | null): void {
    const left = (this.waiting.get(request.index) ?? []).filter((x) => x !== request);
    if (left.length > 0) this.waiting.set(request.index, left);
    else this.waiting.delete(request.index);
    request.end(err);
  }
  private when(index: number): { request: Request; landed: Promise<void> } {
    let end: Request['end'] = () => undefined;
    const landed = new Promise<void>((resolve, reject) => {
      end = (err) => {
        if (err === null) resolve();
        else reject(err);
      };
    });
    const request = { index, end };
    if (this.local.has(index)) end(null);
    else this.waiting.set(index, [...(this.waiting.get(index) ?? []), request]);
    return { request, landed };
  }
}

interface Request {
  readonly index: number;
  end(err: Error | null): void;
}

/** What the router would say: which blocks a seeder was asked for, and which of them it sits on. */
class FakeWire implements GateWire {
  readonly out = new Set<number>();
  readonly silent = new Set<number>();
  readonly abandoned: number[] = [];
  expected(quietMs: number): ReadonlySet<number> {
    expect(quietMs).toBe(GIVE_UP_MS);
    return new Set([...this.out].filter((i) => !this.silent.has(i)));
  }
  abandon(blocks: ReadonlySet<number>, release: () => void): void {
    release();
    this.abandoned.push(...blocks);
  }
}

class FakeClock implements GateClock {
  t = 0;
  private timers: { at: number; cb: () => void; id: number }[] = [];
  private seq = 0;
  now(): number {
    return this.t;
  }
  get armed(): number {
    return this.timers.length;
  }
  setTimeout(cb: () => void, ms: number): unknown {
    const id = ++this.seq;
    this.timers.push({ at: this.t + ms, cb, id });
    return id;
  }
  clearTimeout(h: unknown): void {
    this.timers = this.timers.filter((x) => x.id !== h);
  }
  advance(ms: number): void {
    this.t += ms;
    const due = this.timers.filter((x) => x.at <= this.t);
    this.timers = this.timers.filter((x) => x.at > this.t);
    for (const d of due) d.cb();
  }
}

const tick = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

function rig(
  o: {
    blocks?: number;
    prefetchSeconds?: number;
    credit?: number | CreditPool;
    bytesPerSec?: number;
    core?: FakeCore;
  } = {},
) {
  const core = o.core ?? new FakeCore();
  const clock = new FakeClock();
  const wire = new FakeWire();
  const credit = o.credit instanceof CreditPool ? o.credit : new CreditPool(o.credit ?? 4);
  const gate = new PlaybackGate({
    core: core as unknown as Hypercore,
    blob: {
      blockOffset: 0,
      blockLength: o.blocks ?? 10,
      byteOffset: 0,
      byteLength: (o.blocks ?? 10) * BS,
    },
    blockSize: BS,
    bytesPerSec: o.bytesPerSec ?? BS, // one block per second of playback
    prefetchSeconds: o.prefetchSeconds ?? 2,
    credit,
    wire,
    logger: silentLogger,
    clock,
  });
  return { core, clock, credit, wire, gate };
}

describe('prefetch arithmetic (design §1)', () => {
  it('prefetchBlocks = ceil(seconds × rate / blockSize), at least 1', () => {
    expect(prefetchBlocksFor(30, (2500 * 1000) / 8, 65_536)).toBe(144);
    expect(prefetchBlocksFor(8, 32_000, 65_536)).toBe(4);
    expect(prefetchBlocksFor(0, 32_000, 65_536)).toBe(1);
    expect(prefetchBlocksFor(Number.NaN, 32_000, 65_536)).toBe(1);
  });
  it('rate: bitrate, else size / duration, else the default', () => {
    expect(bytesPerSecondOf({ bitrateKbps: 800, size: 1 })).toBe(100_000);
    expect(bytesPerSecondOf({ size: 1_000_000, durationSec: 10 })).toBe(100_000);
    expect(bytesPerSecondOf({ size: 1_000_000 })).toBe((DEFAULT_BITRATE_KBPS * 1000) / 8);
  });
});

describe('PlaybackGate', () => {
  it('hands the blob server an adapter WITHOUT `.core` (no ByteStream bulk prefetch) that never closes the core', async () => {
    const { core, gate } = rig();
    const a = gate.adapter();
    expect('core' in a).toBe(false);
    expect(a.opened).toBe(true);
    await a.ready();
    expect(await a.seek(2500)).toEqual([2, 500]);
    await a.close();
    expect(core.closed).toBe(0);
  });

  it('only the window travels: get(0) + lookahead up to anchor + prefetchBlocks', async () => {
    const { core, gate } = rig({ prefetchSeconds: 3 });
    expect(gate.prefetchBlocks).toBe(3);
    const a = gate.adapter();
    const p0 = a.get(0);
    await tick();
    expect(core.gets).toEqual([0]);
    expect(core.downloads).toEqual([
      { start: 1, end: 2 },
      { start: 2, end: 3 },
    ]);
    core.deliver(0);
    expect((await p0)?.[0]).toBe(0);
    expect(gate.requestedTotal).toBe(3);
  });

  it('a reader past the window waits for the paced allowance (playing time × rate × headroom)', async () => {
    const { core, clock, credit, gate } = rig({ prefetchSeconds: 2, credit: 10 });
    const a = gate.adapter();
    const p0 = a.get(0);
    await tick();
    core.deliver(0);
    core.deliver(1);
    await p0;
    await a.get(1);
    let got2 = false;
    const p2 = a.get(2).then(() => (got2 = true));
    await tick();
    expect(core.gets).not.toContain(2);
    // One more block is allowed after blockSize / (rate × headroom) seconds of playing.
    clock.advance(Math.ceil(1000 / PACE_HEADROOM) - 5);
    await tick();
    expect(core.gets).not.toContain(2);
    clock.advance(10);
    await tick();
    expect(core.gets).toContain(2);
    core.deliver(2);
    await p2;
    expect(got2).toBe(true);
    expect(credit.size).toBe(3); // nothing settled them: the payer does that
  });

  it('local blocks cost nothing: no credit, no request', async () => {
    const { core, credit, gate } = rig();
    core.deliver(0);
    core.deliver(1);
    const a = gate.adapter();
    await a.get(0);
    expect(credit.holds(gate.keyHex, 0)).toBe(false);
    expect(gate.requestedTotal).toBe(0);
  });

  it('never requests past the credit window; a settle lets the player continue', async () => {
    const { core, credit, gate } = rig({ prefetchSeconds: 10, credit: 1 });
    const a = gate.adapter();
    const p0 = a.get(0);
    await tick();
    expect(core.downloads).toEqual([]); // the only unit went to the player
    core.deliver(0);
    await p0;
    const p1 = a.get(1);
    await tick();
    expect(core.gets).toEqual([0]);
    credit.settle(gate.keyHex, 0); // block 0's PAY was acknowledged
    await tick();
    expect(core.gets).toEqual([0, 1]);
    core.deliver(1);
    await p1;
  });

  it('pause: get() waits even for local blocks and nothing new is requested; resume continues', async () => {
    const { core, gate } = rig({ prefetchSeconds: 1 });
    core.deliver(0);
    const a = gate.adapter();
    await a.get(0);
    gate.pause();
    gate.setPrefetchSeconds(600);
    core.deliver(1);
    let served = false;
    const p1 = a.get(1).then(() => (served = true));
    await tick();
    expect(served).toBe(false);
    expect(core.downloads).toEqual([]);
    expect(core.gets).toEqual([0]);
    gate.resume();
    await p1;
    expect(served).toBe(true);
    await tick();
    expect(core.downloads.length).toBeGreaterThan(0);
  });

  it('close: waiting reads fail session-closed, credit waits are cancelled, no new adapters', async () => {
    const { credit, gate } = rig({ credit: 1 });
    credit.tryAcquire('ff'.repeat(32), 0); // the pool is full
    const a = gate.adapter();
    const p0 = a.get(0);
    await tick();
    expect(credit.waiting).toBe(1);
    gate.close();
    await expect(p0).rejects.toBeInstanceOf(SessionClosedError);
    expect(credit.waiting).toBe(0);
    expect(() => gate.adapter()).toThrow(SessionClosedError);
    gate.close(); // idempotent
  });

  it('refuses blocks outside the session blob', async () => {
    const { gate } = rig({ blocks: 4 });
    await expect(gate.adapter().get(4)).rejects.toThrow(RangeError);
  });

  it('idle() resolves once everything requested has landed', async () => {
    const { core, gate } = rig({ prefetchSeconds: 3 });
    const a = gate.adapter();
    const p0 = a.get(0);
    await tick();
    let idle = false;
    const done = gate.idle().then(() => (idle = true));
    core.deliver(0);
    core.deliver(1);
    await tick();
    expect(idle).toBe(false);
    expect(gate.pendingRequests).toBe(1);
    core.deliver(2);
    await done;
    await p0;
    expect(gate.pendingRequests).toBe(0);
  });
});

describe('blocks that nobody delivers give their credit back', () => {
  /** What the pool holds of this core's first blocks. */
  const held = (g: { gate: PlaybackGate; credit: CreditPool }, n = 10): number[] =>
    Array.from({ length: n }, (_, i) => i).filter((i) => g.credit.holds(g.gate.keyHex, i));

  it('at close: at once when nobody was asked for them; on the wire, they still land first', async () => {
    const g = rig({ prefetchSeconds: 4, credit: 4 });
    const p0 = g.gate.adapter().get(0);
    await tick();
    expect(held(g)).toEqual([0, 1, 2, 3]);
    g.wire.out.add(0).add(1); // a seeder was asked for the first two
    g.gate.close();
    expect(held(g)).toEqual([0, 1]);
    expect(g.core.open).toEqual([0, 1]);
    // They land, are owed, and come back through the payer as always.
    g.core.deliver(0);
    expect((await p0)?.[0]).toBe(0);
    g.clock.advance(SWEEP_MS);
    expect(held(g)).toEqual([0, 1]);
    g.core.deliver(1);
    g.clock.advance(SWEEP_MS);
    expect(held(g)).toEqual([0, 1]);
    g.credit.settle(g.gate.keyHex, 0);
    g.credit.settle(g.gate.keyHex, 1);
    expect(g.credit.size).toBe(0);
    expect(g.wire.abandoned).toEqual([2, 3]);
    // Nothing is left of the session.
    expect(g.core.listenerCount('download')).toBe(0);
    expect(g.clock.armed).toBe(0);
  });

  it('after close, when their seeder goes away or stays silent', async () => {
    const g = rig({ prefetchSeconds: 3, credit: 4 });
    const p0 = g.gate.adapter().get(0);
    await tick();
    for (const i of [0, 1, 2]) g.wire.out.add(i);
    g.gate.close();
    g.clock.advance(SWEEP_MS);
    expect(held(g)).toEqual([0, 1, 2]);
    g.wire.out.delete(1); // its peer left
    g.clock.advance(SWEEP_MS);
    expect(held(g)).toEqual([0, 2]);
    g.wire.silent.add(0).add(2); // its peer sits on them
    g.clock.advance(SWEEP_MS);
    expect(held(g)).toEqual([]);
    expect(g.wire.abandoned).toEqual([1, 0, 2]);
    expect(g.core.open).toEqual([]);
    await expect(p0).rejects.toBeInstanceOf(SessionClosedError);
    expect(g.clock.armed).toBe(0);
  });

  it('when the viewer goes elsewhere in the video: the new place gets the credit', async () => {
    const g = rig({ blocks: 100, prefetchSeconds: 4, credit: 4 });
    const a = g.gate.adapter();
    const p0 = a.get(0);
    p0.catch(() => undefined);
    await tick();
    expect(g.credit.size).toBe(4);
    // The player opens the new request before it drops the old one.
    const p50 = g.gate.adapter().get(50);
    await tick();
    expect(g.credit.waiting).toBe(1);
    await a.close();
    await tick();
    await expect(p0).rejects.toBeInstanceOf(SessionClosedError);
    expect(g.credit.waiting).toBe(0);
    expect(g.core.open).toEqual([50, 51, 52, 53]);
    g.core.deliver(50);
    expect((await p50)?.[0]).toBe(50);
  });

  it('but not while another reader of the session will come to them', async () => {
    const g = rig({ prefetchSeconds: 4, credit: 8 });
    const a = g.gate.adapter();
    a.get(0).catch(() => undefined);
    const b = g.gate.adapter();
    const p2 = b.get(2);
    await tick();
    expect(held(g)).toEqual([0, 1, 2, 3, 4, 5]);
    await a.close();
    expect(held(g)).toEqual([2, 3, 4, 5]);
    // A paused reader is still there.
    g.gate.pause();
    await g.gate.adapter().close();
    expect(held(g)).toEqual([2, 3, 4, 5]);
    g.gate.resume();
    g.core.deliver(2);
    expect((await p2)?.[0]).toBe(2);
  });

  it('nor while another session waits for the same block', async () => {
    const one = rig({ prefetchSeconds: 2, credit: 2 });
    const two = rig({ prefetchSeconds: 2, credit: one.credit, core: one.core });
    const p1 = one.gate.adapter().get(0);
    await tick();
    const p2 = two.gate.adapter().get(0);
    await tick();
    expect(held(one)).toEqual([0, 1]);
    one.gate.close();
    await expect(p1).rejects.toBeInstanceOf(SessionClosedError);
    await tick();
    // Block 1 was asked for by the first session only: the second one asks for it now.
    expect(held(two)).toEqual([0, 1]);
    expect(two.gate.pendingRequests).toBe(2);
    expect(two.core.open).toEqual([0, 1]);
    two.gate.close();
    await expect(p2).rejects.toBeInstanceOf(SessionClosedError);
    expect(one.credit.size).toBe(0);
  });

  it('whoever waited for credit with it: two readers of one block hold it once', async () => {
    const g = rig({ prefetchSeconds: 1, credit: 1 });
    const other = 'ee'.repeat(32);
    g.credit.tryAcquire(other, 0);
    const reads = [g.gate.adapter().get(0), g.gate.adapter().get(0)];
    await tick();
    expect(g.credit.waiting).toBe(2);
    g.credit.settle(other, 0);
    await tick();
    expect(g.core.gets).toEqual([0, 0]);
    expect(g.gate.pendingRequests).toBe(1);
    g.gate.close();
    expect(g.credit.size).toBe(0);
    for (const r of await Promise.allSettled(reads)) expect(r.status).toBe('rejected');
  });

  it('a block that arrived during the wait for credit takes none', async () => {
    const g = rig({ prefetchSeconds: 1, credit: 1 });
    const other = 'ee'.repeat(32);
    g.credit.tryAcquire(other, 0);
    const p0 = g.gate.adapter().get(0);
    await tick();
    g.core.deliver(0); // another session had asked for it
    g.credit.settle(other, 0);
    expect((await p0)?.[0]).toBe(0);
    expect(g.credit.size).toBe(0);
    expect(g.gate.pendingRequests).toBe(0);
  });

  it('a read still on its way when the session closes asks for nothing any more', async () => {
    const g = rig({ prefetchSeconds: 1, credit: 1 });
    let found: () => void = () => undefined;
    g.core.onDisk = new Promise((r) => (found = r));
    const p0 = g.gate.adapter().get(0);
    await tick();
    expect(g.credit.size).toBe(1);
    g.gate.close();
    expect(g.credit.size).toBe(0);
    found();
    await expect(p0).rejects.toBeInstanceOf(SessionClosedError);
    expect(g.core.open).toEqual([]);
  });
});
