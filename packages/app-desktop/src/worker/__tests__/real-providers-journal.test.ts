/**
 * The worker's accepted-but-unflushed PAYs (ADR 0011 §12 in the desktop): the daemon's
 * append-only journal in `<storage>/payments/pending.jsonl`, an old `pending.json` migrated, an
 * unreadable journal refusing payments, and the serving cap.
 */
import { createECDH } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { CashuP2pkPubkey, MintUrl, NostrPubkey } from '@sovit/core';
import { replayJournal, silentLogger } from '@sovit/seeder';
import { afterEach, describe, expect, it } from 'vitest';

import { WORKER_MAX_PENDING_PAYS, realProviders } from '../pay/real-providers.js';
import { nodeStateFs } from './helpers/harness.js';

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

const publicKey = (): CashuP2pkPubkey =>
  createECDH('secp256k1').generateKeys('hex', 'compressed') as CashuP2pkPubkey;

async function start(
  setup?: (dir: string) => Promise<void>,
  maxPendingPays?: number,
  p2pk = publicKey(),
) {
  const root = await mkdtemp(join(tmpdir(), 'nf-worker-journal-'));
  dirs.push(root);
  const dir = join(root, 'payments');
  if (setup !== undefined) {
    nodeStateFs.mkdirp(dir);
    await setup(dir);
  }
  const p = realProviders({
    payments: {
      pubkey: p2pk.slice(2) as NostrPubkey,
      p2pk,
      mints: ['https://mint.example' as MintUrl],
    },
    dir,
    join,
    state: nodeStateFs,
    request: () => Promise.reject(new Error('no host in this test')),
    sidsFor: () => [],
    priceCeiling: () => 0 as never,
    logger: silentLogger,
    ...(maxPendingPays === undefined ? {} : { maxPendingPays }),
  });
  return { p, dir };
}

const exists = (p: string): Promise<boolean> =>
  access(p).then(
    () => true,
    () => false,
  );

describe('worker pending-PAY journal', () => {
  it('the serving cap reaches the seeder: a full queue is not accepting', async () => {
    const { p } = await start(undefined, 0);
    expect(p.accepting?.()).toBe(false);
  });

  it('starts a fresh journal (header only) and serves below the cap', async () => {
    const { p, dir } = await start();
    const text = await readFile(join(dir, 'pending.jsonl'), 'utf8');
    expect(text).toBe('{"format":"nutflix-seeder-pending-journal","v":1}\n');
    expect(p.accepting?.()).toBe(true);
    expect(WORKER_MAX_PENDING_PAYS).toBeGreaterThan(0);
  });

  it('migrates an old pending.json and removes it', async () => {
    const { dir } = await start(async (d) => {
      await writeFile(join(d, 'pending.json'), JSON.stringify({ v: 1, items: [] }), {
        mode: 0o600,
      });
    });
    expect(await exists(join(dir, 'pending.json'))).toBe(false);
    expect(await exists(join(dir, 'pending.jsonl'))).toBe(true);
  });

  it('what another account of this app was paid waits in the journal, and is not redeemed with ours', async () => {
    const current = publicKey();
    const other = publicKey();
    const creator = publicKey();
    const point = publicKey();
    const set = (lockedTo: CashuP2pkPubkey, at: string) => ({
      mint: 'https://mint.example',
      unit: 'sat',
      lockedTo,
      proofs: [{ id: '00'.repeat(8), amount: 1, secret: at, C: point }],
    });
    const accepted = (key: CashuP2pkPubkey, n: number) => ({
      peer: 'ef'.repeat(32),
      stage: 'redeem',
      msg: {
        type: 'PAY',
        range: { core: '12'.repeat(32), fromBlock: n, toBlock: n },
        carryIn: 0,
        seederProofs: set(key, `s${String(n)}`),
        creatorProofs: set(creator, `c${String(n)}`),
      },
    });
    const { p, dir } = await start(
      async (d) => {
        const lines = [
          { format: 'nutflix-seeder-pending-journal', v: 1 },
          { a: accepted(other, 1) },
          { a: accepted(current, 2) },
        ];
        await writeFile(
          join(d, 'pending.jsonl'),
          lines.map((l) => `${JSON.stringify(l)}\n`).join(''),
          {
            mode: 0o600,
          },
        );
      },
      2,
      current,
    );
    expect(p.accepting?.()).toBe(true); // the cap of 2 counts only ours
    await p.seederEngine.flush(); // no host in this test: ours stays too, now as tried
    const held = replayJournal(await readFile(join(dir, 'pending.jsonl'), 'utf8'));
    expect(held.map((x) => [x.msg.range.fromBlock, x.redeemTried])).toEqual([
      [1, undefined],
      [2, true],
    ]);
  });

  it('an unreadable journal keeps payments off rather than drop what it held', async () => {
    await expect(
      start(async (d) => {
        await writeFile(join(d, 'pending.jsonl'), 'not a journal\n{}\n', { mode: 0o600 });
      }),
    ).rejects.toThrow(/payments stay off/);
  });
});
