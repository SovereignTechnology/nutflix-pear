import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import Corestore from 'corestore';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { BlobStore } from '../blobs/blob-store.js';
import { CasIndex } from '../store/cas-index.js';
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

  it('concurrent identical PUTs share one write and one DiskCap commit', async () => {
    const data = new Uint8Array(BLOCK * 3 + 5).map((_, i) => (i * 3) % 251);
    const results = await Promise.all(Array.from({ length: 8 }, () => store.putBytes(data)));
    expect(results.every((r) => r.ok)).toBe(true);
    const ok = results.flatMap((r) => (r.ok ? [r] : []));
    expect(ok).toHaveLength(8);
    expect(ok.filter((r) => !r.deduplicated)).toHaveLength(1);
    expect(ok.filter((r) => r.deduplicated)).toHaveLength(7);
    expect(index.entries()).toHaveLength(1);
    expect(cap.usedBytes).toBe(data.byteLength);
    expect(cap.pendingBytes).toBe(0);
    const first = ok[0]!;
    const sc = store.coreByKey(first.entry.coreKey)!;
    expect(sc.core.length).toBe(4);
    const back = await store.get(first.entry.sha256);
    expect(Buffer.from(back!).equals(Buffer.from(data))).toBe(true);
    // remove() frees exactly what was committed, leaving no orphan blocks behind.
    expect(await store.remove(first.entry.sha256)).toBe(true);
    expect(cap.usedBytes).toBe(0);
    expect(index.totalBytes()).toBe(0);
    for (let i = 0; i < sc.core.length; i++) expect(await sc.core.has(i)).toBe(false);
  });

  it('writeBlocks settles (does not hang) when the write stream errors during backpressure', async () => {
    const sc = await store.openCore();
    const orig = sc.blobs.createWriteStream.bind(sc.blobs);
    (sc.blobs as unknown as { createWriteStream: unknown }).createWriteStream = () => {
      const w = new EventEmitter() as EventEmitter & {
        id: object;
        write: () => boolean;
        end: () => void;
        destroy: (e?: Error) => void;
      };
      w.id = { byteOffset: 0, blockOffset: 0, blockLength: 0, byteLength: 0 };
      w.write = () => {
        setImmediate(() => w.emit('error', new Error('disk full')));
        return false; // forces the drain wait that used to hang forever
      };
      w.end = () => undefined;
      w.destroy = () => undefined;
      return w;
    };
    try {
      const r = await store.putBytes(new Uint8Array(BLOCK).fill(4));
      expect(r).toMatchObject({ ok: false, error: { code: 'write-failed' } });
      if (!r.ok) expect(r.error).toMatchObject({ message: 'disk full' });
      expect(cap.usedBytes).toBe(0);
      expect(cap.pendingBytes).toBe(0);
      expect(index.entries()).toHaveLength(0);
    } finally {
      (sc.blobs as unknown as { createWriteStream: unknown }).createWriteStream = orig;
    }
  });

  it('a source that throws mid-write leaves no appended blocks and releases the reservation', async () => {
    const idx = new CasIndex({ ...adapters, dataDir: path.join(dir, 'idx-fail') });
    await idx.load();
    const cap2 = new DiskCap(64 * BLOCK, 0);
    const store2 = new BlobStore({
      storageDir: path.join(dir, 'store-fail'),
      blockSize: BLOCK,
      ...adapters,
      index: idx,
      diskCap: cap2,
      logger: capturedLogger().logger,
    });
    await store2.ready();
    try {
      const sc = await store2.openCore();
      const total = 20 * BLOCK;
      let pass = 0;
      const r = await store2.putStream(
        () =>
          (async function* () {
            pass++;
            if (pass === 1) {
              for (let i = 0; i < 20; i++) yield new Uint8Array(BLOCK).fill(i + 1);
              return;
            }
            // Write pass: append >16 blocks (one flushed batch), then fail.
            for (let i = 0; i < 18; i++) yield new Uint8Array(BLOCK).fill(i + 1);
            throw new Error('source failed');
          })(),
        total,
      );
      expect(r).toMatchObject({
        ok: false,
        error: { code: 'write-failed', message: 'source failed' },
      });
      expect(cap2.usedBytes).toBe(0);
      expect(cap2.pendingBytes).toBe(0);
      expect(idx.entries()).toHaveLength(0);
      expect(sc.core.length).toBeGreaterThan(0); // 16 were flushed before cleanup
      for (let i = 0; i < sc.core.length; i++) expect(await sc.core.has(i)).toBe(false);
    } finally {
      await store2.close();
      await idx.flushed();
    }
  });

  it('a source that changes between the hash pass and the write pass is refused (no sha poisoning)', async () => {
    const a = new Uint8Array(BLOCK * 2 + 10).fill(0x11);
    const b = new Uint8Array(a.byteLength).fill(0x22);
    let pass = 0;
    const r = await store.putStream(
      () =>
        (async function* () {
          pass++;
          const data = pass === 1 ? a : b;
          yield data.subarray(0, BLOCK);
          yield data.subarray(BLOCK);
        })(),
      a.byteLength,
    );
    expect(r).toMatchObject({
      ok: false,
      error: { code: 'hash-mismatch', expected: sha256(a), actual: sha256(b) },
    });
    expect(index.entries()).toHaveLength(0);
    expect(cap.usedBytes).toBe(0);
    expect(cap.pendingBytes).toBe(0);
    expect(await store.get(sha256(a))).toBeNull();
    const sc = await store.openCore();
    for (let i = 0; i < sc.core.length; i++) expect(await sc.core.has(i)).toBe(false);
  });

  it('a throwing open hook leaves the core unregistered/closed so a retry runs the hook again', async () => {
    let failNext = true;
    let hookCalls = 0;
    const store2 = new BlobStore({
      storageDir: path.join(dir, 'store-hooks'),
      blockSize: BLOCK,
      ...adapters,
      index,
      diskCap: cap,
      logger: capturedLogger().logger,
      onCoreOpened: () => {
        hookCalls++;
        if (failNext) throw new Error('gate attach failed');
      },
    });
    await store2.ready();
    await expect(store2.openCore('hooked')).rejects.toThrow('gate attach failed');
    expect(store2.openCores()).toHaveLength(0);
    expect(store2.coreByKey(store2.openCores()[0]?.keyHex ?? '')).toBeUndefined();
    expect(hookCalls).toBe(1);
    failNext = false;
    const sc = await store2.openCore('hooked');
    expect(sc.core.closed).toBe(false);
    expect(hookCalls).toBe(2);
    expect(store2.openCores()).toHaveLength(1);
    await store2.close();
  });

  it('remove() clears blocks even when the blob core is not open (restart/close path)', async () => {
    const data = new Uint8Array(BLOCK * 2).fill(6);
    const r = await store.putBytes(data);
    if (!r.ok) throw new Error('put failed');
    await store.close();
    await index.flushed();

    const index2 = new CasIndex({ ...adapters, dataDir: dir });
    await index2.load();
    const cap2 = new DiskCap(10 * BLOCK, index2.totalBytes());
    const store2 = new BlobStore({
      storageDir: path.join(dir, 'store'),
      blockSize: BLOCK,
      ...adapters,
      index: index2,
      diskCap: cap2,
      logger: capturedLogger().logger,
    });
    store = store2; // afterEach closes it
    await store2.ready();
    // No core is open yet; remove must open it by key and really clear the blocks.
    expect(store2.openCores()).toHaveLength(0);
    expect(await store2.remove(r.entry.sha256)).toBe(true);
    expect(index2.totalBytes()).toBe(0);
    expect(cap2.usedBytes).toBe(0);
    expect(store2.openCores()).toHaveLength(0);
    const sc = await store2.openCoreByKey(
      Buffer.from(r.entry.coreKey, 'hex') as unknown as Uint8Array,
    );
    for (let i = 0; i < sc.core.length; i++) expect(await sc.core.has(i)).toBe(false);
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
});
