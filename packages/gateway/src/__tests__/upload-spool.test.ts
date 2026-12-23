/**
 * A gateway that is killed during an upload leaves its spool file behind, and so does one that is
 * stopped while it hashes it. The next start deletes them. `unlink` is the real one, except for a
 * file named `up-stuck.part`.
 */
import type * as FsPromises from 'node:fs/promises';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { UPLOAD_SPOOL_DIR } from '../blossom/handler.js';
import { cleanupRigs, request, rig, tmpDir } from './helpers.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof FsPromises>();
  return {
    ...real,
    unlink: async (file: string): Promise<void> => {
      if (file.endsWith('up-stuck.part')) throw new Error('not permitted');
      await real.unlink(file);
    },
  };
});

describe('spool files that an earlier run left behind', () => {
  let dataDir: string;
  let spool: string;
  let cleanup: () => Promise<void>;
  beforeEach(async () => {
    const t = await tmpDir();
    dataDir = t.dir;
    cleanup = t.rm;
    spool = path.join(dataDir, UPLOAD_SPOOL_DIR);
    await mkdir(spool);
  });
  afterEach(async () => {
    await cleanupRigs();
    await cleanup();
  });
  const leave = async (...names: string[]): Promise<void> => {
    for (const name of names) await writeFile(path.join(spool, name), 'half of a video');
  };

  it('are gone before the gateway listens; anything else in the folder stays', async () => {
    await leave('up-1700000000000-1.part', 'up-1700000000000-2.part', 'notes.part', 'up-1.txt');
    await mkdir(path.join(spool, 'up-folder.part'));
    await rig({ raw: { dataDir }, listen: false });
    expect((await readdir(spool)).sort()).toEqual(['notes.part', 'up-1.txt', 'up-folder.part']);
  });

  it('do not stop the start when one of them cannot be deleted: the log names it', async () => {
    await leave('up-1700000000000-1.part', 'up-stuck.part', 'up-1700000000000-2.part');
    const r = await rig({ raw: { dataDir } });
    expect(await readdir(spool)).toEqual(['up-stuck.part']);
    const warned = r.log.records.filter((l) => l.level === 'warn').map((l) => l.fields['file']);
    expect(warned).toEqual(['up-stuck.part']);
    expect((await request(`${r.url}/`)).status).toBe(404); // it answers
  });
});
