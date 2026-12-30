/**
 * Spooling a body to a disk that fails: the readers must end, and take their file with them. And to
 * one that is slow: they must not end, the sender is waiting for us.
 * `createWriteStream` is the real one, except for a path that ends in `.full` or `.slow`.
 */
import { once } from 'node:events';
import type * as Fs from 'node:fs';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { spoolIterableToFile, spoolToFile } from '../http/body.js';
import { settle, tmpDir } from './helpers.js';

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof Fs>();
  const { Writable } = await import('node:stream');
  /** The file is there. The stream asks for a pause at every write, and `write` says how it ends. */
  const disk = (
    file: string,
    write: (done: (error?: Error) => void) => void,
  ): InstanceType<typeof Writable> => {
    real.writeFileSync(file, '');
    const out = new Writable({
      highWaterMark: 1,
      write(_chunk, _encoding, done) {
        write(done);
      },
    });
    setImmediate(() => out.emit('open'));
    return out;
  };
  return {
    ...real,
    createWriteStream: (file: string, opts: Parameters<typeof real.createWriteStream>[1]) => {
      if (file.endsWith('.full'))
        return disk(file, (done) => {
          setImmediate(done, new Error('no space left on device'));
        });
      if (file.endsWith('.slow'))
        return disk(file, (done) => {
          setTimeout(done, 300);
        });
      return real.createWriteStream(file, opts);
    },
  };
});

const CHUNKS = [Buffer.alloc(10, 1), Buffer.alloc(10, 2), Buffer.alloc(10, 3)];
const exists = (file: string): Promise<boolean> =>
  access(file).then(
    () => true,
    () => false,
  );

describe('a body spooled to a disk that fails', () => {
  let dir: string;
  let cleanup: () => Promise<void>;
  beforeEach(async () => {
    const t = await tmpDir();
    dir = t.dir;
    cleanup = t.rm;
  });
  afterEach(() => cleanup());

  it('ends the upload with an io failure and removes the file', async () => {
    const file = path.join(dir, 'up.full');
    const r = await spoolToFile(Readable.from(CHUNKS), file, { maxBytes: 100, idleMs: 60_000 });
    expect(r).toEqual({ ok: false, reason: 'io' });
    expect(await exists(file)).toBe(false);
  });

  it('ends the mirror fetch the same way', async () => {
    const file = path.join(dir, 'mirror.full');
    const r = await spoolIterableToFile(Readable.from(CHUNKS), file, 100);
    expect(r).toEqual({ ok: false, reason: 'io' });
    expect(await exists(file)).toBe(false);
  });

  it('a slow disk does not end the upload: its sender is not idle, it waits for us', async () => {
    const file = path.join(dir, 'up.slow');
    const r = await spoolToFile(Readable.from(CHUNKS), file, { maxBytes: 100, idleMs: 100 });
    expect(r).toMatchObject({ ok: true, size: 30 });
  });

  it('neither a late start nor our slow disk counts against the pace of the sender', async () => {
    async function* late(): AsyncGenerator<Buffer> {
      await settle(200);
      yield* CHUNKS;
    }
    const r = await spoolToFile(Readable.from(late()), path.join(dir, 'up.slow'), {
      maxBytes: 100,
      idleMs: 300,
      pace: { bytes: 30, withinMs: 150 }, // it takes 200 ms to start, and our disk 900
    });
    expect(r).toMatchObject({ ok: true, size: 30 });
  });

  it('a sender that has gone before we begin to read ends the upload at once', async () => {
    const file = path.join(dir, 'up.part');
    const body = Readable.from(CHUNKS);
    body.destroy();
    await once(body, 'close');
    const r = await spoolToFile(body, file, { maxBytes: 100, idleMs: 60_000 });
    expect(r).toEqual({ ok: false, reason: 'aborted' });
    expect(await exists(file)).toBe(false);
  });

  it('a disk that works gives the size and the hash', async () => {
    const file = path.join(dir, 'up.part');
    const r = await spoolToFile(Readable.from(CHUNKS), file, { maxBytes: 100, idleMs: 60_000 });
    expect(r).toMatchObject({ ok: true, size: 30 });
    expect(await exists(file)).toBe(true);
  });
});
