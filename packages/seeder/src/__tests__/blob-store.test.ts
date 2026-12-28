import { createHash } from 'node:crypto';
import { unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import Corestore from 'corestore';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BlobStore } from '../blobs/blob-store.js';
import type { BlobStoreOptions } from '../blobs/blob-store.js';
import { CasIndex } from '../store/cas-index.js';
import type { CasEntry } from '../store/cas-index.js';
import { DiskCap } from '../store/disk-cap.js';
import { adapters, capturedLogger, tmpDir } from './helpers.js';

const sha256 = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');
const BLOCK = 1024;

describe('BlobStore (Corestore + Hyperblobs + CAS index + disk cap)', () => {
  let dir: string;
  let cleanup: () => Promise<void>;
  let store: BlobStore;
  let index: CasIndex;
  let cap: DiskCap;
  let opened: string[];

  beforeEach(async () => {
    const t = await tmpDir();
    dir = t.dir;
    cleanup = t.rm;
    index = new CasIndex({ ...adapters, dataDir: dir });
    await index.load();
    cap = new DiskCap(10 * BLOCK, 0);
    opened = [];
    store = new BlobStore({
      storageDir: path.join(dir, 'store'),
      blockSize: BLOCK,
      ...adapters,
      index,
      diskCap: cap,
      logger: capturedLogger().logger,
      onCoreOpened: (c) => {
        opened.push(c.name);
      },
    });
    await store.ready();
  });
  afterEach(async () => {
    await store.close();
    await index.flushed();
    await cleanup();
  });

  it('stores bytes as blockSize blocks, indexes by sha256 and reads them back', async () => {
    const data = new Uint8Array(BLOCK * 3 + 17).map((_, i) => i % 251);
    const r = await store.putBytes(data, { mime: 'video/mp4' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.deduplicated).toBe(false);
    expect(r.entry.sha256).toBe(sha256(data));
    expect(r.entry.blob).toEqual({
      byteOffset: 0,
      blockOffset: 0,
      blockLength: 4,
      byteLength: data.byteLength,
    });
    expect(r.entry.mime).toBe('video/mp4');
    expect(opened).toEqual(['blobs']);
    expect(index.resolve(r.entry.sha256)).toEqual({ core: r.entry.coreKey, blob: r.entry.blob });
    expect(cap.usedBytes).toBe(data.byteLength);

    const back = await store.get(r.entry.sha256);
    expect(back).not.toBeNull();
    expect(Buffer.from(back!).equals(Buffer.from(data))).toBe(true);
    const sc = store.coreByKey(r.entry.coreKey)!;
    expect(sc.core.length).toBe(4);
    expect(await sc.core.has(3)).toBe(true);
  });

  it('deduplicates by sha256 without touching disk accounting', async () => {
    const data = new Uint8Array(BLOCK).fill(9);
    const a = await store.putBytes(data);
    const b = await store.putBytes(data);
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(b.deduplicated).toBe(true);
    expect(b.entry).toEqual(a.entry);
    expect(cap.usedBytes).toBe(BLOCK);
    expect(store.coreByKey(a.entry.coreKey)!.core.length).toBe(1);
  });

  it('refuses a blob past the disk cap and leaves nothing behind', async () => {
    const ok = await store.putBytes(new Uint8Array(BLOCK * 6).fill(1));
    expect(ok.ok).toBe(true);
    const nope = await store.putBytes(new Uint8Array(BLOCK * 5).fill(2));
    expect(nope).toEqual({
      ok: false,
      error: { code: 'disk-cap', needed: BLOCK * 5, free: BLOCK * 4 },
    });
    expect(cap.usedBytes).toBe(BLOCK * 6);
    expect(cap.pendingBytes).toBe(0);
    expect(index.entries()).toHaveLength(1);
    const fits = await store.putBytes(new Uint8Array(BLOCK * 4).fill(3));
    expect(fits.ok).toBe(true);
    expect(cap.freeBytes).toBe(0);
    const zero = await store.putBytes(new Uint8Array(0));
    expect(zero.ok).toBe(true); // an empty blob costs nothing
  });

  it('says once the cap has reserved room for a new blob; not for one it has, or cannot take', async () => {
    const reserved: number[] = [];
    const put = (blocks: number) =>
      store.putBytes(new Uint8Array(BLOCK * blocks).fill(blocks), {
        onReserved: () => {
          reserved.push(cap.pendingBytes);
        },
      });
    expect(await put(6)).toMatchObject({ ok: true, deduplicated: false });
    expect(await put(6)).toMatchObject({ ok: true, deduplicated: true });
    expect(await put(5)).toMatchObject({ ok: false, error: { code: 'disk-cap' } });
    expect(reserved).toEqual([6 * BLOCK]);
  });

  it('puts a file by streaming it (hash pass + write pass) with odd chunk boundaries', async () => {
    const data = new Uint8Array(BLOCK * 2 + 500).map((_, i) => (i * 7) % 256);
    const file = path.join(dir, 'clip.bin');
    await writeFile(file, data);
    const r = await store.putFile(file);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.entry.sha256).toBe(sha256(data));
    expect(r.entry.blob.blockLength).toBe(3);
    expect(r.entry.size).toBe(data.byteLength);
    const back = await store.get(r.entry.sha256);
    expect(Buffer.from(back!).equals(Buffer.from(data))).toBe(true);

    expect(await store.putFile(path.join(dir, 'missing'))).toMatchObject({
      ok: false,
      error: { code: 'not-a-file' },
    });
  });

  it('rejects a stream whose size does not match the declaration', async () => {
    const r = await store.putStream(
      () =>
        (async function* () {
          await Promise.resolve();
          yield new Uint8Array(10);
        })(),
      11,
    );
    expect(r).toMatchObject({
      ok: false,
      error: { code: 'size-mismatch', declared: 11, actual: 10 },
    });
    expect(cap.usedBytes).toBe(0);
  });

  it('v3 (d): the second source() is opened lazily — dedupe / cap early returns never open it (no orphaned ENOENT)', async () => {
    const data = new Uint8Array(BLOCK * 2).map((_, i) => (i * 13) % 256);
    const first = await store.putBytes(data);
    expect(first.ok).toBe(true);

    // A source that would ENOENT on a second open (the caller unlinked the spool file).
    const enoentOnSecondOpen = () => {
      let opens = 0;
      return {
        opens: () => opens,
        source: (): AsyncIterable<Uint8Array> => {
          opens++;
          if (opens > 1) throw Object.assign(new Error('ENOENT: gone'), { code: 'ENOENT' });
          return (async function* () {
            await Promise.resolve();
            yield data;
          })();
        },
      };
    };

    // dedupe path
    const dup = enoentOnSecondOpen();
    const r1 = await store.putStream(dup.source, data.byteLength, {});
    expect(r1).toMatchObject({ ok: true, deduplicated: true });
    expect(dup.opens()).toBe(1);

    // disk-cap path (cap = 10 blocks, 2 used → 9 does not fit)
    const big = new Uint8Array(BLOCK * 9).fill(9);
    let bigOpens = 0;
    const r2 = await store.putStream(() => {
      bigOpens++;
      if (bigOpens > 1) throw Object.assign(new Error('ENOENT: gone'), { code: 'ENOENT' });
      return (async function* () {
        await Promise.resolve();
        yield big;
      })();
    }, big.byteLength);
    expect(r2).toMatchObject({ ok: false, error: { code: 'disk-cap' } });
    expect(bigOpens).toBe(1);
    expect(cap.pendingBytes).toBe(0);

    // The real shape L3 hit: putFile on an already-stored file, then unlink immediately.
    // With an eager second createReadStream this raised an uncaught ENOENT a tick later.
    const file = path.join(dir, 'spool.bin');
    await writeFile(file, data);
    const r3 = await store.putFile(file);
    expect(r3).toMatchObject({ ok: true, deduplicated: true });
    await unlink(file);
    await new Promise((r) => setTimeout(r, 30));
    expect(index.entries()).toHaveLength(1);
  });

  it('serves ranges and removes blobs (index + cap)', async () => {
    const data = new Uint8Array(BLOCK * 2).map((_, i) => i % 256);
    const r = await store.putBytes(data);
    if (!r.ok) throw new Error('put failed');
    const chunks: Uint8Array[] = [];
    for await (const c of store.createReadStream(r.entry.sha256, {
      start: BLOCK - 2,
      end: BLOCK + 1,
    })!)
      chunks.push(c);
    // Hyperblobs `end` is INCLUSIVE (README: "End offset within the blob (inclusive)").
    expect(Buffer.concat(chunks)).toEqual(Buffer.from(data.subarray(BLOCK - 2, BLOCK + 2)));
    expect(await store.remove(r.entry.sha256)).toBe(true);
    expect(await store.remove(r.entry.sha256)).toBe(false);
    expect(store.has(r.entry.sha256)).toBe(false);
    expect(cap.usedBytes).toBe(0);
    expect(store.createReadStream(r.entry.sha256)).toBeNull();
  });

  it('survives a restart: index reload re-resolves blobs stored in the persisted core', async () => {
    const data = new Uint8Array(BLOCK + 1).fill(5);
    const r = await store.putBytes(data);
    if (!r.ok) throw new Error('put failed');
    await store.close();
    await index.flushed();

    const index2 = new CasIndex({ ...adapters, dataDir: dir });
    await index2.load();
    const store2 = new BlobStore({
      storageDir: path.join(dir, 'store'),
      blockSize: BLOCK,
      ...adapters,
      index: index2,
      diskCap: new DiskCap(10 * BLOCK, index2.totalBytes()),
      logger: capturedLogger().logger,
    });
    await store2.ready();
    const sc = await store2.openCore();
    expect(sc.keyHex).toBe(r.entry.coreKey);
    const back = await store2.get(r.entry.sha256);
    expect(Buffer.from(back!).equals(Buffer.from(data))).toBe(true);
    await store2.close();
    store = store2; // afterEach closes it again (idempotent)
  });

  // Lane W8b-p2p (round-8 review, LOW): two image reads of one profile core at once opened two
  // Hypercore sessions. The seeder's gate moved to the second, `closeCoreByKey` closed only the
  // second, and the first stayed open and replicating with no upload gate.
  it('opens of one core at once share ONE session: one onCoreOpened, and one close closes it (by key, by name)', async () => {
    const other = new Corestore(path.join(dir, 'origin'));
    const src = other.get({ name: 'profile' });
    await src.ready();
    const key = src.key;
    const hex = Buffer.from(key).toString('hex');
    await other.close();
    const [a, b, c] = await Promise.all([
      store.openCoreByKey(key),
      store.openCoreByKey(key),
      store.openCoreByKey(key),
    ]);
    expect(b).toBe(a);
    expect(c).toBe(a);
    expect(opened).toEqual([`key:${hex}`]);
    await store.closeCoreByKey(hex);
    expect(a.core.closed).toBe(true); // the only session: nothing left replicating
    expect(store.coreByKey(hex)).toBeUndefined();
    // Reopened later: a fresh session, gated again.
    const again = await store.openCoreByKey(key);
    expect(again).not.toBe(a);
    expect(again.core.closed).toBe(false);
    expect(opened).toEqual([`key:${hex}`, `key:${hex}`]);
    const [n1, n2] = await Promise.all([store.openCore('mine'), store.openCore('mine')]);
    expect(n2).toBe(n1);
    expect(opened.filter((n) => n === 'mine')).toEqual(['mine']);
  });

  it('a core opened by key and by name at once is one session, under its name (never closed as a replica)', async () => {
    const mine = await store.openCore('mine');
    const key = mine.core.key;
    await store.close();
    await index.flushed();
    const index2 = new CasIndex({ ...adapters, dataDir: dir });
    await index2.load();
    const seen: string[] = [];
    const store2 = new BlobStore({
      storageDir: path.join(dir, 'store'),
      blockSize: BLOCK,
      ...adapters,
      index: index2,
      diskCap: new DiskCap(10 * BLOCK, 0),
      logger: capturedLogger().logger,
      onCoreOpened: (c) => {
        seen.push(c.name);
      },
    });
    store = store2; // afterEach closes it
    await store2.ready();
    const [byKey, byName] = await Promise.all([store2.openCoreByKey(key), store2.openCore('mine')]);
    expect(byName.core).toBe(byKey.core); // one session
    expect(seen).toHaveLength(1);
    const hex = Buffer.from(key).toString('hex');
    expect(store2.coreByKey(hex)?.name).toBe('mine');
    await expect(store2.closeCoreByKey(hex)).rejects.toThrow(/opened by name/);
    expect(byName.core.closed).toBe(false);
    // The other order: the name open first, a key open while it is under way.
    await store2.close();
    const seen3: string[] = [];
    const store3 = new BlobStore({
      storageDir: path.join(dir, 'store'),
      blockSize: BLOCK,
      ...adapters,
      index: index2,
      diskCap: new DiskCap(10 * BLOCK, 0),
      logger: capturedLogger().logger,
      onCoreOpened: (c) => {
        seen3.push(c.name);
      },
    });
    store = store3;
    await store3.ready();
    // The key open is started first but held at its `ready()` until the name open has finished.
    const real = store3.store.get.bind(store3.store);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    (store3.store as unknown as { get: unknown }).get = (o: { key?: Uint8Array }) => {
      const c = real(o) as unknown as { ready: () => Promise<void> };
      if (o.key === undefined) return c;
      const ready = c.ready.bind(c);
      c.ready = async () => {
        await gate;
        await ready();
      };
      return c;
    };
    const keyed = store3.openCoreByKey(key);
    const n = await store3.openCore('mine');
    release();
    const k = await keyed;
    expect(k).toBe(n); // the key open yields to the named session
    expect(seen3).toEqual(['mine']);
    expect(store3.coreByKey(hex)?.name).toBe('mine');
    (store3.store as unknown as { get: unknown }).get = real;
  });

  it('an open that fails closes its session, and a retry opens afresh', async () => {
    const other = new Corestore(path.join(dir, 'origin2'));
    const src = other.get({ name: 'x' });
    await src.ready();
    const key = src.key;
    await other.close();
    const real = store.store.get.bind(store.store);
    let closedFailed = false;
    (store.store as unknown as { get: unknown }).get = () => ({
      ready: () => Promise.reject(new Error('storage error')),
      close: () => {
        closedFailed = true;
        return Promise.resolve();
      },
    });
    await expect(store.openCoreByKey(key)).rejects.toThrow('storage error');
    expect(closedFailed).toBe(true);
    (store.store as unknown as { get: unknown }).get = real;
    const sc = await store.openCoreByKey(key);
    expect(sc.core.closed).toBe(false);
  });

  // What follows: the store, the index and the disk cap agree whatever fails, and whatever comes at once.

  /** Another store on the same directory, as after a restart, with room for 100 blocks. */
  const reopened = async (over: Partial<BlobStoreOptions> = {}): Promise<BlobStore> => {
    await store.close();
    await index.flushed();
    index = new CasIndex({ ...adapters, fs: over.fs ?? adapters.fs, dataDir: dir });
    await index.load();
    cap = new DiskCap(100 * BLOCK, index.totalBytes());
    store = new BlobStore({
      storageDir: path.join(dir, 'store'),
      blockSize: BLOCK,
      ...adapters,
      index,
      diskCap: cap,
      logger: capturedLogger().logger,
      ...over,
    });
    await store.ready();
    return store;
  };
  /** `reopened`, on a disk that takes no index file while it is `full`. */
  const reopenedOnDisk = async (logger = capturedLogger().logger): Promise<{ full: boolean }> => {
    const disk = { full: false };
    await reopened({
      logger,
      fs: {
        ...adapters.fs,
        writeFile: (to, bytes) =>
          disk.full ? Promise.reject(new Error('disk full')) : adapters.fs.writeFile(to, bytes),
      },
    });
    return disk;
  };
  /** `reopened`, on a disk where each save of the index waits for its answer while `held` is set. */
  const reopenedOnHeldDisk = async (): Promise<{
    held: boolean;
    answer: (n: number, ok: boolean) => Promise<void>;
  }> => {
    const saves: ((ok: boolean) => void)[] = [];
    const disk = {
      held: false,
      /** Answer the `n`th save, once it waits. */
      answer: async (n: number, ok: boolean): Promise<void> => {
        await vi.waitFor(() => {
          expect(saves).toHaveLength(n);
        });
        saves[n - 1]!(ok);
      },
    };
    await reopened({
      fs: {
        ...adapters.fs,
        writeFile: async (to, bytes) => {
          const ok = !disk.held || (await new Promise<boolean>((resolve) => saves.push(resolve)));
          if (!ok) throw new Error('disk full');
          await adapters.fs.writeFile(to, bytes);
        },
      },
    });
    return disk;
  };
  /** The default core fails to clear blocks, until the returned function is called. */
  const failClear = async (): Promise<() => void> => {
    const { blobs } = await store.openCore();
    const clear = blobs.clear.bind(blobs);
    blobs.clear = () => Promise.reject(new Error('no space'));
    return () => {
      blobs.clear = clear;
    };
  };
  const pattern = (blocks: number, step: number): Uint8Array =>
    new Uint8Array(BLOCK * blocks).map((_, i) => (i * step) % 253);
  const inBlocks = async function* (bytes: Uint8Array): AsyncIterable<Uint8Array> {
    for (let at = 0; at < bytes.byteLength; at += BLOCK) {
      await Promise.resolve();
      yield bytes.subarray(at, at + BLOCK);
    }
  };
  /** The blocks of the default core that hold data. */
  const held = async (): Promise<number> => {
    const { core } = await store.openCore();
    let n = 0;
    for (let i = 0; i < core.length; i++) if (await core.has(i)) n++;
    return n;
  };
  const nothingStored = async (): Promise<void> => {
    expect(index.entries()).toEqual([]);
    expect([cap.usedBytes, cap.pendingBytes, await held()]).toEqual([0, 0, 0]);
  };

  it('puts of the same bytes at once store them once, and count them once', async () => {
    const data = pattern(3, 7);
    const file = path.join(dir, 'same.bin');
    await writeFile(file, data);
    const puts = await Promise.all([
      store.putBytes(data),
      store.putFile(file),
      store.putBytes(data),
    ]);
    expect(puts.map((r) => r.ok && r.deduplicated).sort()).toEqual([false, true, true]);
    expect(new Set(puts.map((r) => (r.ok ? r.entry.blob.blockOffset : -1)))).toEqual(new Set([0]));
    expect([cap.usedBytes, await held()]).toEqual([data.byteLength, 3]);
  });

  it('a put that waited for one that failed stores the bytes itself', async () => {
    const data = pattern(3, 11);
    let passes = 0;
    const failing = store.putStream(() => {
      if (++passes > 1) throw new Error('gone');
      return inBlocks(data);
    }, data.byteLength);
    const [first, second] = await Promise.all([
      failing,
      store.putStream(() => inBlocks(data), data.byteLength),
    ]);
    expect([first, second].map((r) => r.ok).sort()).toEqual([false, true]);
    expect([cap.usedBytes, cap.pendingBytes, await held()]).toEqual([data.byteLength, 0, 3]);
  });

  it('removing a blob twice at once frees its bytes once', async () => {
    const [a, b] = [await store.putBytes(pattern(3, 3)), await store.putBytes(pattern(2, 5))];
    if (!a.ok || !b.ok) throw new Error('put failed');
    const sha = a.entry.sha256;
    expect(await Promise.all([store.remove(sha), store.remove(sha)])).toEqual([true, false]);
    expect([cap.usedBytes, await held()]).toEqual([2 * BLOCK, 2]);
  });

  it('a blob put again while it is being removed is stored', async () => {
    const data = pattern(2, 9);
    const first = await store.putBytes(data);
    if (!first.ok) throw new Error('put failed');
    const removing = store.remove(first.entry.sha256);
    const again = await store.putBytes(data);
    expect(await removing).toBe(true);
    expect(again).toMatchObject({ ok: true, deduplicated: false });
    expect(Buffer.from((await store.get(first.entry.sha256))!)).toEqual(Buffer.from(data));
    expect([cap.usedBytes, await held()]).toEqual([data.byteLength, 2]);
  });

  it('a second removal does not take the blob that was put after the first', async () => {
    const data = pattern(2, 9);
    const first = await store.putBytes(data);
    if (!first.ok) throw new Error('put failed');
    const sha = first.entry.sha256;
    // The put waits for the first removal, and the second removal for the put.
    const [removed, again, removedAgain] = await Promise.all([
      store.remove(sha),
      store.putBytes(data),
      store.remove(sha),
    ]);
    expect([removed, removedAgain]).toEqual([true, false]);
    expect(again).toMatchObject({ ok: true, deduplicated: false });
    expect(Buffer.from((await store.get(sha))!)).toEqual(Buffer.from(data));
    expect([cap.usedBytes, await held()]).toEqual([data.byteLength, 2]);
  });

  it('removes the blocks of a blob whose core is not open yet', async () => {
    const r = await store.putBytes(pattern(3, 3));
    if (!r.ok) throw new Error('put failed');
    await reopened();
    expect(store.openCores()).toEqual([]);
    expect(await store.remove(r.entry.sha256)).toBe(true);
    await nothingStored();
  });

  it('a source that fails midway leaves no blocks behind, and the next put works', async () => {
    await reopened();
    const data = pattern(40, 7);
    let passes = 0;
    const source = async function* (): AsyncIterable<Uint8Array> {
      const fails = ++passes > 1;
      let n = 0;
      for await (const block of inBlocks(data)) {
        if (fails && ++n === 36) throw new Error('disk error');
        yield block;
      }
    };
    const r = await store.putStream(source, data.byteLength);
    expect(r).toEqual({ ok: false, error: { code: 'write-failed', message: 'disk error' } });
    await nothingStored();
    const next = await store.putBytes(data);
    if (!next.ok) throw new Error('put failed');
    expect(Buffer.from((await store.get(next.entry.sha256))!)).toEqual(Buffer.from(data));
  });

  it('a core that fails to take a block ends the put, and what it had taken is cleared', async () => {
    await reopened();
    const { core } = await store.openCore();
    const append = core.append.bind(core);
    let calls = 0;
    core.append = (blocks) =>
      ++calls === 2 ? Promise.reject(new Error('no space')) : append(blocks);
    const r = await store.putBytes(pattern(60, 7));
    expect(r).toEqual({ ok: false, error: { code: 'write-failed', message: 'no space' } });
    await nothingStored();
  });

  it('a failed put clears no block of the blob before it, or of one that waits for its turn', async () => {
    await reopened();
    const before = pattern(20, 3);
    const after = pattern(20, 5);
    expect((await store.putBytes(before)).ok).toBe(true);
    let passes = 0;
    const failing = store.putStream(() => {
      const fails = ++passes > 1;
      return (async function* () {
        yield* inBlocks(pattern(20, 7));
        if (fails) throw new Error('disk error');
      })();
    }, 20 * BLOCK);
    const [bad, good] = await Promise.all([failing, store.putBytes(after)]);
    expect([bad.ok, good.ok]).toEqual([false, true]);
    for (const data of [before, after])
      expect(Buffer.from((await store.get(sha256(data)))!)).toEqual(Buffer.from(data));
    expect([cap.usedBytes, cap.pendingBytes, await held()]).toEqual([40 * BLOCK, 0, 40]);
  });

  it('bytes that change between the hash and the write are not stored under the old hash', async () => {
    const [was, is] = [pattern(3, 7), pattern(3, 9)];
    let passes = 0;
    const r = await store.putStream(() => inBlocks(++passes === 1 ? was : is), was.byteLength);
    expect(r).toMatchObject({ ok: false, error: { code: 'write-failed' } });
    await nothingStored();
  });

  it('a put is answered once the index that names the blob is on disk, and fails if it cannot be saved', async () => {
    const data = pattern(2, 7);
    expect((await store.putBytes(data)).ok).toBe(true);
    const onDisk = new CasIndex({ ...adapters, dataDir: dir });
    await onDisk.load();
    expect(onDisk.has(sha256(data))).toBe(true);

    await reopened();
    expect(await store.remove(sha256(data))).toBe(true);
    await index.flushed();
    let full = true;
    index = new CasIndex({
      crypto: adapters.crypto,
      fs: {
        ...adapters.fs,
        writeFile: (to, bytes) =>
          full ? Promise.reject(new Error('disk full')) : adapters.fs.writeFile(to, bytes),
      },
      dataDir: dir,
    });
    await index.load();
    await store.close();
    store = new BlobStore({
      storageDir: path.join(dir, 'store'),
      blockSize: BLOCK,
      ...adapters,
      index,
      diskCap: cap,
      logger: capturedLogger().logger,
    });
    await store.ready();
    const r = await store.putBytes(data);
    expect(r).toEqual({ ok: false, error: { code: 'write-failed', message: 'disk full' } });
    await nothingStored();
    full = false;
    expect((await store.putBytes(data)).ok).toBe(true);
  });

  it('closing the store stops the puts under way, and what they wrote is cleared', async () => {
    await reopened();
    const data = pattern(40, 7);
    let stalled: () => void = () => undefined;
    const stall = new Promise<void>((resolve) => {
      stalled = resolve;
    });
    let passes = 0;
    // The write pass gets 36 blocks. Then its source says nothing more, and does not end either.
    const source = async function* (): AsyncIterable<Uint8Array> {
      const stalls = ++passes > 1;
      let n = 0;
      for await (const block of inBlocks(data)) {
        if (stalls && ++n > 36) {
          stalled();
          await new Promise<void>(() => undefined);
        }
        yield block;
      }
    };
    const puts = [store.putStream(source, data.byteLength)];
    await stall;
    // One waits for the put of the same bytes, the other for its turn at the core.
    puts.push(store.putBytes(data), store.putBytes(pattern(3, 5)));
    expect(await held()).toBeGreaterThan(0);
    await store.close();
    await reopened();
    await nothingStored();
    const failed = { ok: false, error: { code: 'write-failed' } };
    expect(await Promise.all(puts)).toMatchObject([failed, failed, failed]);
  });

  it('a blob is not removed while the index cannot be saved without it', async () => {
    const disk = await reopenedOnDisk();
    const data = pattern(3, 7);
    const r = await store.putBytes(data);
    if (!r.ok) throw new Error('put failed');
    const sha = r.entry.sha256;
    disk.full = true;
    await expect(store.remove(sha)).rejects.toThrow('disk full');
    expect(store.entry(sha)).toEqual(r.entry);
    expect(Buffer.from((await store.get(sha))!)).toEqual(Buffer.from(data));
    expect([cap.usedBytes, await held()]).toEqual([data.byteLength, 3]);
    disk.full = false;
    expect(await store.remove(sha)).toBe(true);
    await nothingStored();
  });

  it('a blob whose blocks cannot be cleared stays in the index, and can be removed later', async () => {
    await reopened();
    const data = pattern(3, 7);
    const size = data.byteLength;
    const r = await store.putBytes(data);
    if (!r.ok) throw new Error('put failed');
    const mend = await failClear();
    const removing = store.remove(r.entry.sha256);
    const again = store.putBytes(data); // the same bytes, put meanwhile
    await expect(removing).rejects.toThrow('no space');
    expect(await again).toEqual({ ok: true, entry: r.entry, deduplicated: true });
    expect([cap.usedBytes, index.totalBytes(), await held()]).toEqual([size, size, 3]);
    mend();
    expect(await store.remove(r.entry.sha256)).toBe(true);
    await nothingStored();
  });

  it('a put whose own save fails has worked when a save of another put names its blob for good', async () => {
    const disk = await reopenedOnHeldDisk();
    disk.held = true;
    const [first, second] = [pattern(3, 7), pattern(2, 5)];
    const failing = store.putBytes(first);
    await vi.waitFor(() => {
      expect(index.has(sha256(first))).toBe(true);
    });
    // Its snapshot of the index names both, and is saved after the first one has failed.
    const good = store.putBytes(second);
    await vi.waitFor(() => {
      expect(index.has(sha256(second))).toBe(true);
    });
    await disk.answer(1, false);
    await disk.answer(2, true);
    // The one without the first put fails, and so does the one that takes it back.
    await disk.answer(3, false);
    await disk.answer(4, false);
    disk.held = false;
    // Whoever put it has to know: it is served, and counted.
    expect(await failing).toMatchObject({ ok: true, deduplicated: false });
    expect((await good).ok).toBe(true);
    expect(cap.usedBytes).toBe(first.byteLength + second.byteLength);

    // After a restart every blob that the file names can be read.
    await reopened();
    expect(index.entries()).toHaveLength(2);
    await store.openCore();
    for (const e of index.entries()) expect(await store.get(e.sha256)).not.toBeNull();
    expect(Buffer.from((await store.get(sha256(first)))!)).toEqual(Buffer.from(first));
  });

  it('a put that is neither saved at first nor cleared has worked once its entry is saved', async () => {
    const disk = await reopenedOnHeldDisk();
    const data = pattern(3, 7);
    await failClear();
    disk.held = true;
    const failing = store.putBytes(data);
    await disk.answer(1, false);
    // The save without it. Its blocks cannot be cleared then, so it is saved again.
    await disk.answer(2, true);
    await disk.answer(3, true);
    disk.held = false;
    expect(await failing).toMatchObject({ ok: true, deduplicated: false });
    expect([cap.usedBytes, await held()]).toEqual([data.byteLength, 3]);
    await reopened();
    expect(index.has(sha256(data))).toBe(true);
  });

  /** A stored blob whose removal could not clear it. The save that takes it back is the second. */
  const takenBack = async (): Promise<{
    disk: Awaited<ReturnType<typeof reopenedOnHeldDisk>>;
    data: Uint8Array;
    entry: CasEntry;
  }> => {
    const disk = await reopenedOnHeldDisk();
    const data = pattern(3, 7);
    const r = await store.putBytes(data);
    if (!r.ok) throw new Error('put failed');
    await failClear();
    disk.held = true;
    const undone = expect(store.remove(r.entry.sha256)).rejects.toThrow('no space');
    await disk.answer(1, true);
    await undone;
    return { disk, data, entry: r.entry };
  };

  it('a put that finds its blob here needs no save of its own when the one before it did', async () => {
    const { disk, data, entry } = await takenBack();
    const again = store.putBytes(data);
    await disk.answer(2, true);
    await disk.answer(3, false);
    disk.held = false;
    expect(await again).toEqual({ ok: true, entry, deduplicated: true });
    await reopened();
    expect(index.has(entry.sha256)).toBe(true);
  });

  it('a put that finds its blob here does not outlast the store when a save stalls', async () => {
    const { disk, data } = await takenBack();
    const again = store.putBytes(data);
    await store.close();
    const answer = await Promise.race([again, delay(50, 'still waiting')]);
    expect(answer).toEqual({
      ok: false,
      error: { code: 'write-failed', message: 'the store is closed' },
    });
    await disk.answer(2, true);
    disk.held = false;
    await index.flushed();
  });

  it('a put that finds its blob here is not undone by a save that still waits', async () => {
    const disk = await reopenedOnHeldDisk();
    const [first, second] = [pattern(3, 7), pattern(2, 5)];
    const r = await store.putBytes(first);
    if (!r.ok) throw new Error('put failed');
    disk.held = true;
    const removing = store.remove(r.entry.sha256);
    await vi.waitFor(() => {
      expect(index.has(r.entry.sha256)).toBe(false);
    });
    // Its snapshot of the index lacks the first blob too.
    const other = store.putBytes(second);
    await vi.waitFor(() => {
      expect(index.has(sha256(second))).toBe(true);
    });
    const again = store.putBytes(first);
    // The removal fails, and the save that takes it back fails as well.
    const undone = expect(removing).rejects.toThrow('disk full');
    await disk.answer(1, false);
    await disk.answer(2, true);
    await disk.answer(3, false);
    disk.held = false;
    await undone;
    expect((await other).ok).toBe(true);
    expect(await again).toEqual({ ok: true, entry: r.entry, deduplicated: true });

    // What the put said holds after a restart.
    await reopened();
    expect(index.has(r.entry.sha256)).toBe(true);
    await store.openCore();
    expect(Buffer.from((await store.get(r.entry.sha256))!)).toEqual(Buffer.from(first));
  });

  it('a put that finds its blob here does not wait for the save of another one', async () => {
    const disk = await reopenedOnHeldDisk();
    const [first, second] = [pattern(3, 7), pattern(2, 5)];
    const r = await store.putBytes(first);
    if (!r.ok) throw new Error('put failed');
    disk.held = true;
    const other = store.putBytes(second);
    await vi.waitFor(() => {
      expect(index.has(sha256(second))).toBe(true);
    });

    // Answered while that save still waits: it names the first blob as well.
    const again = await Promise.race([store.putBytes(first), other]);

    expect(again).toEqual({ ok: true, entry: r.entry, deduplicated: true });
    await disk.answer(1, true);
    expect((await other).ok).toBe(true);
  });

  it('a blob that only a failed put left behind is not one that is stored', async () => {
    const disk = await reopenedOnDisk();
    const data = pattern(3, 7);
    const mend = await failClear();
    disk.full = true;
    const failing = store.putBytes(data);
    await vi.waitFor(() => {
      expect(index.has(sha256(data))).toBe(true);
    });
    expect(await store.stored(sha256(data))).toBeUndefined();
    expect((await failing).ok).toBe(false);
    expect(await store.stored(sha256(data))).toBeUndefined();
    // Its bytes are all here: as soon as the index can be saved, so is the entry.
    mend();
    disk.full = false;
    const e = await store.stored(sha256(data).toUpperCase());
    expect(e).toEqual(index.get(sha256(data)));
    expect(index.isSaved(e!)).toBe(true);
    expect(cap.usedBytes).toBe(data.byteLength);
  });

  it('a source that uses one buffer for all it yields is stored as it was hashed', async () => {
    await reopened();
    const data = pattern(5, 7);
    const source = async function* (): AsyncIterable<Uint8Array> {
      const buffer = new Uint8Array(BLOCK);
      for await (const block of inBlocks(data)) {
        buffer.set(block);
        yield buffer;
      }
    };
    const r = await store.putStream(source, data.byteLength);
    expect(r).toMatchObject({ ok: true, entry: { sha256: sha256(data) } });
    expect(Buffer.from((await store.get(sha256(data)))!)).toEqual(Buffer.from(data));
  });

  // What `slice` returns of a Buffer is not a copy.
  it.each([BLOCK, BLOCK - 300])(
    'a source that uses one Buffer of %i bytes for all it yields is stored as it was hashed',
    async (size) => {
      await reopened();
      const data = pattern(5, 7);
      const source = async function* (): AsyncIterable<Uint8Array> {
        const buffer = Buffer.alloc(size);
        for (let at = 0; at < data.byteLength; at += size) {
          const part = data.subarray(at, at + size);
          buffer.set(part);
          yield await Promise.resolve(buffer.subarray(0, part.byteLength));
        }
      };
      const r = await store.putStream(source, data.byteLength);
      expect(r).toMatchObject({ ok: true, entry: { sha256: sha256(data) } });
      expect(Buffer.from((await store.get(sha256(data)))!)).toEqual(Buffer.from(data));
    },
  );

  it('a put whose bytes are read only after the store has closed fails, also when they are here', async () => {
    const data = pattern(3, 7);
    expect((await store.putBytes(data)).ok).toBe(true);
    let goOn: () => void = () => undefined;
    const wait = new Promise<void>((resolve) => {
      goOn = resolve;
    });
    const late = store.putStream(async function* () {
      yield data;
      await wait;
    }, data.byteLength);
    await store.close();
    goOn();
    expect(await late).toMatchObject({ ok: false, error: { code: 'write-failed' } });
  });

  it('a blob whose blocks are gone is removed, even if clearing them ended in an error', async () => {
    await reopened();
    const r = await store.putBytes(pattern(3, 7));
    if (!r.ok) throw new Error('put failed');
    const { blobs } = await store.openCore();
    const clear = blobs.clear.bind(blobs);
    // Hypercore saves its hints after the blocks are gone, and that can fail too.
    blobs.clear = async (id) => {
      await clear(id);
      throw new Error('no space');
    };
    expect(await store.remove(r.entry.sha256)).toBe(true);
    await nothingStored();
  });

  it('a put that can be neither saved nor cleared stays counted, and the next one only saves it', async () => {
    const { logger, records } = capturedLogger();
    const disk = await reopenedOnDisk(logger);
    const data = pattern(3, 7);
    const failed = { ok: false, error: { code: 'write-failed', message: 'disk full' } };
    await failClear();
    disk.full = true;
    expect(await store.putBytes(data)).toEqual(failed);
    expect([cap.usedBytes, index.totalBytes()]).toEqual([data.byteLength, data.byteLength]);
    expect(records.map((r) => r.msg)).toContain(
      'blocks of a blob that was not saved were not cleared',
    );
    // It is here, but the index file does not say so yet.
    expect(await store.putBytes(data)).toEqual(failed);
    disk.full = false;
    expect(await store.putBytes(data)).toMatchObject({ ok: true, deduplicated: true });
    const saved = new CasIndex({ ...adapters, dataDir: dir });
    await saved.load();
    expect([saved.totalBytes(), await held()]).toEqual([data.byteLength, 3]);
  });

  it('a core whose hook fails is not left open without its upload gate', async () => {
    let failing = true;
    const gated: string[] = [];
    await reopened({
      onCoreOpened: (c) => {
        if (failing) throw new Error('no gate');
        gated.push(c.name);
      },
    });
    await expect(store.openCore()).rejects.toThrow('no gate');
    const key = Buffer.alloc(32, 7);
    await expect(store.openCoreByKey(key)).rejects.toThrow('no gate');
    expect([store.openCores(), store.coreByKey(key.toString('hex'))]).toEqual([[], undefined]);
    failing = false;
    await store.openCore();
    await store.openCoreByKey(key);
    expect(gated).toEqual(['blobs', `key:${key.toString('hex')}`]);
  });
});
