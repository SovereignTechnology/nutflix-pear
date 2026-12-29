/**
 * Slice 5d, without a network: `NfxWatchSession` over an in-memory fetcher (a segment that breaks
 * the plan fails the session, `close` deletes the spool and refuses waiting reads, the prefetch
 * window and a read's priority) and `NfxRangeServer` on node:http (404 for anything but a live
 * session's own link, 405, 416, 503 before any header, a cut connection rather than a short body).
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import http from 'node:http';
import { basename, join } from 'node:path';

import { nfx } from '@sovit/core';
import type { SeederFs } from '@sovit/seeder';
import { nodeFs, silentLogger } from '@sovit/seeder';
import { afterEach, describe, expect, it } from 'vitest';

import type { NfxRangeSource } from '../nfx/range-server.js';
import { NfxRangeServer, parseRange } from '../nfx/range-server.js';
import type { NfxFetcher, NfxWatchSessionOptions } from '../nfx/watch.js';
import { NfxWatchSession, wireRenditions } from '../nfx/watch.js';
import { httpGet, nodeHttpServer, sleep, tempDir } from './helpers/harness.js';
import { INIT, segment, segments, sha256, testNfxVideo } from './helpers/nfx-video.js';
import type { TestNfxVideo } from './helpers/nfx-video.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

interface MemoryFetcher extends NfxFetcher {
  readonly asked: string[];
  /** Fetches of these shas never answer until `close`. */
  readonly hold: Set<string>;
}

function memoryFetcher(files: ReadonlyMap<string, Uint8Array>): MemoryFetcher {
  const asked: string[] = [];
  const hold = new Set<string>();
  const held: ((err: Error) => void)[] = [];
  let closed = false;
  return {
    asked,
    hold,
    fetch: (sha, size, exact) => {
      asked.push(sha);
      if (hold.has(sha))
        return new Promise<Uint8Array>((_resolve, reject) => {
          held.push(reject);
        });
      const b = files.get(sha);
      if (closed || b === undefined || (exact ? b.length !== size : b.length > size))
        return Promise.reject(new Error('missing'));
      return Promise.resolve(b);
    },
    close: () => {
      closed = true;
      for (const reject of held.splice(0)) reject(new Error('closed'));
      return Promise.resolve();
    },
  };
}

/** The disk with its files counted, each from before its write until its deletion is done. */
function countedFs(fails: (nth: number) => boolean = () => false): {
  readonly fs: SeederFs;
  readonly deleted: string[];
  readonly most: () => number;
} {
  const sizes = new Map<string, number>();
  const deleted: string[] = [];
  let most = 0;
  return {
    deleted,
    most: () => most,
    fs: {
      ...nodeFs,
      writeFile: async (path, data) => {
        sizes.set(path, data.length);
        most = Math.max(
          most,
          [...sizes.values()].reduce((sum, n) => sum + n, 0),
        );
        await nodeFs.writeFile(path, data);
      },
      unlink: async (path) => {
        const nth = deleted.push(path);
        await sleep(5);
        if (fails(nth)) throw new Error('busy');
        await nodeFs.unlink(path);
        sizes.delete(path);
      },
    },
  };
}

/** The disk, on which deletion `slow` ends when `end` says whether it works; `failing` ones fail. */
function slowFs(
  slow = 1,
  failing: readonly number[] = [],
): {
  readonly fs: SeederFs;
  readonly deleted: string[];
  /** Those of them that worked. */
  readonly gone: string[];
  readonly end: (works: boolean) => void;
} {
  const deleted: string[] = [];
  const gone: string[] = [];
  let answer: (works: boolean) => void = () => undefined;
  return {
    deleted,
    gone,
    end: (works) => {
      answer(works);
    },
    fs: {
      ...nodeFs,
      unlink: async (path) => {
        const nth = deleted.push(path);
        const works =
          nth === slow
            ? await new Promise<boolean>((resolve) => {
                answer = resolve;
              })
            : !failing.includes(nth);
        if (!works) throw new Error('busy');
        await nodeFs.unlink(path);
        gone.push(path);
      },
    },
  };
}

/** The disk `fs`, on which reads and writes of the files in `busy` wait for `go`. */
function gatedFs(fs: SeederFs): {
  readonly fs: SeederFs;
  readonly busy: Set<string>;
  readonly go: () => void;
} {
  const busy = new Set<string>();
  let go = (): void => undefined;
  const gate = new Promise<void>((resolve) => {
    go = resolve;
  });
  return {
    busy,
    go,
    fs: {
      ...fs,
      readFile: async (path) => {
        if (busy.has(path)) await gate;
        return nodeFs.readFile(path);
      },
      readRange: async (path, offset, length) => {
        if (busy.has(path)) await gate;
        return nodeFs.readRange!(path, offset, length);
      },
      writeFile: async (path, data) => {
        if (busy.has(path)) await gate;
        await nodeFs.writeFile(path, data);
      },
    },
  };
}

async function spoolDir(): Promise<string> {
  const d = await tempDir('nf-nfx-play-');
  cleanups.push(() => d.rm());
  return join(d.dir, 'tmp', 'nfx-play', 'a'.repeat(32));
}

function session(
  v: TestNfxVideo,
  dir: string,
  fetcher: NfxFetcher,
  over: Partial<NfxWatchSessionOptions> = {},
): NfxWatchSession {
  const video = nfx.VideoAddr.parse(v.video);
  if (!video.ok) throw new Error('bad test video');
  const s = new NfxWatchSession({
    video: video.value,
    root: v.root,
    segs: v.segs,
    prefetchSeconds: 30,
    fetcher,
    fs: nodeFs,
    rmTree: (p) => rm(p, { recursive: true, force: true }),
    dir,
    logger: silentLogger,
    waitMs: 2000,
    ...over,
  });
  cleanups.push(() => s.close());
  return s;
}

/**
 * A session whose spool is full with segments 0 to 2 and 10 to 15. A read brings its segment and
 * the two after it, one by one.
 */
async function fullSpool(
  fs: SeederFs,
  concurrency = 1,
): Promise<{
  readonly s: NfxWatchSession;
  readonly asked: readonly string[];
  /** Segments `i` do not arrive from now on. */
  readonly hold: (...i: number[]) => void;
  /** The first bytes of segment `i`, if they are right. */
  readonly read: (i: number) => Promise<boolean>;
  readonly file: (i: number) => string;
}> {
  const bodies = segments(20);
  const v = testNfxVideo(bodies);
  const dir = await spoolDir();
  const fetcher = memoryFetcher(v.files);
  const s = session(v, dir, fetcher, {
    prefetchSeconds: 0,
    concurrency,
    maxSpoolBytes: [0, 1, 2, 10, 11, 12, 13, 14, 15].reduce(
      (sum, i) => sum + bodies[i]!.length,
      INIT.length,
    ),
    fs,
  });
  const { layout } = await s.open();
  const read = async (i: number): Promise<boolean> => {
    const at = v.segmentAt[i]!;
    const bytes = await s.read(nfx.locate(layout, at, 4)[0]!);
    return Buffer.from(bytes).equals(v.expected.subarray(at, at + 4));
  };
  for (const [i, ready] of [
    [0, 3],
    [10, 6],
    [13, 9],
  ] as const) {
    await read(i);
    await until(() => s.readySegments === ready, `${String(ready)} segments`);
  }
  const hold = (...is: number[]): void => {
    for (const i of is) fetcher.hold.add(v.segmentShas[i]!);
  };
  return { s, asked: fetcher.asked, hold, read, file: (i) => join(dir, v.segmentShas[i]!) };
}

async function rangeServer(): Promise<NfxRangeServer> {
  const server = new NfxRangeServer({
    createHttpServer: nodeHttpServer,
    randomHex: (n) => randomBytes(n).toString('hex'),
    logger: silentLogger,
  });
  cleanups.push(() => server.close());
  await server.listen();
  return server;
}

/** Bounded wait for `cond`. */
async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200 && !cond(); i++) await sleep(10);
  if (!cond()) throw new Error(`timed out waiting for ${what}`);
}

/**
 * One request; how it ended — `complete` false when the connection was cut mid-body, status 0 when
 * it was cut before any header arrived.
 */
function request(
  url: string,
  o: { readonly method?: string; readonly headers?: Record<string, string> } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer; complete: boolean }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      url,
      { method: o.method ?? 'GET', headers: o.headers ?? {}, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('error', () => undefined);
        res.on('close', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
            complete: res.complete,
          });
        });
      },
    );
    req.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ECONNRESET')
        resolve({ status: 0, headers: {}, body: Buffer.alloc(0), complete: false });
      else reject(err);
    });
    req.end();
  });
}

const ID = 'b'.repeat(32);

describe('NfxWatchSession', () => {
  it('opens on segment 0 and fetches the rest; reads are layout C byte for byte', async () => {
    const v = testNfxVideo();
    const fetcher = memoryFetcher(v.files);
    const s = session(v, await spoolDir(), fetcher);
    const opened = await s.open();
    expect(opened.rendition).toBe('720p');
    expect(opened.layout.size).toBe(v.expected.length);
    await until(() => s.readySegments === 3, 'every segment');
    for (const p of nfx.locate(opened.layout, 0, opened.layout.size, 7)) {
      const at = (opened.layout.parts.find((x) => x.part === p.part)?.offset ?? -1) + p.offset;
      expect(
        Buffer.from(await s.read(p)).equals(Buffer.from(v.expected.subarray(at, at + p.length))),
      ).toBe(true);
    }
    // The hash list, the 720p playlist, the init and each segment, once each.
    expect(fetcher.asked).toHaveLength(3 + v.segmentShas.length);
    expect(new Set(fetcher.asked).size).toBe(fetcher.asked.length);
    // Pear #123: each of them counted as verified; a fetcher without stats names no source.
    expect(s.stats()).toEqual({ sources: [], verified: fetcher.asked.length, refused: 0 });
    expect(await s.addresses()).toEqual([]);
  });

  it('pear #123: stats and addresses are its fetcher’s; none once closed', async () => {
    const v = testNfxVideo();
    const source = {
      kind: 'iroh' as const,
      id: 'a'.repeat(64),
      via: 'beacon',
      bytesDown: 9,
      bytesUp: 0,
      files: 1,
      connected: true,
    };
    const address = {
      kind: 'iroh' as const,
      id: 'a'.repeat(64),
      address: '192.0.2.1:1',
      path: 'direct' as const,
    };
    const fetcher: NfxFetcher = {
      ...memoryFetcher(v.files),
      stats: () => ({ sources: [source], refused: 2 }),
      addresses: () => Promise.resolve([address]),
    };
    const s = session(v, await spoolDir(), fetcher);
    await s.open();
    expect(s.stats()).toMatchObject({ sources: [source], refused: 2 });
    expect(await s.addresses()).toEqual([address]);
    await s.close();
    expect(await s.addresses()).toEqual([]);
  });

  it('pear #97: plays only a held rendition, the most-held first, and lists only those', async () => {
    const v = testNfxVideo();
    const held = (named: [string, number][], all = 0): nfx.RenditionAvailability => ({
      seeders: all + Math.max(0, ...named.map(([, n]) => n)),
      all,
      named: new Map(named),
    });
    // Nobody holds 720p: 360p plays, and the menu lists only what can play.
    const only360 = await session(v, await spoolDir(), memoryFetcher(v.files), {
      held: held([['360p', 1]]),
    }).open();
    expect(only360.rendition).toBe('360p');
    expect(only360.renditions.map((r) => r.id)).toEqual(['360p']);
    // More seeders hold 360p than 720p: the most-held wins over the higher bandwidth.
    const most = await session(v, await spoolDir(), memoryFetcher(v.files), {
      held: held([
        ['720p', 1],
        ['360p', 2],
      ]),
    }).open();
    expect(most.rendition).toBe('360p');
    expect(most.renditions.map((r) => r.id)).toEqual(['720p', '360p']);
    // Held alike (here by whole-video seeders): the higher bandwidth, as before.
    const alike = await session(v, await spoolDir(), memoryFetcher(v.files), {
      held: held([], 2),
    }).open();
    expect(alike.rendition).toBe('720p');
    // Asked for by id: a rendition nobody holds is refused, one that is not listed too.
    await expect(
      session(v, await spoolDir(), memoryFetcher(v.files), {
        rendition: '720p',
        held: held([['360p', 1]]),
      }).open(),
    ).rejects.toThrow('not-found: nobody online holds that rendition');
    await expect(
      session(v, await spoolDir(), memoryFetcher(v.files), {
        rendition: '1080p',
        held: held([['360p', 1]]),
      }).open(),
    ).rejects.toThrow('not-found: no such rendition');
    await expect(
      session(v, await spoolDir(), memoryFetcher(v.files), {
        held: held([['1080p', 1]]),
      }).open(),
    ).rejects.toThrow('not-found: nobody online holds a rendition of this video');
  });

  it('a segment whose tfdt is not where the plan put it fails the session', async () => {
    // Segment 1 starts one tick late: the sidx promised 25 600.
    const v = testNfxVideo([segment(0, 30), segment(25_601, 37), segment(51_200, 44)]);
    const dir = await spoolDir();
    const s = session(v, dir, memoryFetcher(v.files));
    const opened = await s.open();
    await until(() => s.failed, 'the failure');
    const [seg0, seg1] = v.segmentAt as [number, number];
    // Segment 1 is refused; what was spooled before it is still served.
    const [inSeg1] = nfx.locate(opened.layout, seg1, 4);
    await expect(s.read(inSeg1!)).rejects.toThrow();
    const [inSeg0] = nfx.locate(opened.layout, seg0, 4);
    expect(
      Buffer.from(await s.read(inSeg0!)).equals(Buffer.from(v.expected.subarray(seg0, seg0 + 4))),
    ).toBe(true);

    const server = await rangeServer();
    const link = server.register(ID, s);
    const before = await httpGet(link, { range: `bytes=0-${seg1 - 1}` });
    expect(before.status).toBe(206);
    expect(before.body.equals(Buffer.from(v.expected.subarray(0, seg1)))).toBe(true);
    // Its first bytes cannot be had: 503 before any header of a 206.
    expect((await httpGet(link, { range: `bytes=${seg1}-` })).status).toBe(503);
    // A range that reaches it from spooled bytes is cut, never answered short.
    const cut = await request(link);
    expect(cut.status).toBe(200);
    expect(cut.complete).toBe(false);
    expect(cut.body.length).toBeLessThan(v.expected.length);
  });

  it('refuses an open whose first segment the init cannot play (not fMP4)', async () => {
    const v = testNfxVideo([new Uint8Array(64).fill(1), ...segments(2).slice(1)]);
    const s = session(v, await spoolDir(), memoryFetcher(v.files));
    await expect(s.open()).rejects.toMatchObject({ code: 'unsupported-input' });
  });

  it('NFX-18: a segment counts as read once all its bytes were, in whatever pieces', async () => {
    const v = testNfxVideo(segments(5));
    const s = session(v, await spoolDir(), memoryFetcher(v.files));
    const opened = await s.open();
    await until(() => s.readySegments === 5, 'the segments');
    const read = async (at: number, length: number): Promise<void> => {
      for (const p of nfx.locate(opened.layout, at, length)) await s.read(p);
    };
    const at = (i: number): number => v.segmentAt[i]!;
    const size = (i: number): number => (v.segmentAt[i + 1] ?? v.expected.length) - at(i);
    // A byte of each, the first or the last: none was read.
    for (let i = 0; i < 5; i += 1) {
      await read(at(i), 1);
      await read(at(i) + size(i) - 1, 1);
    }
    expect(s.mediaReadMs).toBe(0);
    // The rest of segment 0, in pieces that overlap and come out of order.
    const half = Math.floor(size(0) / 2);
    await read(at(0) + half - 2, size(0) - half + 2);
    expect(s.mediaReadMs).toBe(0);
    await read(at(0), half - 2);
    expect(s.mediaReadMs).toBe(2000);
    // Read again, it counts no more.
    await read(at(0), size(0));
    expect(s.mediaReadMs).toBe(2000);
    // The same bytes over and over are the same bytes.
    for (let k = 0; k < 5; k += 1) await read(at(1), size(1) - 3);
    expect(s.mediaReadMs).toBe(2000);
    await read(at(1) + size(1) - 3, 3);
    expect(s.mediaReadMs).toBe(4000);
    // Across segments, as a player reads.
    await read(at(2), size(2) + size(3));
    expect(s.mediaReadMs).toBe(8000);
  });

  it('NFX-18: a segment read in very many stretches apart is not remembered without end', async () => {
    const v = testNfxVideo([segment(0, 4000)]);
    const s = session(v, await spoolDir(), memoryFetcher(v.files));
    const opened = await s.open();
    const [start] = v.segmentAt as [number];
    const size = v.expected.length - start;
    for (let k = 0; k < 400; k += 1)
      for (const p of nfx.locate(opened.layout, start + 2 * k, 1)) await s.read(p);
    const kept = (s as unknown as { readonly readRanges: Map<number, readonly unknown[]> })
      .readRanges;
    expect(kept.get(0)).toHaveLength(64);
    // Read whole after that, it counts.
    for (const p of nfx.locate(opened.layout, start, size)) await s.read(p);
    expect(s.mediaReadMs).toBe(2000);
    expect(kept.size).toBe(0);
  });

  it('close refuses a waiting read, abandons the fetches and deletes the spool', async () => {
    const v = testNfxVideo();
    const dir = await spoolDir();
    const fetcher = memoryFetcher(v.files);
    fetcher.hold.add(v.segmentShas[2]!);
    const s = session(v, dir, fetcher);
    const opened = await s.open();
    expect(existsSync(join(dir, sha256(INIT)))).toBe(true);
    expect(existsSync(join(dir, v.segmentShas[0]!))).toBe(true);
    const [inSeg2] = nfx.locate(opened.layout, v.segmentAt[2]!, 4);
    const waiting = s.read(inSeg2!).then(
      () => 'served',
      () => 'refused',
    );
    await sleep(20);
    await s.close();
    expect(await waiting).toBe('refused');
    expect(s.closed).toBe(true);
    expect(existsSync(dir)).toBe(false);
    await expect(s.read(nfx.locate(opened.layout, 0, 4)[0]!)).rejects.toThrow();
  });

  it('a close while opening ends the open as session-closed and leaves no spool', async () => {
    const v = testNfxVideo();
    const dir = await spoolDir();
    const fetcher = memoryFetcher(v.files);
    fetcher.hold.add(v.segmentShas[0]!);
    const s = session(v, dir, fetcher);
    const opening = s.open().then(
      () => null,
      (e: unknown) => e,
    );
    await until(() => fetcher.asked.includes(v.segmentShas[0]!), 'the first segment asked');
    await s.close();
    expect(await opening).toMatchObject({ code: 'session-closed' });
    expect(existsSync(dir)).toBe(false);
  });

  it('fetches within the prefetch window from the read position; a read far ahead goes first', async () => {
    const v = testNfxVideo(segments(6));
    const fetcher = memoryFetcher(v.files);
    const s = session(v, await spoolDir(), fetcher, { prefetchSeconds: 0 });
    const opened = await s.open();
    // Segment 0 with `open`; the next MIN_AHEAD_SEGMENTS (2) at once, no further.
    await until(() => s.readySegments === 3, 'the window');
    await sleep(20);
    const [s3, s4, s5] = [v.segmentShas[3]!, v.segmentShas[4]!, v.segmentShas[5]!];
    expect(fetcher.asked).not.toContain(s3);
    // A seek to segment 5: fetched for the read, and nothing between.
    const [inSeg5] = nfx.locate(opened.layout, v.segmentAt[5]!, 6);
    const bytes = await s.read(inSeg5!);
    const at5 = v.segmentAt[5] ?? -1;
    expect(Buffer.from(bytes).equals(Buffer.from(v.expected.subarray(at5, at5 + 6)))).toBe(true);
    expect(fetcher.asked).toContain(s5);
    expect(fetcher.asked).not.toContain(s3);
    expect(fetcher.asked).not.toContain(s4);
  });

  it('fetches no more bytes ahead than maxAheadBytes, however short the list says it all is', async () => {
    const bodies = segments(12);
    const v = testNfxVideo(bodies);
    const size = (n: number): number => bodies.slice(0, n).reduce((sum, b) => sum + b.length, 0);
    const fetcher = memoryFetcher(v.files);
    // Two minutes ahead is all of its 24 s; the first five segments are as much as it may have.
    const s = session(v, await spoolDir(), fetcher, {
      prefetchSeconds: 120,
      maxAheadBytes: size(5),
    });
    const opened = await s.open();
    await until(() => s.readySegments === 5, 'the window');
    await sleep(20);
    expect(s.readySegments).toBe(5);
    // The window moves on with the player.
    await s.read(nfx.locate(opened.layout, v.segmentAt[2]!, 4)[0]!);
    await until(() => s.readySegments > 5, 'the next ones');
    // However little that is, the two segments after the one being read are fetched.
    const least = session(v, await spoolDir(), memoryFetcher(v.files), {
      prefetchSeconds: 120,
      maxAheadBytes: 1,
    });
    await least.open();
    await until(() => least.readySegments === 3, 'the least window');
    await sleep(20);
    expect(least.readySegments).toBe(3);
  });

  it('keeps at most maxSpoolBytes on the disk; what it deleted is fetched again when read', async () => {
    const bodies = segments(20);
    const v = testNfxVideo(bodies);
    const dir = await spoolDir();
    const fetcher = memoryFetcher(v.files);
    // What cannot go: the window, what four fetches bring once it has moved on, and one file whose
    // deletion fails.
    const maxSpoolBytes = INIT.length + bodies.slice(-9).reduce((sum, b) => sum + b.length, 0);
    const disk = countedFs((nth) => nth === 1);
    const s = session(v, dir, fetcher, { prefetchSeconds: 0, maxSpoolBytes, fs: disk.fs });
    const opened = await s.open();
    const play = async (i: number): Promise<void> => {
      const at = v.segmentAt[i]!;
      const end = v.segmentAt[i + 1] ?? v.expected.length;
      for (const p of nfx.locate(opened.layout, at, end - at, 64)) {
        const from = (opened.layout.parts.find((x) => x.part === p.part)?.offset ?? -1) + p.offset;
        const want = Buffer.from(v.expected.subarray(from, from + p.length));
        expect(Buffer.from(await s.read(p)).equals(want), `segment ${String(i)}`).toBe(true);
      }
    };
    // Through to the end, back to the start, and to the middle.
    for (const i of [...bodies.keys(), 0, 1, 2, 10, 11, 0]) await play(i);
    expect(disk.deleted.length).toBeGreaterThan(1);
    expect(disk.most()).toBeLessThanOrEqual(maxSpoolBytes);
    expect(s.failed).toBe(false);
    const asked = fetcher.asked.filter((x) => x === v.segmentShas[0]);
    expect(asked.length).toBeGreaterThan(1);
    // A keep is handed what is still there, whole.
    const handed: [string, boolean][] = [];
    s.keepOnClose(async (spool) => {
      for (const sha of spool.shas) {
        const bytes = await spool.read(sha);
        handed.push([sha, bytes !== null && sha256(bytes) === sha]);
      }
    });
    await s.close();
    expect(handed.length).toBeGreaterThan(3);
    expect(handed.every(([, whole]) => whole)).toBe(true);
    expect(existsSync(dir)).toBe(false);
  });

  it('deletes no more than it has to, the segment farthest from the player first', async () => {
    const bodies = segments(20);
    const v = testNfxVideo(bodies);
    const dir = await spoolDir();
    const all = bodies.reduce((sum, b) => sum + b.length, INIT.length);
    const disk = countedFs();
    const s = session(v, dir, memoryFetcher(v.files), {
      prefetchSeconds: 0,
      maxSpoolBytes: all - 1,
      fs: disk.fs,
    });
    const { layout } = await s.open();
    for (const at of v.segmentAt) await s.read(nfx.locate(layout, at, 4)[0]!);
    expect(s.readySegments).toBe(19);
    expect(disk.deleted).toEqual([join(dir, v.segmentShas[0]!)]);
  });

  it('counts how far a segment is from the player; of two as far, the one behind goes', async () => {
    const bodies = Array.from({ length: 20 }, (_, i) => segment(i * 25_600, 200 - 7 * i));
    const v = testNfxVideo(bodies);
    const dir = await spoolDir();
    const disk = countedFs();
    const s = session(v, dir, memoryFetcher(v.files), {
      prefetchSeconds: 0, // A read brings its segment and the two after it.
      // All but the last one, and one byte less.
      maxSpoolBytes: bodies.slice(0, 19).reduce((sum, b) => sum + b.length, INIT.length) - 1,
      fs: disk.fs,
    });
    const { layout } = await s.open();
    const read = (i: number): Promise<Uint8Array> =>
      s.read(nfx.locate(layout, v.segmentAt[i]!, 4)[0]!);
    for (const [i, ready] of [
      [0, 3],
      [3, 6],
      [6, 9],
      [17, 12],
      [14, 15],
      [11, 18],
      [10, 19],
    ] as const) {
      await read(i);
      await until(() => s.readySegments === ready, `${String(ready)} segments`);
    }
    expect(disk.deleted).toEqual([]);
    // The one that is missing needs the room of two: 19 is ten away from it, 0 and 18 are nine.
    await read(9);
    expect(disk.deleted).toEqual([19, 0].map((i) => join(dir, v.segmentShas[i]!)));
  });

  it('leaves what the player reads, the one before it and what comes next, whatever the limit', async () => {
    const v = testNfxVideo(segments(20));
    const dir = await spoolDir();
    const disk = countedFs();
    const s = session(v, dir, memoryFetcher(v.files), {
      prefetchSeconds: 0, // Two after the one that is read.
      maxSpoolBytes: 1,
      fs: disk.fs,
    });
    const { layout } = await s.open();
    await until(() => s.readySegments === 3, 'the first three');
    for (const i of [10, 11, 12]) await s.read(nfx.locate(layout, v.segmentAt[i]!, 4)[0]!);
    await until(() => disk.deleted.length === 4 && s.readySegments === 4, 'the last four');
    expect(disk.deleted).toEqual([0, 1, 2, 10].map((i) => join(dir, v.segmentShas[i]!)));
  });

  it('fetches and deletes very many files with no look through all for each', async () => {
    const n = 40_000;
    // The last one is as large as more than half of the others together.
    const v = testNfxVideo(
      Array.from({ length: n }, (_, i) => segment(i * 25_600, i < n - 1 ? 8 : 3_200_000)),
    );
    const files = new Map<string, Uint8Array>();
    const deletedAt: number[] = [];
    // One of the last does not arrive before it is let go.
    const late = v.segmentShas[n - 3]!;
    let letGo = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    const memory = memoryFetcher(v.files);
    const fetcher: NfxFetcher = {
      ...memory,
      fetch: async (sha, size, exact) => {
        if (sha === late) await gate;
        return memory.fetch(sha, size, exact);
      },
    };
    let tried: string[] | null = null;
    const s = session(v, await spoolDir(), fetcher, {
      prefetchSeconds: 2 * (n - 1), // From the start, all but the last.
      maxSpoolBytes: 6_000_000,
      fs: {
        ...nodeFs,
        writeFile: (path, data) => {
          files.set(path, data as Uint8Array);
          return Promise.resolve();
        },
        readRange: (path, offset, length) =>
          Promise.resolve(files.get(path)!.subarray(offset, offset + length)),
        unlink: (path) => {
          if (tried !== null) {
            tried.push(path);
            return Promise.reject(new Error('busy'));
          }
          deletedAt.push(performance.now());
          files.delete(path);
          return Promise.resolve();
        },
      },
    });
    const { layout } = await s.open();
    const opened = performance.now();
    await until(() => s.readySegments === n - 2, 'all but the late one and the last');
    // Many times what it takes, and a fraction of what a look through the list for each takes.
    expect(performance.now() - opened).toBeLessThan(3_000);
    expect(deletedAt).toEqual([]);
    await s.read(nfx.locate(layout, v.segmentAt[n - 1]!, 4)[0]!);
    expect(deletedAt.length).toBeGreaterThan(n / 2);
    expect(deletedAt.at(-1)! - deletedAt[0]!).toBeLessThan(1_000);
    // From now on none can be deleted, and the late one needs the room of one: each is tried, once.
    const left = s.readySegments;
    tried = [];
    const at = performance.now();
    letGo();
    await until(() => s.failed, 'the last try');
    expect(performance.now() - at).toBeLessThan(2_000);
    expect(tried.length).toBe(left - 2); // Not what the player reads, nor the one before it.
    expect(new Set(tried).size).toBe(tried.length);
  }, 30_000);

  it('a read that meets the deletion of its file waits for what comes of it', async () => {
    for (const works of [true, false]) {
      const disk = slowFs();
      const { s, asked, read, file } = await fullSpool(disk.fs, 4);
      const third = read(3);
      await until(() => disk.deleted.length > 0, 'a deletion');
      expect(disk.deleted[0]).toBe(file(15));
      const last = read(15);
      await sleep(5);
      disk.end(works);
      expect(await Promise.all([third, last])).toEqual([true, true]);
      // One that is still there needs no source any more.
      const fetches = asked.filter((sha) => sha === basename(file(15))).length;
      expect(fetches).toBe(works ? 2 : 1);
      expect(s.failed).toBe(false);
    }
  });

  it('a read that waits for a deletion when the session closes fetches nothing', async () => {
    const disk = slowFs();
    const { s, asked, read, file } = await fullSpool(disk.fs, 4);
    const third = expect(read(3)).rejects.toThrow('nfx: the session closed');
    await until(() => disk.deleted.length > 0, 'a deletion');
    const last = expect(read(15)).rejects.toThrow('nfx: the session closed');
    await sleep(5);
    const closing = s.close();
    disk.end(true);
    await Promise.all([third, last, closing]);
    expect(asked.filter((sha) => sha === basename(file(15))).length).toBe(1);
  });

  it('a file that could not be deleted is tried again with the next write', async () => {
    const disk = countedFs((nth) => nth === 1);
    const { read, file } = await fullSpool(disk.fs);
    await read(3);
    await until(() => existsSync(file(5)), 'the third write');
    expect(disk.deleted).toEqual([15, 14, 15, 13].map(file));
  });

  it('writes nothing past the limit when no file can be deleted; what is there is served', async () => {
    const disk = countedFs(() => true);
    const { s, asked, read, file } = await fullSpool(disk.fs);
    const full = disk.most();
    await expect(read(3)).rejects.toThrow('nfx: the session failed');
    expect(disk.deleted).toEqual([15, 14, 13, 12, 11, 10, 0, 1].map(file)); // Each once.
    expect(disk.most()).toBe(full);
    for (const i of [15, 1, 12]) expect(await read(i), `segment ${String(i)}`).toBe(true);
    await expect(read(4)).rejects.toThrow('nfx: the segment is not available');
    expect(s.failed).toBe(true);
    expect(new Set(asked).size).toBe(asked.length); // None was fetched again.
  });

  it('when others cannot be deleted, a file goes once it is read or written', async () => {
    const disk = slowFs(4, [3, 5]);
    const { fs, busy, go } = gatedFs(disk.fs);
    const { s, hold, read, file } = await fullSpool(fs, 2);
    hold(4, 5);
    busy.add(file(14)).add(file(16));
    const slow = read(14); // It brings 16, which needs the room of 0 and 1.
    await until(() => disk.deleted.length === 2, 'the room for 16');
    const third = read(3);
    await until(() => disk.deleted.length === 4, 'the first after 14 and 16');
    go();
    expect(await slow).toBe(true);
    await until(() => s.readySegments === 7, '16');
    disk.end(false);
    expect(await third).toBe(true);
    expect(disk.deleted).toEqual([0, 1, 15, 13, 16, 14].map(file));
  });

  it('leaves a file that the player came back to while another was being deleted', async () => {
    const disk = slowFs();
    const { hold, read, file } = await fullSpool(disk.fs);
    hold(16);
    const third = read(3);
    await until(() => disk.deleted.length === 1, 'a deletion');
    expect(await read(14)).toBe(true);
    disk.end(false);
    expect(await third).toBe(true);
    // Now 0 is the farthest from the player, not 14.
    expect(disk.deleted).toEqual([15, 0, 1].map(file));
  });

  it('a file that the player needed goes once it is elsewhere and the others stay', async () => {
    const disk = slowFs(7, [1, 2, 3, 4, 5, 6]);
    const { fs, busy, go } = gatedFs(disk.fs);
    const { hold, read, file } = await fullSpool(fs);
    hold(16);
    busy.add(file(0));
    const first = read(0);
    const third = read(3);
    // 1 is not enough, and it is the last that may go: 2 is the one before the player.
    await until(() => disk.deleted.length === 7, 'the deletion of 1');
    expect(await read(14)).toBe(true);
    disk.end(true);
    expect(await third).toBe(true);
    expect(disk.deleted).toEqual([15, 14, 13, 12, 11, 10, 1, 2].map(file));
    go();
    expect(await first).toBe(true);
  });

  it('a file that was being read when the player moved goes in its new turn', async () => {
    const disk = slowFs(3, [1, 2]);
    const { fs, busy, go } = gatedFs(disk.fs);
    const { read, file } = await fullSpool(fs);
    busy.add(file(13));
    const slow = read(13);
    const third = read(3); // Of those that may go, 13 is the farthest but for 14 and 15.
    await until(() => disk.deleted.length === 3, 'the deletion of 12');
    expect(await read(10)).toBe(true);
    go();
    expect(await slow).toBe(true);
    disk.end(false);
    expect(await third).toBe(true);
    // From there, 0 and 1 are farther than 13.
    expect(disk.deleted).toEqual([15, 14, 12, 0, 1].map(file));
  });

  it('tries each file once for a write, though the player moves meanwhile', async () => {
    const disk = slowFs(3, [1, 2]);
    const { read, file } = await fullSpool(disk.fs);
    const third = read(3);
    await until(() => disk.deleted.length === 3, 'the third deletion');
    expect(await read(1)).toBe(true);
    disk.end(false);
    expect(await third).toBe(true);
    expect(disk.deleted).toEqual([15, 14, 13, 12].map(file));
  });

  it('a write that finds no room does not take any from the next one', async () => {
    const disk = slowFs(8, [1, 2, 3, 4, 5, 6, 7]);
    const { hold, read, file } = await fullSpool(disk.fs, 4);
    hold(4, 5);
    const third = expect(read(3)).rejects.toThrow('nfx: the session failed');
    await until(() => disk.deleted.length === 8, 'the last that 3 can try');
    // From now on deletions work: 16 needs the room of 0 and 2, and has it.
    expect(await read(14)).toBe(true);
    await until(() => disk.gone.length === 2, 'the room for 16');
    disk.end(false);
    await third;
    await until(() => existsSync(file(16)), '16');
    expect(disk.deleted).toEqual([15, 14, 13, 12, 11, 10, 0, 1, 0, 2].map(file));
    expect(await read(10)).toBe(true);
  });

  it('a file that is gone already makes its room, and is fetched again', async () => {
    const deleted: string[] = [];
    const { read, file } = await fullSpool({
      ...nodeFs,
      unlink: async (path) => {
        deleted.push(path);
        await nodeFs.unlink(path);
        await nodeFs.unlink(path); // Fails: there is no such file.
      },
    });
    await read(3);
    await until(() => existsSync(file(5)), 'the third write');
    expect(deleted).toEqual([15, 14, 13].map(file));
    expect(await read(15)).toBe(true);
  });

  it('does not delete a file that is being read; it goes later', async () => {
    const v = testNfxVideo(segments(20));
    const dir = await spoolDir();
    const first = join(dir, v.segmentShas[0]!);
    let go = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      go = resolve;
    });
    const s = session(v, dir, memoryFetcher(v.files), {
      prefetchSeconds: 0,
      maxSpoolBytes: 1, // Over it with every file.
      fs: {
        ...nodeFs,
        readRange: async (path, offset, length) => {
          if (path === first) await gate;
          return nodeFs.readRange!(path, offset, length);
        },
      },
    });
    const { layout } = await s.open();
    const read = async (i: number): Promise<Buffer> =>
      Buffer.from(await s.read(nfx.locate(layout, v.segmentAt[i]!, 4)[0]!));
    const slow = read(0);
    for (const i of [10, 19]) await read(i);
    go();
    const at = v.segmentAt[0]!;
    expect((await slow).equals(v.expected.subarray(at, at + 4))).toBe(true);
    expect(existsSync(first)).toBe(true);
    await read(10);
    await until(() => !existsSync(first), 'its deletion');
  });

  it('does not delete a file until a keep and the player have read it; it goes later', async () => {
    const disk = countedFs();
    const { fs, busy, go } = gatedFs(disk.fs);
    const { s, read, file } = await fullSpool(fs);
    const kept = async (i: number): Promise<boolean> => {
      const sha = basename(file(i));
      const bytes = await s.spooledFile(sha);
      return bytes !== null && sha256(bytes) === sha;
    };
    busy.add(file(13)).add(file(15));
    const slow = [read(13), kept(15)];
    busy.delete(file(13));
    expect(await kept(13)).toBe(true); // The player still reads it.
    expect(await read(3)).toBe(true);
    await until(() => existsSync(file(5)), 'the third write');
    expect(disk.deleted).toEqual([14, 12, 11].map(file));
    go();
    expect(await Promise.all(slow)).toEqual([true, true]);
    for (const i of [4, 5]) expect(await read(i)).toBe(true);
    await until(() => existsSync(file(7)), 'the fifth write');
    expect(disk.deleted).toEqual([14, 12, 11, 15, 13].map(file));
  });

  it('wireRenditions: highest bandwidth first; what the wire cannot carry is left out', () => {
    const r = (id: string, bandwidth: bigint, resolution?: string): nfx.Rendition => ({
      id,
      playlist: `${id}.m3u8`,
      bandwidth,
      codecs: undefined,
      resolution,
    });
    expect(
      wireRenditions([
        r('low', 1n, '640x360'),
        r('high', 9n, '1x1234567'),
        r('a\u0001b', 5n),
        r('huge', 2n ** 60n),
        r('mid', 4n),
      ]),
    ).toEqual([
      { id: 'high', bandwidth: 9 },
      { id: 'mid', bandwidth: 4 },
      { id: 'low', bandwidth: 1, resolution: '640x360' },
    ]);
  });
});

describe('NfxRangeServer', () => {
  const bytes = Uint8Array.from({ length: 300 }, (_, i) => i % 251);
  const source = (fail: (p: nfx.ProgressivePiece) => boolean = () => false): NfxRangeSource => {
    const layout = nfx.progressiveLayout([
      { kind: 'bytes', bytes: bytes.subarray(0, 100) },
      { kind: 'bytes', bytes: bytes.subarray(100) },
    ]);
    return {
      layout,
      read: async (p) => {
        // As a real failure (a wait that ran out) is: later, not in the same tick as the write
        // before it — Node sends a response's first bytes only once its socket is uncorked.
        if (fail(p)) {
          await sleep(20);
          throw new Error('not here');
        }
        if (p.part.kind !== 'bytes') throw new Error('no files here');
        return p.part.bytes.subarray(p.offset, p.offset + p.length);
      },
    };
  };

  it('serves only a live session’s own link; GET and HEAD only; one satisfiable range', async () => {
    const server = await rangeServer();
    const link = server.register(ID, source());
    const port = String(server.port);

    const whole = await httpGet(link);
    expect(whole.status).toBe(200);
    expect(whole.body.equals(Buffer.from(bytes))).toBe(true);
    const part = await httpGet(link, { range: 'bytes=90-109' });
    expect(part.status).toBe(206);
    expect(part.headers['content-range']).toBe('bytes 90-109/300');
    expect(part.body.equals(Buffer.from(bytes.subarray(90, 110)))).toBe(true);

    for (const url of [
      link.replace(ID, 'c'.repeat(32)),
      link.replace(/\/[0-9a-f]{32}\//, `/${'0'.repeat(32)}/`),
      `http://127.0.0.1:${port}/`,
      `http://127.0.0.1:${port}/${ID}`,
      `${link}?x=1`,
    ])
      expect((await httpGet(url)).status, url).toBe(404);
    expect((await request(link, { method: 'POST' })).status).toBe(405);
    const head = await request(link, { method: 'HEAD', headers: { range: 'bytes=10-' } });
    expect(head.status).toBe(206);
    expect(head.headers['content-length']).toBe('290');
    expect(head.body.length).toBe(0);
    for (const range of ['bytes=300-', 'bytes=5-2', 'bytes=0-1,3-4', 'items=0-1', 'bytes=-0'])
      expect((await httpGet(link, { range })).status, range).toBe(416);

    server.unregister(ID);
    expect((await httpGet(link)).status).toBe(404);
  });

  it('a start that failed is tried again; two at once share one', async () => {
    let made = 0;
    const server = new NfxRangeServer({
      createHttpServer: (onRequest) => {
        made += 1;
        return made === 1 ? Promise.reject(new Error('EMFILE')) : nodeHttpServer(onRequest);
      },
      randomHex: (n) => randomBytes(n).toString('hex'),
      logger: silentLogger,
    });
    cleanups.push(() => server.close());
    const failed = await Promise.allSettled([server.listen(), server.listen()]);
    expect(failed.map((x) => x.status)).toEqual(['rejected', 'rejected']);
    expect(made).toBe(1);
    const [port, same] = await Promise.all([server.listen(), server.listen()]);
    expect(port).toBeGreaterThan(0);
    expect(same).toBe(port);
    expect(made).toBe(2);
    expect((await httpGet(server.register(ID, source()))).status).toBe(200);
  });

  it('503 when the first bytes cannot be had; a cut connection when later ones cannot', async () => {
    const server = await rangeServer();
    const link = server.register(
      ID,
      source((p) => p.part.kind === 'bytes' && p.part.bytes.length === 200),
    );
    expect((await httpGet(link, { range: 'bytes=150-' })).status).toBe(503);
    const cut = await request(link);
    expect(cut.status).toBe(200);
    expect(cut.headers['content-length']).toBe('300');
    expect(cut.complete).toBe(false);
    // At most the bytes before the failing part, as they were.
    expect(cut.body.length).toBeLessThanOrEqual(100);
    expect(cut.body.equals(Buffer.from(bytes.subarray(0, cut.body.length)))).toBe(true);
  });

  it('parseRange', () => {
    expect(parseRange(undefined, 10)).toBe('none');
    expect(parseRange('bytes=0-', 10)).toEqual({ start: 0, end: 9 });
    expect(parseRange('bytes=2-5', 10)).toEqual({ start: 2, end: 5 });
    expect(parseRange('bytes=2-999', 10)).toEqual({ start: 2, end: 9 });
    expect(parseRange('bytes=-3', 10)).toEqual({ start: 7, end: 9 });
    expect(parseRange('bytes=-999', 10)).toEqual({ start: 0, end: 9 });
    for (const bad of [
      '',
      'bytes=',
      'bytes=-',
      'bytes=-0',
      'bytes=10-',
      'bytes=5-2',
      'bytes=0-1,3-4',
    ])
      expect(parseRange(bad, 10), bad).toBe('bad');
  });
});
