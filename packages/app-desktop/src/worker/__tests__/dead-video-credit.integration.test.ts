/**
 * A paid video that nobody delivers gives its download credit back once it is closed (or left for
 * another place in it). The credit is one pool for the whole app: held for good, a few such videos
 * stopped every other paid video until the app was restarted.
 */
import { randomBytes } from 'node:crypto';
import http from 'node:http';

import type { CoreKeyHex, NostrEventId, PricePolicy, Sats } from '@sovit/core';
import type { CasEntry, Logger } from '@sovit/seeder';
import { createLogger, nodeFs } from '@sovit/seeder';
import { afterEach, describe, expect, it } from 'vitest';

import type { SessionId } from '../../ipc/protocol.js';
import type { WorkerEvent } from '../../ipc/worker-protocol.js';
import { sodiumCrypto } from '../crypto.js';
import {
  createFixtureSeeder,
  devFixturePolicy,
  startDevTestnet,
  syntheticBytes,
  within,
} from '../dev/fixtures-net.js';
import { LoopbackPayHub } from '../dev/loopback-pay.js';
import type { WorkerClient } from './helpers/harness.js';
import { httpGet, sleep, startWorker, tempDir, until } from './helpers/harness.js';

const BLOCK = 65_536;
const WINDOW = 8;
const quiet: Logger = createLogger({ level: 'error', sink: () => undefined });
/** A 2-sat minimum PAY at 2 sats/block: the seeder's window is exactly the one it is given. */
const POLICY: PricePolicy = { ...devFixturePolicy(), minPaySats: 2 as Sats };
type Video = Pick<CasEntry, 'coreKey' | 'blob' | 'size'>;

const teardown: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of teardown.splice(0).reverse()) await close();
}, 60_000);

/** One honest seeder (window 8) with videos A and B, each in a core of its own, and a viewer. */
async function net(): Promise<{ worker: WorkerClient; a: Video; b: Video }> {
  const testnet = await startDevTestnet();
  teardown.push(() => testnet.destroy());
  const hub = new LoopbackPayHub();
  const dir = await tempDir('nf-dead-video-');
  teardown.push(() => dir.rm());
  const fx = await createFixtureSeeder({
    name: 's0',
    dataDir: nodeFs.join(dir.dir, 's0'),
    fs: nodeFs,
    crypto: sodiumCrypto,
    hub,
    bootstrap: testnet.bootstrap,
    logger: quiet,
    policy: POLICY,
    windowBlocks: WINDOW,
  });
  teardown.push(() => fx.close());
  const put = async (core: string, seed: number): Promise<CasEntry> => {
    const r = await fx.seeder.putBytes(syntheticBytes(12 * BLOCK, seed), {
      mime: 'video/mp4',
      core,
    });
    if (!r.ok) throw new Error(r.error.code);
    fx.seeder.setCorePolicy(r.entry.coreKey, POLICY);
    const { discoveryKey } = fx.seeder.blobs.coreByKey(r.entry.coreKey)!.core;
    fx.node.join(discoveryKey, { server: true, client: false });
    await within(fx.node.flushed(discoveryKey), 20_000, `announce ${core}`);
    return r.entry;
  };
  const a = await put('video-a', 0xa1);
  const b = await put('video-b', 0xb2);

  const wdir = await tempDir('nf-dead-video-worker-');
  teardown.push(() => wdir.rm());
  const worker = startWorker({ hub, logLevel: 'error' });
  teardown.push(() => worker.close());
  await worker.call('init', {
    v: 1,
    storage: wdir.dir,
    seeding: { enabled: false, diskCapBytes: 1024 ** 3 },
    prefetchSeconds: 600,
    dev: {
      mocks: true,
      fixtures: false,
      bootstrap: testnet.bootstrap.map((n) => ({ host: '127.0.0.1' as const, port: n.port })),
    },
  });
  await worker.event(
    (e): e is Extract<WorkerEvent, { e: 'ready' }> => e.e === 'ready',
    5_000,
    'ready',
  );
  return { worker, a, b };
}

async function open(worker: WorkerClient, v: Video): Promise<{ sid: SessionId; link: string }> {
  const sid = randomBytes(16).toString('hex') as SessionId;
  const { link } = await worker.call('play.open', {
    sid,
    videoId: 'ab'.repeat(32) as NostrEventId,
    // 64 kbit/s and 600 s of prefetch: about 73 blocks may be asked for at once.
    rendition: {
      label: '360p',
      hyper: { core: v.coreKey, blob: v.blob },
      size: v.size,
      bitrateKbps: 64,
    },
    policy: POLICY,
    prefetchSeconds: 600,
  });
  return { sid, link };
}

/** Plays `v` to its end: how many bytes came, or why none did. */
async function watch(worker: WorkerClient, v: Video, ms: number): Promise<number | string> {
  const s = await open(worker, v);
  const got = await within(httpGet(s.link), ms, 'the whole video').then(
    (r) => r.body.byteLength,
    (e: unknown) => (e as Error).message,
  );
  if (typeof got === 'number') {
    const credit = worker.host.internals.credit!;
    await worker.host.internals.payer!.flush();
    await until(
      () => credit.size === 0,
      (cb) => credit.onAvailable(cb),
      20_000,
      'every block paid',
    );
  }
  await worker.call('play.close', { sid: s.sid });
  return got;
}

describe('the download credit of a paid video nobody delivers', () => {
  it('control: two videos of one seeder play one after the other', async () => {
    const { worker, a, b } = await net();
    expect(await watch(worker, a, 60_000)).toBe(a.size);
    expect(await watch(worker, b, 60_000)).toBe(b.size);
    expect(worker.host.internals.credit!.size).toBe(0);
  }, 180_000);

  it('is given back when the video is closed, and the next video plays', async () => {
    const { worker, a, b } = await net();
    const credit = worker.host.internals.credit!;
    // The seeder of A stays connected afterwards: a video's topic is never left.
    expect(await watch(worker, a, 60_000)).toBe(a.size);
    expect(credit.limit).toBe(WINDOW);

    // A manifest whose core nobody has (its author never seeded it, or its seeders are gone).
    const dead: Video = {
      coreKey: randomBytes(32).toString('hex') as CoreKeyHex,
      blob: { byteOffset: 0, blockOffset: 0, blockLength: 64, byteLength: 64 * BLOCK },
      size: 64 * BLOCK,
    };
    for (const how of ['the viewer leaves it', 'it is closed'] as const) {
      const s = await open(worker, dead);
      const req = http.get(s.link, { agent: false }, (res) => res.resume());
      req.on('error', () => undefined);
      for (let i = 0; i < 200 && credit.size < credit.limit; i++) await sleep(50);
      expect(credit.size, 'units the dead video holds while it is watched').toBe(WINDOW);
      if (how === 'the viewer leaves it') {
        req.destroy();
        await until(
          () => credit.size === 0,
          (cb) => credit.onAvailable(cb),
          20_000,
          'the units once nobody reads it',
        );
      }
      await worker.call('play.close', { sid: s.sid });
      expect(credit.size, `units it still holds once ${how}`).toBe(0);
      req.destroy();
    }
    expect(await watch(worker, b, 60_000), 'the next video').toBe(b.size);
  }, 180_000);
});
