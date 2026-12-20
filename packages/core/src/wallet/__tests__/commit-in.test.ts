/**
 * 2026-12 review: what every receive, swap-in and mint commits through (`Spender.commitIn`) fails
 * closed. cashu-ts refuses these answers first (`requireSigDleq`, `validateReturnedSignatures`),
 * so the real-mint suites never get this far; here the second line is driven directly, with a
 * fake wallet, and must refuse with `bad-mint-response` before a single proof is stored.
 */
import { Amount, getPubKeyFromPrivKey } from '@cashu/cashu-ts';
import type { Proof } from '@cashu/cashu-ts';
import { describe, expect, it } from 'vitest';

import type { MintUrl } from '../../contracts/index.js';
import { Spender, toCashu } from '../spend.js';
import type { SpendContext } from '../spend.js';

const MINT = 'https://mint.commit-in.test' as MintUrl;
const KEYSET = '00ad268c4d1f5826';
/** A real curve point, derived at run time rather than written as a literal, for the keyset's key. */
const G = Array.from(getPubKeyFromPrivKey(new Uint8Array(32).fill(7)), (b) =>
  b.toString(16).padStart(2, '0'),
).join('');

type CommitIn = (
  w: unknown,
  mint: MintUrl,
  fresh: Proof[],
  memo: string,
  op?: string,
  inputs?: readonly Proof[],
) => Promise<number>;

function rig(): { commits: unknown[]; commitIn: CommitIn } {
  const commits: unknown[] = [];
  const store = {
    commit: (tx: unknown) => {
      commits.push(tx);
      return Promise.resolve();
    },
  };
  const spender = new Spender({ store } as unknown as SpendContext);
  const commitIn = (spender as unknown as { commitIn: CommitIn }).commitIn.bind(spender);
  return { commits, commitIn };
}

/** A keyset of another unit the mint also has (cashu-ts's `getKeyset` lookup is cross-unit). */
const USD_KEYSET = '00bb268c4d1f5826';

/**
 * A `sat` wallet whose mint does (or does not) advertise NUT-12, with one keyset of `keys` and
 * one `usd` keyset.
 */
function wallet(nut12: boolean, keys: Record<string, string>): unknown {
  return {
    unit: 'sat',
    getMintInfo: () => ({ isSupported: () => ({ supported: nut12 }) }),
    getKeyset: (id: string) => {
      if (id === USD_KEYSET) return { id: USD_KEYSET, unit: 'usd', keys };
      if (id !== KEYSET) throw new Error('unknown keyset');
      return { id: KEYSET, unit: 'sat', keys };
    },
  };
}

function proof(amount: number, o: { id?: string; dleq?: boolean } = {}): Proof {
  return toCashu({
    id: o.id ?? KEYSET,
    amount,
    secret: `secret-${String(amount)}`,
    C: G,
    ...(o.dleq === false
      ? {}
      : { dleq: { e: 'aa'.repeat(32), s: 'bb'.repeat(32), r: 'cc'.repeat(32) } }),
  });
}

describe('commitIn fails closed (2026-12 review)', () => {
  it('a NUT-12 mint: an amount its keyset has no key for (cashu-ts throws) is a refusal, not a crash', async () => {
    const { commits, commitIn } = rig();
    await expect(commitIn(wallet(true, { '1': G }), MINT, [proof(64)], 'in')).rejects.toMatchObject(
      { code: 'bad-mint-response' },
    );
    expect(commits).toEqual([]);
  });

  it('a NUT-12 mint: an unknown keyset, a missing DLEQ, a missing r or a DLEQ that does not verify is refused', async () => {
    const { commits, commitIn } = rig();
    const w = wallet(true, { '8': G });
    for (const fresh of [
      [proof(8, { id: '00ffffffffffffff' })],
      [proof(8, { dleq: false })],
      [{ ...proof(8), dleq: { e: 'aa'.repeat(32), s: 'bb'.repeat(32) } }],
      [proof(8)], // made-up e/s/r: does not verify
    ])
      await expect(commitIn(w, MINT, fresh, 'in')).rejects.toMatchObject({
        code: 'bad-mint-response',
      });
    expect(commits).toEqual([]);
  });

  it('round 2: keyset membership is checked without NUT-12 too: an unknown keyset or one of another unit is refused', async () => {
    const { commits, commitIn } = rig();
    for (const nut12 of [false, true]) {
      const w = wallet(nut12, { '8': G });
      for (const id of ['00ffffffffffffff', USD_KEYSET])
        await expect(commitIn(w, MINT, [proof(8, { id })], 'in')).rejects.toMatchObject({
          code: 'bad-mint-response',
        });
    }
    expect(commits).toEqual([]);
  });

  it('an amount that is zero or past a safe integer is refused (no NUT-12 to catch it)', async () => {
    const { commits, commitIn } = rig();
    const w = wallet(false, {});
    const huge: Proof = { ...proof(1, { dleq: false }), amount: Amount.from(2n ** 60n) };
    for (const fresh of [[proof(0, { dleq: false })], [huge]])
      await expect(commitIn(w, MINT, fresh, 'in')).rejects.toMatchObject({
        code: 'bad-mint-response',
      });
    expect(commits).toEqual([]);
  });

  it('outputs worth more than the inputs are refused; an honest answer is committed', async () => {
    const { commits, commitIn } = rig();
    const w = wallet(false, {});
    const inputs = [proof(8, { dleq: false })];
    await expect(
      commitIn(
        w,
        MINT,
        [proof(8, { dleq: false }), proof(1, { dleq: false })],
        'in',
        undefined,
        inputs,
      ),
    ).rejects.toMatchObject({ code: 'bad-mint-response' });
    expect(commits).toEqual([]);
    expect(
      await commitIn(
        w,
        MINT,
        [proof(4, { dleq: false }), proof(2, { dleq: false })],
        'in',
        undefined,
        inputs,
      ),
    ).toBe(6);
    expect(commits).toHaveLength(1);
  });
});
