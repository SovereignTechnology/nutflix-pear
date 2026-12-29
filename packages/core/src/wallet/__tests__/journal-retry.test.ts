/**
 * Issue #8, fix round 2 (independent verifier, HIGH): a 429 is not a refusal. A transport that
 * retries — cashu-ts's own fetch transport does, for the endpoints a mint lists as NUT-19 cached —
 * can send a request that EXECUTES, lose its answer, and meet a rate limiter on the retry. The
 * wallet then sees `RateLimitError` although the mint spent the inputs and signed the outputs.
 * Dropping the journal entry at that point loses the outputs (the verifier's run on cdk-mintd: one
 * 64-sat proof, `send(3)`, balance 0 and nothing to recover). Kept, the entry is settled like any
 * lost answer: NUT-09 restores what the mint signed, NUT-07 decides the rest.
 *
 *   a retrying transport (a stand-in)   the first request executes and its answer is lost, the
 *                                       retry is answered 429: a send completes from NUT-09; with
 *                                       the restore down too, the entry is kept (inputs held) and a
 *                                       later settle recovers it; the same for a melt's change;
 *   cashu-ts's own fetch transport      the verifier's scenario in process: the mint advertises
 *                                       NUT-19, the first POST /v1/swap executes and its answer is
 *                                       lost, cashu-ts retries, a rate limiter answers 429 — the
 *                                       wallet loses nothing.
 *
 * Fix round 3 (verifier, INFO): `CashuMintConnections` with no `request` still fell back to that
 * retrying transport, and a CODED answer to the retry (the mint's 11001 "already spent" for the
 * inputs the first attempt had spent) dropped the journal entry: 64 sat lost. The default is now
 * `cashuRequestFn` over `fetch`, one attempt per request, so the retry never happens: the send
 * completes from NUT-09, the same network, the same mint.
 */
import {
  getPubKeyFromPrivKey,
  MintOperationError,
  NetworkError,
  RateLimitError,
  type RequestFn,
} from '@cashu/cashu-ts';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import type { CashuP2pkPubkey, MintUrl, Sats, UnixSeconds } from '../../contracts/index.js';
import { TestMint } from '../../mocks/test-mint.js';
import { PENDING_SETTLE_AFTER_S } from '../spend.js';
import { MemoryProofStore } from '../store.js';
import { CashuMintConnections, CashuWallet } from '../wallet.js';
import { cashuTsOwnTransport } from './cashu-ts-own-transport.js';

const MINT = 'https://mint.journal-retry.example' as MintUrl;
const INVOICE_20 = 'lnbc200n1testinvoice'; // 20 sat
const T0 = 1_900_000_000;

const TO = Buffer.from(getPubKeyFromPrivKey(new Uint8Array(32).fill(0x5a))).toString(
  'hex',
) as CashuP2pkPubkey;

/**
 * A transport that retries once after a lost answer, like any retrying transport: the first
 * request to a path in `lose` reaches the mint (it executes) and its answer is lost; the retry is
 * answered 429 by a rate limiter in front of the mint. `restoreDown` keeps NUT-09 unreachable.
 * A path in `refuse` is answered with that error code and does not reach the mint.
 */
function retrying(inner: RequestFn) {
  const st = {
    lose: new Map<string, number>(),
    refuse: new Map<string, number>(),
    restoreDown: false,
    onRestore: (): void => undefined,
    /** Paths whose requests do not reach the mint, and get no answer; who is told of one. */
    unreachable: new Set<string>(),
    onLost: (): Promise<void> => Promise.resolve(),
    /** A paid mint quote reads PAID also once it is issued: the answer is from before that. */
    stalePaid: false,
    rateLimited: 0,
  };
  const request: RequestFn = async <T>(args: Parameters<RequestFn>[0]): Promise<T> => {
    const path = new URL(args.endpoint).pathname;
    if (path.endsWith('/v1/restore')) st.onRestore();
    if (st.restoreDown && path.endsWith('/v1/restore')) throw new NetworkError('connect ETIMEDOUT');
    if (st.unreachable.has(path)) {
      await st.onLost();
      throw new NetworkError('connect ETIMEDOUT');
    }
    const code = st.refuse.get(path);
    if (code !== undefined) throw new MintOperationError(code, 'refused');
    const left = st.lose.get(path) ?? 0;
    if (left > 0) {
      st.lose.set(path, left - 1);
      await inner(args); // attempt 1: the mint executes it; the answer never arrives
      st.rateLimited++;
      throw new RateLimitError('429 Too Many Requests', 1000); // the retry, answered 429
    }
    const answer = await inner<T>(args);
    return st.stalePaid && path.includes('/v1/mint/quote/') ? { ...answer, state: 'PAID' } : answer;
  };
  return { st, request };
}

function rig() {
  const clock = { t: T0 };
  const mint = new TestMint({ url: MINT, seed: new Uint8Array(32).fill(0x5b), feeReserve: 4 });
  const net = retrying(mint.request);
  const store = new MemoryProofStore();
  const wallet = new CashuWallet({
    mints: new CashuMintConnections({ request: () => net.request }),
    store,
    now: () => clock.t as UnixSeconds,
  });
  return { clock, mint, net, store, wallet };
}

async function fund(w: CashuWallet, mint: TestMint, amount: number): Promise<void> {
  const q = await w.mintQuote(MINT, amount as Sats);
  mint.payQuote(q.quoteId);
  await w.pollQuote(q);
}

const swaps = (m: TestMint): number => m.calls.filter((c) => c === 'POST /v1/swap').length;

describe('fix round 2: a 429 after a retry is not a refusal (the journal keeps the entry)', () => {
  it('a send whose first swap executed and whose retry was answered 429 completes from NUT-09', async () => {
    const { mint, net, store, wallet } = rig();
    await fund(wallet, mint, 64); // one 64-sat proof
    net.st.lose.set('/v1/swap', 1);
    const set = await wallet.send(3 as Sats, { p2pk: TO, mint: MINT });
    expect(net.st.rateLimited).toBe(1);
    expect(set.proofs.reduce((a, p) => a + p.amount, 0)).toBe(3);
    expect(swaps(mint)).toBe(1); // the one that executed; no second send of the inputs
    expect(await wallet.balance(MINT)).toBe(61);
    expect(await store.pending(MINT)).toEqual([]);
    // What the wallet holds is unspent at the mint; the recipient's proofs are the mint's own.
    expect(await wallet.checkSpent({ mint: MINT, proofs: await store.proofs(MINT) })).not.toContain(
      true,
    );
  });

  it('with the restore down as well, the entry is kept (inputs held) and a later settle recovers it — nothing lost', async () => {
    const { mint, net, store, wallet } = rig();
    await fund(wallet, mint, 64);
    net.st.lose.set('/v1/swap', 1);
    net.st.restoreDown = true;
    await expect(wallet.send(3 as Sats, { p2pk: TO, mint: MINT })).rejects.toMatchObject({
      code: 'mint-error',
    });
    const [op] = await store.pending(MINT);
    expect(op?.kind).toBe('send');
    expect(await wallet.balance(MINT)).toBe(0); // held, not dropped
    net.st.restoreDown = false;
    expect(await wallet.recoverPending()).toEqual({ recovered: 1, left: 0 });
    expect(await wallet.balance(MINT)).toBe(61);
    expect(await store.pending(MINT)).toEqual([]);
    const [line] = await wallet.history({ limit: 1, mint: MINT });
    expect(line).toMatchObject({ direction: 'out', amount: 3 });
  });

  it('a melt whose first request paid and whose retry was answered 429: held, then its change restored', async () => {
    const { mint, net, store, wallet } = rig();
    await fund(wallet, mint, 64);
    const q = await wallet.meltQuote(MINT, INVOICE_20);
    net.st.lose.set('/v1/melt/bolt11', 1);
    net.st.restoreDown = true;
    await expect(wallet.melt(q)).rejects.toThrow(/outcome unknown/);
    expect((await store.pending(MINT)).map((o) => o.kind)).toEqual(['melt']);
    expect(await wallet.balance(MINT)).toBe(0);
    net.st.restoreDown = false;
    expect(await wallet.recoverPending()).toEqual({ recovered: 1, left: 0 });
    expect(await wallet.balance(MINT)).toBe(44); // 64 − 20 paid; the unused reserve came back
    // A retry of the invoice answers paid, and pays nothing twice.
    expect(await wallet.melt(q)).toMatchObject({ paid: true, change: 0 });
    expect(mint.calls.filter((c) => c === 'POST /v1/melt/bolt11')).toHaveLength(1);
  });

  it('a 429 on a request that never ran holds the inputs only until the wait is over (NUT-07 says unspent)', async () => {
    const { clock, mint, store, wallet } = rig();
    await fund(wallet, mint, 16);
    // A rate limiter refusing the only attempt: the wallet cannot tell it from the retry above.
    const refuse = { next: true };
    const w = new CashuWallet({
      mints: new CashuMintConnections({
        request: () => async (args) => {
          if (refuse.next && args.endpoint.endsWith('/v1/swap')) {
            refuse.next = false;
            throw new RateLimitError('429 Too Many Requests', 1000);
          }
          return mint.request(args);
        },
      }),
      store,
      now: () => clock.t as UnixSeconds,
    });
    await expect(w.send(4 as Sats, { p2pk: TO, mint: MINT })).rejects.toMatchObject({
      code: 'mint-error',
    });
    expect(await w.balance(MINT)).toBe(0);
    expect(swaps(mint)).toBe(0);
    clock.t += PENDING_SETTLE_AFTER_S;
    expect(await w.recoverPending()).toEqual({ recovered: 0, left: 0 });
    expect(await w.balance(MINT)).toBe(16);
    await w.send(4 as Sats, { p2pk: TO, mint: MINT });
    expect(await w.balance(MINT)).toBe(12);
  });
});

/** What cdk-mintd 0.18.1 on 3397 advertises: ttl 60, swap / mint / melt cached. */
const CDK_NUT19 = {
  ttl: 60,
  cachedEndpoints: [
    { method: 'POST', path: '/v1/swap' },
    { method: 'POST', path: '/v1/mint/bolt11' },
    { method: 'POST', path: '/v1/melt/bolt11' },
  ],
} as const;

/**
 * The network as a global `fetch`: the mint behind it. The first POST /v1/swap reaches the mint
 * (it executes) and its answer is lost (the connection drops). A later POST /v1/swap is answered
 * 429 by a rate limiter (`'429'`), or reaches the mint (`'mint'`), which answers 11001 for inputs
 * the first attempt spent.
 */
function nut19Fetch(mint: TestMint, later: '429' | 'mint') {
  const st = { swapPosts: 0 };
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const endpoint =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const raw = init?.body;
    const requestBody =
      typeof raw === 'string' ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
    const isSwap = method === 'POST' && new URL(endpoint).pathname === '/v1/swap';
    if (isSwap) st.swapPosts++;
    if (isSwap && st.swapPosts > 1 && later === '429')
      return new Response('', { status: 429, headers: { 'Retry-After': '1' } });
    if (isSwap && st.swapPosts === 1) {
      await mint.request({ endpoint, method, ...(requestBody ? { requestBody } : {}) });
      throw new TypeError('fetch failed'); // executed; the answer never arrives
    }
    try {
      const res = await mint.request({
        endpoint,
        method,
        ...(requestBody ? { requestBody } : {}),
      });
      return new Response(JSON.stringify(res), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    } catch (e) {
      if (e instanceof MintOperationError)
        return new Response(JSON.stringify({ code: e.code, detail: e.message }), { status: 400 });
      throw e;
    }
  };
  return { st, fetch };
}

describe('fix round 2: cashu-ts’s own fetch transport, a NUT-19 mint, a lost swap and a 429 on the retry', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('the verifier’s scenario in process: the wallet loses nothing', async () => {
    const mint = new TestMint({ url: MINT, seed: new Uint8Array(32).fill(0x5c), nut19: CDK_NUT19 });
    const net = nut19Fetch(mint, '429');
    vi.stubGlobal('fetch', net.fetch);
    const store = new MemoryProofStore();
    // cashu-ts's own transport (global fetch, NUT-19 retries). Until fix round 3 this was
    // `new CashuMintConnections()`, whose default it was; that default is single-attempt now (see
    // the next describe), so the transport this test is about is built explicitly.
    const wallet = new CashuWallet({ mints: cashuTsOwnTransport(), store });
    await fund(wallet, mint, 64);
    const set = await wallet.send(3 as Sats, { p2pk: TO, mint: MINT });
    expect(net.st.swapPosts).toBe(2); // cashu-ts did retry, and met the 429
    expect(set.proofs.reduce((a, p) => a + p.amount, 0)).toBe(3);
    expect(await wallet.balance(MINT)).toBe(61);
    expect(await store.pending(MINT)).toEqual([]);
  });
});

describe('fix round 3: CashuMintConnections’ default sends each request once (never cashu-ts’s retrying transport)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('no request: at a NUT-19 mint whose first swap answer is lost, exactly ONE swap attempt, and the send completes from NUT-09', async () => {
    const mint = new TestMint({ url: MINT, seed: new Uint8Array(32).fill(0x5d), nut19: CDK_NUT19 });
    // The verifier's losing variant: a retry would reach the mint and be answered 11001 (the
    // first attempt spent the inputs) — a coded answer, which drops the journal entry.
    const net = nut19Fetch(mint, 'mint');
    vi.stubGlobal('fetch', net.fetch);
    const store = new MemoryProofStore();
    const wallet = new CashuWallet({ mints: new CashuMintConnections(), store });
    await fund(wallet, mint, 64); // one 64-sat proof
    const set = await wallet.send(3 as Sats, { p2pk: TO, mint: MINT });
    await new Promise((r) => setTimeout(r, 300)); // a retry would have been sent by now
    expect(net.st.swapPosts).toBe(1);
    expect(swaps(mint)).toBe(1);
    expect(mint.calls).toContain('POST /v1/restore');
    expect(set.proofs.reduce((a, p) => a + p.amount, 0)).toBe(3);
    expect(await wallet.balance(MINT)).toBe(61);
    expect(await store.pending(MINT)).toEqual([]);
    expect(await wallet.checkSpent({ mint: MINT, proofs: await store.proofs(MINT) })).not.toContain(
      true,
    );
  });

  it('a request function that answers undefined for a mint gets the same single-attempt default', async () => {
    const mint = new TestMint({ url: MINT, seed: new Uint8Array(32).fill(0x5e), nut19: CDK_NUT19 });
    const net = nut19Fetch(mint, 'mint');
    vi.stubGlobal('fetch', net.fetch);
    const store = new MemoryProofStore();
    const wallet = new CashuWallet({
      mints: new CashuMintConnections({ request: () => undefined }),
      store,
    });
    await fund(wallet, mint, 64);
    await wallet.send(3 as Sats, { p2pk: TO, mint: MINT });
    expect(net.st.swapPosts).toBe(1);
    expect(await wallet.balance(MINT)).toBe(61);
  });
});

describe('a second attempt with the outputs of the first, whose answer never came', () => {
  // "Already spent", "pending" and cdk's "duplicate outputs": what a mint says when the first
  // attempt has run, or still does.
  for (const code of [11001, 11002, 11008])
    it(`a receive refused with ${String(code)}: the entry stays, and what the mint signed is recovered`, async () => {
      const { mint, net, store, wallet } = rig();
      const set = { mint: MINT, proofs: mint.issue(16) };
      net.st.lose.set('/v1/swap', 1);
      net.st.restoreDown = true;
      await expect(wallet.receive(set)).rejects.toMatchObject({ code: 'mint-error' });
      const first = await store.pending(MINT);
      net.st.refuse.set('/v1/swap', code);
      await expect(wallet.receive(set)).rejects.toThrow();
      expect(await store.pending(MINT)).toEqual(first);
      net.st.restoreDown = false;
      expect(await wallet.recoverPending()).toEqual({ recovered: 1, left: 0 });
      expect(await wallet.balance(MINT)).toBe(16);
    });

  // "Already issued", and what cdk-mintd says instead: "invoice already paid or pending".
  for (const code of [20002, 20006])
    it(`a top-up refused with ${String(code)}: the same`, async () => {
      const { mint, net, store, wallet } = rig();
      const q = await wallet.mintQuote(MINT, 16 as Sats);
      mint.payQuote(q.quoteId);
      net.st.lose.set('/v1/mint/bolt11', 1);
      net.st.restoreDown = true;
      net.st.stalePaid = true;
      await expect(wallet.pollQuote(q)).rejects.toMatchObject({ code: 'mint-error' });
      const first = await store.pending(MINT);
      expect(first).toHaveLength(1);
      net.st.refuse.set('/v1/mint/bolt11', code);
      await expect(wallet.pollQuote(q)).rejects.toMatchObject({ code: 'mint-error' });
      expect(await store.pending(MINT)).toEqual(first);
      net.st.restoreDown = false;
      expect(await wallet.recoverPending()).toEqual({ recovered: 1, left: 0 });
      expect(await wallet.balance(MINT)).toBe(16);
    });

  for (const kind of ['receive', 'top-up'] as const)
    it(`a ${kind} that gets no answer either: the wait begins again, for this one may still be in flight`, async () => {
      const { clock, mint, net, store, wallet } = rig();
      const set = { mint: MINT, proofs: mint.issue(16) };
      const q = await wallet.mintQuote(MINT, 16 as Sats);
      mint.payQuote(q.quoteId);
      const attempt = () => (kind === 'receive' ? wallet.receive(set) : wallet.pollQuote(q));
      net.st.unreachable.add('/v1/swap').add('/v1/mint/bolt11');
      await expect(attempt()).rejects.toMatchObject({ code: 'mint-error' });
      const [first] = await store.pending(MINT);
      clock.t += PENDING_SETTLE_AFTER_S - 10;
      const resent = clock.t;
      // It is in the journal before the request goes out: the app may stop meanwhile.
      const during: unknown[] = [];
      net.st.onLost = async () => {
        during.push(...(await store.pending(MINT)));
      };
      await expect(attempt()).rejects.toMatchObject({ code: 'mint-error' });
      expect(during).toEqual([{ ...first, resent }]);
      clock.t += 20;
      expect(await wallet.recoverPending()).toEqual({ recovered: 0, left: 1 });
      expect(await store.pending(MINT)).toEqual([{ ...first, resent }]);
      // Who asks how old it is hears of the first attempt; the settle loop knows of both.
      expect(await wallet.settleSchedule()).toEqual({
        count: 1,
        overdue: 1,
        next: resent + PENDING_SETTLE_AFTER_S,
      });
      clock.t = resent + PENDING_SETTLE_AFTER_S;
      expect(await wallet.settleSchedule()).toEqual({ count: 1, overdue: 1, next: null });
      expect(await wallet.recoverPending()).toEqual({ recovered: 0, left: 0 });
    });

  it('a third one that is refused leaves the wait of the second', async () => {
    const { clock, mint, net, store, wallet } = rig();
    const set = { mint: MINT, proofs: mint.issue(16) };
    net.st.unreachable.add('/v1/swap');
    await expect(wallet.receive(set)).rejects.toMatchObject({ code: 'mint-error' });
    clock.t += 300;
    await expect(wallet.receive(set)).rejects.toMatchObject({ code: 'mint-error' });
    const second = await store.pending(MINT);
    expect(second).toMatchObject([{ created: T0, resent: T0 + 300 }]);
    clock.t += 100;
    net.st.unreachable.clear();
    net.st.refuse.set('/v1/swap', 12002);
    await expect(wallet.receive(set)).rejects.toMatchObject({ code: 'mint-error' });
    expect(await store.pending(MINT)).toEqual(second);
    clock.t = T0 + 300 + PENDING_SETTLE_AFTER_S - 1;
    expect(await wallet.recoverPending()).toEqual({ recovered: 0, left: 1 });
    clock.t += 1;
    expect(await wallet.recoverPending()).toEqual({ recovered: 0, left: 0 });
  });

  it('a mint that hangs when asked what it signed is asked about one entry, not about each', async () => {
    const { mint, net, store, wallet } = rig();
    let late = 0;
    const real = Date.now.bind(Date);
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => real() + late);
    onTestFinished(() => {
      spy.mockRestore();
    });
    net.st.unreachable.add('/v1/swap');
    const sets = [1, 2, 4].map((amount) => ({ mint: MINT, proofs: mint.issue(amount) }));
    for (const set of sets)
      await expect(wallet.receive(set)).rejects.toMatchObject({ code: 'mint-error' });
    /** How often a settle asks, when the answers take so long, and come or do not. */
    const settle = async (...answers: readonly (readonly [number, 'comes' | 'never'])[]) => {
      let asked = 0;
      net.st.onRestore = () => {
        const [ms, answer] = answers[asked++] ?? [0, 'comes'];
        late += ms;
        if (answer === 'never') throw new NetworkError('connect ETIMEDOUT');
      };
      expect(await wallet.recoverPending()).toEqual({ recovered: 0, left: 3 });
      return asked;
    };
    expect(await settle([30_000, 'never'])).toBe(1);
    expect(await settle([6_000, 'never'], [6_000, 'never'])).toBe(2);
    expect(await settle([100, 'never'], [100, 'never'], [100, 'never'])).toBe(3);
    expect(await settle([30_000, 'comes'], [100, 'never'], [100, 'never'])).toBe(3);
    // One that was not asked about is known all the same: its receive goes on with that entry.
    net.st.onRestore = () => {
      late += 30_000;
      throw new NetworkError('connect ETIMEDOUT');
    };
    await expect(wallet.receive(sets[2]!)).rejects.toMatchObject({ code: 'mint-error' });
    expect(await store.pending(MINT)).toHaveLength(3);
  });

  it('that is refused although the first never ran: the entry goes when its wait is over', async () => {
    const { clock, mint, net, store, wallet } = rig();
    const set = { mint: MINT, proofs: mint.issue(16) };
    net.st.unreachable.add('/v1/swap');
    await expect(wallet.receive(set)).rejects.toMatchObject({ code: 'mint-error' });
    net.st.unreachable.clear();
    clock.t += 60;
    net.st.refuse.set('/v1/swap', 12002);
    await expect(wallet.receive(set)).rejects.toMatchObject({ code: 'mint-error' });
    expect(await store.pending(MINT)).toHaveLength(1);
    clock.t += PENDING_SETTLE_AFTER_S - 60;
    expect(await wallet.recoverPending()).toMatchObject({ left: 0 });
    expect(await store.pending(MINT)).toEqual([]);
    net.st.refuse.clear();
    expect(await wallet.receive(set)).toBe(16);
  });
});
