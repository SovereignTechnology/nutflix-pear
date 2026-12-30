/**
 * A NIP-60 wallet is shared with the user's other apps, so its mint list is not this app's: it may
 * hold an `http://` mint, or more mints than a pay/1 HELLO can name. The whole host (`createHost`)
 * opens such a wallet here. The media worker starts all the same, with the mints it can use, and a
 * play whose only sats are at one of the others is refused before anything opens.
 */
import { randomUUID } from 'node:crypto';

import type { MintUrl, Sats, VideoManifest } from '@sovit/core';
import { mocks, nostr, payProtocol, signer as signerMod } from '@sovit/core';
import { afterEach, describe, expect, it } from 'vitest';

import type { IpcError } from '../../ipc/errors.js';
import type { WorkerInit } from '../../ipc/worker-protocol.js';
import { SignerIdentity } from '../identity.js';
import { memoryLogger } from '../log.js';
import { MoneyPlane, streamingMints } from '../money.js';
import { seedVideos } from './support/catalog.js';
import { coreTestKit } from './support/core-helpers.js';
import type { Rig } from './support/rig.js';
import { RELAY_A, rig } from './support/rig.js';

const kit = await coreTestKit();

const MAX = payProtocol.MAX_HELLO_MINTS;
const PLAIN = 'http://mint.plain.test' as MintUrl;
/** The `i`-th https mint of a wallet that lists many. */
const mint = (i: number): MintUrl => `https://mint-${String(i)}.many.test` as MintUrl;
const many = (n: number): MintUrl[] => Array.from({ length: n }, (_, i) => mint(i));

let r: Rig | undefined;
afterEach(async () => {
  await r?.close();
  r = undefined;
});

/** A host whose user already has a wallet that lists `mints` (another app wrote the event). */
async function hostWith(mints: readonly MintUrl[]): Promise<Rig> {
  const servers = new Map(
    mints.map((url, i) => [
      url,
      new mocks.TestMint({ url, seed: new Uint8Array(32).fill(0x70 + (i % 0x40)) }),
    ]),
  );
  const mintRequest = (m: MintUrl) => servers.get(m)?.request;
  const { signer } = await signerMod.LocalSigner.create({
    passphrase: Buffer.from(randomUUID()),
    cost: signerMod.minimumCost(),
  });
  const pool = new nostr.FakeRelayPool();
  const first = await MoneyPlane.open({
    signer,
    pool,
    relays: () => [{ url: RELAY_A, read: true, write: true }],
    defaultMints: () => mints,
    log: memoryLogger('warn'),
    mintRequest,
    createWallet: true,
    journalDir: null,
    tailDir: null,
  });
  first.close();
  const rr = await rig({ pool, identity: new SignerIdentity(signer), mintRequest });
  r = rr;
  return Object.assign(rr, {
    fund: async (m: MintUrl, sats: number): Promise<void> => {
      const q = await rr.host.adapter.wallet.mintQuote(m, sats as Sats);
      servers.get(m)!.payQuote(q.quoteId);
      await rr.host.adapter.wallet.pollQuote(q);
    },
  });
}

const fund = (rr: Rig, m: MintUrl, sats: number): Promise<void> =>
  (rr as Rig & { fund: (m: MintUrl, sats: number) => Promise<void> }).fund(m, sats);

/** A video paid at `mints`. */
async function videoAt(rr: Rig, mints: readonly MintUrl[]): Promise<VideoManifest> {
  const base = mocks.VIDEOS[0]!;
  const [v] = await seedVideos(kit, rr.pool, new kit.TestSigner(), [
    { ...base, price: { ...base.price, mints } },
  ]);
  return v!.video;
}

const started = (rr: Rig): WorkerInit => rr.worker().calls('init')[0] as WorkerInit;

const refusal = (p: Promise<unknown>): Promise<IpcError | string> =>
  p.then(
    () => 'opened',
    (e: unknown) => e as IpcError,
  );

describe('streamingMints', () => {
  it('leaves a list that fits as it is, in its order', () => {
    expect(streamingMints(many(MAX), [mint(3)])).toEqual(many(MAX));
    expect(streamingMints([], [])).toEqual([]);
  });

  it('leaves out what the worker does not take: http, a query, a user name', () => {
    const odd = [
      PLAIN,
      'https://mint.example/v1?key=1',
      'https://me@mint.example',
      'https://mint.example/',
    ] as MintUrl[];
    expect(streamingMints([...odd, mint(1)], odd)).toEqual([mint(1)]);
  });

  it('with more than a HELLO can name, those listed in Settings come first', () => {
    const last = mint(MAX + 3);
    const got = streamingMints(many(MAX + 4), [last]);
    expect(got).toEqual([...many(MAX - 1), last]);
    // Settings may list too many as well.
    expect(streamingMints(many(MAX + 4), many(MAX + 4))).toEqual(many(MAX));
  });
});

describe('a wallet that lists mints streaming payments cannot use', () => {
  it('an http mint and too many: the worker starts, with the first it can use', async () => {
    const all = [PLAIN, ...many(MAX + 2)];
    const rr = await hostWith(all);
    await rr.ready();
    expect(started(rr).payments?.mints).toEqual(many(MAX));
    const told = rr.log.lines.find((l) => l.msg.startsWith('streaming payments leave out'));
    expect(told).toMatchObject({ mints: all.length, leftOut: 3 });
  }, 30_000);

  it('only an http mint: the worker starts without payments', async () => {
    const rr = await hostWith([PLAIN]);
    await rr.ready();
    expect(started(rr).payments).toBeUndefined();
    // Whole: the log blanks what reads like a recovery phrase, ordinary words included.
    expect(rr.log.lines.map((l) => l.msg)).toContain(
      'no mint for streaming payments: they stay off until one is added in Settings and the app is restarted',
    );
  }, 30_000);

  it('sats at a mint left out: they stay in the wallet, and a play there says why it stops', async () => {
    const left = mint(MAX + 1);
    const rr = await hostWith(many(MAX + 2));
    await rr.ready();
    const { adapter } = rr.host;
    await fund(rr, left, 5_000);
    expect(await adapter.wallet.balance(left)).toBe(5_000);

    const only = await videoAt(rr, [left]);
    const no = (await refusal(adapter.play(only.id))) as IpcError;
    expect(no.code).toBe('payments-unavailable');
    expect(no.message).toContain(left);
    expect(no.message).toContain('Settings');

    // It also takes a mint in use, but there is nothing in it yet: the same answer.
    const both = await videoAt(rr, [mint(0), left]);
    expect(await refusal(adapter.play(both.id))).toMatchObject({ code: 'payments-unavailable' });
    expect(rr.worker().calls('play.open')).toEqual([]);

    // Sats where the worker pays: it opens.
    await fund(rr, mint(0), 5_000);
    expect(await refusal(adapter.play(both.id))).toBe('opened');
    expect(rr.worker().calls('play.open')).toHaveLength(1);

    // Listed in Settings now, it comes before the wallet's others: a restart is all it takes.
    await adapter.updateSettings({ defaultMints: [left] });
    expect(((await refusal(adapter.play(only.id))) as IpcError).message).toContain('restarted');

    // With too many in Settings a restart changes nothing: all but as many as it pays at have to
    // go. One less is not enough here, and the answer does not say so.
    const advice = `no more than ${String(MAX)} there, this one among them`;
    for (const defaultMints of [many(MAX + 2), many(MAX + 2).slice(1)]) {
      await adapter.updateSettings({ defaultMints });
      const full = (await refusal(adapter.play(only.id))) as IpcError;
      expect(full.code).toBe('payments-unavailable');
      expect(full.message).toContain(advice);
      expect(full.message).not.toContain('restarted');
    }
    await adapter.updateSettings({ defaultMints: many(MAX + 2).slice(2) });
    expect(((await refusal(adapter.play(only.id))) as IpcError).message).toContain('restarted');

    // Settings is full without it: adding it is not enough either.
    await adapter.updateSettings({ defaultMints: many(MAX) });
    expect(((await refusal(adapter.play(only.id))) as IpcError).message).toContain(
      `Add this one there, and leave no more than ${String(MAX)} in all`,
    );

    // Nothing anywhere stays what it was.
    const none = await videoAt(rr, [mint(1), mint(MAX)]);
    expect(await refusal(adapter.play(none.id))).toMatchObject({
      code: 'no-balance',
      message: `no-balance: no balance at ${mint(1)}`,
    });
  }, 60_000);

  it('sats at a mint whose address this app does not take: Settings is no way out', async () => {
    // A video may name it, and another app may keep sats there.
    const odd = 'https://mint.dot.test.' as MintUrl;
    const rr = await hostWith([mint(0), odd]);
    await rr.ready();
    expect(started(rr).payments?.mints).toEqual([mint(0)]);
    await fund(rr, odd, 5_000);
    const v = await videoAt(rr, [odd]);
    expect(v.price.mints).toEqual([odd]);
    const no = (await refusal(rr.host.adapter.play(v.id))) as IpcError;
    expect(no.code).toBe('payments-unavailable');
    expect(no.message).toContain(odd);
    expect(no.message).toContain('does not take such an address');
    expect(no.message).not.toMatch(/Settings|restart/);
  }, 60_000);
});
