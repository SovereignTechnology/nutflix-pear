import type * as FsPromises from 'node:fs/promises';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Sha256Hex } from '@sovit/core';

import { OWNERS_FILE, OwnerIndex } from '../blossom/store.js';
import { capturedLogger, pubkey, tmpDir } from './helpers.js';

const disk = vi.hoisted(() => ({ writes: 0 }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof FsPromises>();
  return {
    ...real,
    writeFile: (...args: Parameters<typeof real.writeFile>) => {
      disk.writes++;
      return real.writeFile(...args);
    },
  };
});

const blob = (n: number): Sha256Hex => n.toString(16).padStart(64, '0') as Sha256Hex;

describe('OwnerIndex', () => {
  let dir: string;
  let cleanup: () => Promise<void>;
  beforeEach(async () => {
    const t = await tmpDir();
    dir = t.dir;
    cleanup = t.rm;
    disk.writes = 0;
  });
  afterEach(() => cleanup());

  it('writes the whole file once for a burst of uploads, with all of them in it', async () => {
    const log = capturedLogger().logger;
    const owners = new OwnerIndex(dir, log);
    await owners.load();
    for (let i = 0; i < 200; i++) owners.add(pubkey('uploader'), blob(i));
    await owners.flushed();
    expect(disk.writes).toBe(1);
    // One that comes while the file is being written is in the next.
    owners.add(pubkey('uploader'), blob(200));
    await new Promise((resolve) => setImmediate(resolve));
    owners.add(pubkey('uploader'), blob(201));
    owners.remove(blob(0));
    await owners.flushed();
    expect(disk.writes).toBeLessThanOrEqual(3);
    expect(await readFile(path.join(dir, OWNERS_FILE), 'utf8')).toContain(blob(201));

    const again = new OwnerIndex(dir, log);
    await again.load();
    expect(again.list(pubkey('uploader'))).toEqual(owners.list(pubkey('uploader')));
    expect(again.list(pubkey('uploader'))).toHaveLength(201);
  });
});
