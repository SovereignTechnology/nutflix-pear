/**
 * Slice 5c / contracts v21: `seeded.json`, whose manifest each stored NFX video is. A record per
 * video, author and root: a newer root's keep can be refused while the store still holds the
 * older one, and every lookup goes by the stored root, so the older record must stay.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { NostrPubkey, Sha256Hex } from '@sovit/core';
import { afterEach, describe, expect, it } from 'vitest';

import { silentLogger } from '../log.js';
import { SeededVideos } from '../nfx/seeded.js';

const VIDEO = 'nfx:testnet:1:video-aaaa';
const AUTHOR = 'ab'.repeat(32) as NostrPubkey;
const R1 = '11'.repeat(32) as Sha256Hex;
const R2 = '22'.repeat(32) as Sha256Hex;

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe('SeededVideos', () => {
  it('records a newer root beside the one the store may still hold, and a root once', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'nf-nfx-seeded-'));
    dirs.push(dir);
    const s = new SeededVideos(dir, silentLogger);
    await s.load();
    await s.add({ video: VIDEO, author: AUTHOR, root: R1 });
    await s.add({ video: VIDEO, author: AUTHOR, root: R2 });
    await s.add({ video: VIDEO, author: AUTHOR, root: R2 });
    expect(s.list().map((x) => x.root)).toEqual([R1, R2]);
    // The kept R1 record is still found by its root, after a restart too.
    const again = new SeededVideos(dir, silentLogger);
    await again.load();
    expect(again.list().find((x) => x.video === VIDEO && x.root === R1)?.author).toBe(AUTHOR);
  });

  it('two records added at once both stay (a keep and a publish), on disk too', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'nf-nfx-seeded-'));
    dirs.push(dir);
    const s = new SeededVideos(dir, silentLogger);
    await s.load();
    const other = 'nfx:testnet:1:video-bbbb';
    await Promise.all([
      s.add({ video: VIDEO, author: AUTHOR, root: R1 }),
      s.add({ video: other, author: AUTHOR, root: R2 }),
    ]);
    expect(s.list().map((x) => x.video)).toEqual([VIDEO, other]);
    const again = new SeededVideos(dir, silentLogger);
    await again.load();
    expect(again.list().map((x) => x.video)).toEqual([VIDEO, other]);
    // A bad record is refused without stopping the next.
    await expect(s.add({ video: '', author: AUTHOR, root: R1 })).rejects.toThrow('invalid');
    await s.add({ video: VIDEO, author: AUTHOR, root: R2 });
    expect(s.list()).toHaveLength(3);
  });
});
