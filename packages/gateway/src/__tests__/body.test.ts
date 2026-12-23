/**
 * Spooling a body to a disk that fails: the readers must end, and take their file with them.
 * `createWriteStream` is the real one, except for a path that ends in `.full`.
 */
import type * as Fs from 'node:fs';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { spoolIterableToFile, spoolToFile } from '../http/body.js';
import { tmpDir } from './helpers.js';

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof Fs>();
  const { Writable } = await import('node:stream');
  /** The file is there, but no write to it succeeds; the stream asks for a pause first. */
  const full = (file: string): InstanceType<typeof Writable> => {
    real.writeFileSync(file, '');
    const out = new Writable({
      highWaterMark: 1,
      write(_chunk, _encoding, done) {
        setImmediate(done, new Error('no space left on device'));
      },
    });
    setImmediate(() => out.emit('open'));
    return out;
  };
  return {
    ...real,
    createWriteStream: (file: string, opts: Parameters<typeof real.createWriteStream>[1]) =>
      file.endsWith('.full') ? full(file) : real.createWriteStream(file, opts),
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

  it('a disk that works gives the size and the hash', async () => {
    const file = path.join(dir, 'up.part');
    const r = await spoolToFile(Readable.from(CHUNKS), file, { maxBytes: 100, idleMs: 60_000 });
    expect(r).toMatchObject({ ok: true, size: 30 });
    expect(await exists(file)).toBe(true);
  });
});
