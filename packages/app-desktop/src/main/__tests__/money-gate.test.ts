/**
 * The confirm gate's pure half (security review F7, F8): what main asks before money moves, a
 * money-relevant setting changes, or a file is published — and that it fails closed.
 */
import { describe, expect, it } from 'vitest';

import { mocks } from '@sovit/core';

import type { RelayUrl } from '@sovit/core';

import {
  MAX_NUTZAP_SATS,
  bolt11AmountSats,
  createMoneyGate,
  describe as describe_,
  describeMoneyCall,
  describeProbe,
  describeSeedingSwitch,
  describeSettingsPatch,
  describeUpload,
} from '../money-gate.js';
import { DEFAULT_NFX_MESH_RELAYS, DEFAULT_NFX_STUN_SERVERS } from '../../ipc/nfx-endpoints.js';

/** A complete `Settings` value (the shape the host returns). */
const SETTINGS = {
  relays: [],
  defaultMints: [],
  seeding: { enabled: false, diskCapBytes: 0 },
  prefetchSeconds: 30,
  hoverPreview: false,
  loadRemoteImages: false,
  theme: 'system',
} as const;

const MINT = mocks.MINTS.a;
const OTHER = mocks.MINTS.b;
const VIDEO = mocks.VIDEOS[0]!.id;

describe('bolt11AmountSats (human-readable part only)', () => {
  it('reads m/u/n/p multipliers and whole BTC; sub-sat, amountless and non-invoices are null', () => {
    expect(bolt11AmountSats('lnbc1500n1pj9x7ac')).toBe(150);
    expect(bolt11AmountSats('lnbc10u1pqqqq')).toBe(1000);
    expect(bolt11AmountSats('LNBC1M1PQQQQ')).toBe(100_000);
    expect(bolt11AmountSats('lntb20m1pqqqq')).toBe(2_000_000);
    expect(bolt11AmountSats('lnbc21pqqqq')).toBe(200_000_000); // 2 BTC: the separator is the LAST '1'
    expect(bolt11AmountSats('lnbc1p1pqqqq')).toBeNull(); // 0.1 msat
    expect(bolt11AmountSats('lnbc1500n1pj9x7abc')).toBeNull(); // 'b' is not bech32
  });

  it('refuses what is not an invoice', () => {
    for (const s of [
      '',
      'lnbc',
      'lnbc1',
      'bitcoin:bc1q',
      'lnbc1500n',
      'lnbc0n1pqqqq',
      'lnbc1500x1pqqqq',
    ])
      expect(bolt11AmountSats(s), s).toBeNull();
    expect(bolt11AmountSats('lnbc1pqqqq')).toBeNull(); // no amount
  });
});

describe('describeMoneyCall', () => {
  it('seeder.melt: the amount comes from the invoice; an invoice without one is refused unasked', () => {
    expect(describeMoneyCall({ wc: 1, method: 'seeder.melt', args: [MINT, 'lnbc1pqqqq'] })).toEqual(
      {
        kind: 'refuse',
        reason: 'the invoice names no whole-sat amount',
      },
    );
    const d = describeMoneyCall({
      wc: 1,
      method: 'seeder.melt',
      args: [MINT, 'lnbc1500n1pqqqqqqqqq'],
    });
    expect(d).toMatchObject({ kind: 'ask', prompt: { confirmLabel: 'Pay 150 sats' } });
  });

  it('wallet.melt and nutzap name the amount and the mint host', () => {
    const melt = describeMoneyCall({
      wc: 1,
      method: 'wallet.melt',
      args: [{ mint: MINT, quoteId: 'q', amount: 1000, feeReserve: 4, expiry: 0, state: 'UNPAID' }],
      invoice: 'lnbc10u1pqqqqqqqqq',
    });
    expect(melt).toMatchObject({
      kind: 'ask',
      prompt: { message: 'Pay 1,000 sats from your wallet?' },
    });
    if (melt.kind === 'ask') expect(melt.prompt.detail).toContain(new URL(MINT).host);
    const zap = describeMoneyCall({ wc: 1, method: 'nutzap', args: [VIDEO, 1 as never, MINT] });
    expect(zap).toMatchObject({ kind: 'ask', prompt: { confirmLabel: 'Send 1 sat' } });
    if (zap.kind === 'ask') expect(zap.prompt.detail).toContain(new URL(MINT).host);
  });

  it('both withdrawals show the start and the end of the invoice, to compare', () => {
    const quote = {
      mint: MINT,
      quoteId: 'q',
      amount: 5000,
      feeReserve: 50,
      expiry: 0,
      state: 'UNPAID',
    } as const;
    const wallet = (invoice: string): string => {
      const d = describeMoneyCall({ wc: 1, method: 'wallet.melt', args: [quote], invoice });
      return d.kind === 'ask' ? d.prompt.detail : '';
    };
    const seeder = (invoice: string): string => {
      const d = describeMoneyCall({ wc: 1, method: 'seeder.melt', args: [MINT, invoice] });
      return d.kind === 'ask' ? d.prompt.detail : '';
    };
    const start = 'lnbc50u1pj9x7ac0qrsw2yhz';
    const long = `${start}${'q'.repeat(200)}8gf2tvdw0s3j`;
    for (const detail of [wallet, seeder]) {
      expect(detail(long)).toContain(`Invoice: ${start} … 8gf2tvdw0s3j\n`);
      expect(detail(long)).toContain('both ends must match');
      // One that differs only at its start, or only at its end, reads differently.
      expect(detail(long)).not.toBe(detail(long.replace('0qrs', '3qrs')));
      expect(detail(long)).not.toBe(detail(long.replace('0s3j', '0s3k')));
      // Short enough to show whole.
      expect(detail('lnbc50u1pqqqqqqqqq')).toContain('Invoice: lnbc50u1pqqqqqqqqq\n');
    }
    // Nothing in an invoice can add a line of its own to the question.
    expect(wallet('lnbc50u1\nMint: other')).toContain('Invoice: lnbc50u1Mint: other\n');
  });
});

describe('describeSettingsPatch (F4/F8)', () => {
  const known = { ...SETTINGS, defaultMints: [MINT] };

  it('asks only when mints are ADDED or an auto top-up is switched on or changed', () => {
    expect(describeSettingsPatch({ theme: 'light' }, known)).toEqual({ kind: 'allow' });
    expect(describeSettingsPatch({ defaultMints: [] }, known)).toEqual({ kind: 'allow' }); // removal
    expect(describeSettingsPatch({ defaultMints: [MINT] }, known)).toEqual({ kind: 'allow' });
    const add = describeSettingsPatch({ defaultMints: [MINT, OTHER] }, known);
    expect(add).toMatchObject({ kind: 'ask' });
    if (add.kind === 'ask') {
      expect(add.prompt.detail).toContain(OTHER);
      expect(add.prompt.detail).not.toContain(`• ${MINT}`);
    }
    expect(
      describeSettingsPatch({ autoTopUp: { belowSats: 0 as never, fromMint: MINT } }, known),
    ).toEqual({ kind: 'allow' }); // switching it off
    expect(
      describeSettingsPatch({ autoTopUp: { belowSats: 500 as never, fromMint: MINT } }, known),
    ).toMatchObject({ kind: 'ask' });
  });

  it('without known settings every listed mint counts as added', () => {
    expect(describeSettingsPatch({ defaultMints: [MINT] }, undefined)).toMatchObject({
      kind: 'ask',
    });
  });

  it('issue #2: changing the amount is asked; the question states the amount, the daily cap and the first-time confirm', () => {
    const on = { ...SETTINGS, autoTopUp: { belowSats: 500 as never, fromMint: MINT } };
    const raise = describeSettingsPatch(
      { autoTopUp: { belowSats: 500 as never, fromMint: MINT, amountSats: 2_000 as never } },
      on,
    );
    expect(raise).toMatchObject({ kind: 'ask' });
    if (raise.kind === 'ask') {
      expect(raise.prompt.detail).toContain('move 2,000 sats there');
      expect(raise.prompt.detail).toContain('at most 50,000 sats in any 24 hours');
      expect(raise.prompt.detail).toContain('first top-up into each mint asks you first');
    }
    // Absent = the max, and the question says so.
    const dflt = describeSettingsPatch(
      { autoTopUp: { belowSats: 700 as never, fromMint: MINT } },
      on,
    );
    if (dflt.kind === 'ask') expect(dflt.prompt.detail).toContain('move 10,000 sats there');
    expect(dflt.kind).toBe('ask');
    const same = {
      ...SETTINGS,
      autoTopUp: { belowSats: 500 as never, fromMint: MINT, amountSats: 2_000 as never },
    };
    expect(
      describeSettingsPatch(
        { autoTopUp: { belowSats: 500 as never, fromMint: MINT, amountSats: 2_000 as never } },
        same,
      ),
    ).toEqual({ kind: 'allow' });
  });

  it('an unchanged auto top-up is not asked again', () => {
    const on = { ...SETTINGS, autoTopUp: { belowSats: 500 as never, fromMint: MINT } };
    expect(
      describeSettingsPatch({ autoTopUp: { belowSats: 500 as never, fromMint: MINT } }, on),
    ).toEqual({ kind: 'allow' });
  });
});

describe('2026-12 audit additions', () => {
  it('nutzap above the hard cap is refused without asking', () => {
    const over = { wc: 1, method: 'nutzap', args: [VIDEO, MAX_NUTZAP_SATS + 1, MINT] } as const;
    expect(describeMoneyCall(over as never)).toMatchObject({ kind: 'refuse' });
    const at = { wc: 1, method: 'nutzap', args: [VIDEO, MAX_NUTZAP_SATS, MINT] } as const;
    expect(describeMoneyCall(at as never)).toMatchObject({ kind: 'ask' });
    const fractional = { wc: 1, method: 'nutzap', args: [VIDEO, 1.5, MINT] } as const;
    expect(describeMoneyCall(fractional as never)).toMatchObject({ kind: 'refuse' });
  });

  it('seeding turned on is asked; off or unchanged is not', () => {
    const off = { ...SETTINGS, seeding: { enabled: false, diskCapBytes: 0 } };
    const on = describeSettingsPatch({ seeding: { enabled: true, diskCapBytes: 0 } }, off);
    expect(on).toMatchObject({ kind: 'ask' });
    if (on.kind === 'ask') expect(on.prompt.detail).toContain('Seed videos');
    expect(
      describeSettingsPatch(
        { seeding: { enabled: false, diskCapBytes: 0 } },
        { ...off, seeding: { enabled: true, diskCapBytes: 0 } },
      ),
    ).toEqual({ kind: 'allow' });
    expect(
      describeSettingsPatch(
        { seeding: { enabled: true, diskCapBytes: 0 } },
        { ...off, seeding: { enabled: true, diskCapBytes: 0 } },
      ),
    ).toEqual({ kind: 'allow' }); // already on → no change, no ask
  });

  it('a higher disk limit for videos is asked, with both numbers, seeding on or off', () => {
    const GIB = 1024 ** 3;
    const seeding = (enabled: boolean, gib: number) => ({ enabled, diskCapBytes: gib * GIB });
    const at = (enabled: boolean, gib: number) => ({ ...SETTINGS, seeding: seeding(enabled, gib) });
    for (const on of [true, false]) {
      const raise = describeSettingsPatch({ seeding: seeding(on, 500) }, at(on, 10));
      expect(raise).toMatchObject({ kind: 'ask', prompt: { title: 'Settings' } });
      if (raise.kind === 'ask')
        expect(raise.prompt.detail).toBe(
          "Let videos take up to 500.00 GiB of this device's disk (now 10.00 GiB).",
        );
      // Confirming one number is no answer about another.
      const more = describeSettingsPatch({ seeding: seeding(on, 10_000) }, at(on, 10));
      if (raise.kind !== 'ask' || more.kind !== 'ask') throw new Error('not asked');
      expect(more.key).not.toBe(raise.key);
      // The same limit, a lower one, and seeding switched off with it: no question.
      expect(describeSettingsPatch({ seeding: seeding(on, 10) }, at(on, 10))).toEqual({
        kind: 'allow',
      });
      expect(describeSettingsPatch({ seeding: seeding(on, 1) }, at(on, 10))).toEqual({
        kind: 'allow',
      });
      expect(describeSettingsPatch({ seeding: seeding(false, 10) }, at(on, 10))).toEqual({
        kind: 'allow',
      });
    }
  });

  it('a relay-set change asks and names the hosts; an unchanged set does not', () => {
    const relay = (url: string) => ({ url: url as RelayUrl, read: true, write: true });
    const before = { ...SETTINGS, relays: [relay('wss://a.example.com')] };
    const after = describeSettingsPatch({ relays: [relay('wss://b.example.com')] }, before);
    expect(after).toMatchObject({ kind: 'ask' });
    if (after.kind === 'ask') {
      expect(after.prompt.detail).toContain('b.example.com');
      expect(after.prompt.detail).toContain('a.example.com');
    }
    expect(describeSettingsPatch({ relays: before.relays }, before)).toEqual({ kind: 'allow' });
    const flipped = describeSettingsPatch(
      { relays: [{ url: 'wss://a.example.com' as RelayUrl, read: false, write: true }] },
      before,
    );
    expect(flipped).toMatchObject({ kind: 'ask' });
  });

  it('studio.probe asks like studio.upload, naming the file', () => {
    const d = describeProbe({ name: 'take.mkv', size: 1024 });
    expect(d).toMatchObject({ kind: 'ask' });
    if (d.kind === 'ask') {
      expect(d.prompt.message).toContain('take.mkv');
      expect(d.prompt.confirmLabel).toBe('Inspect');
    }
    expect(
      describe_({ wc: 1, method: 'studio.probe', file: { name: 'take.mkv', size: 1 } }),
    ).toMatchObject({
      kind: 'ask',
    });
  });
});

describe('2026-12 review: settings judged against what is known, never against nothing', () => {
  const relay = (url: string) => ({ url: url as RelayUrl, read: true, write: true });

  it('settings that could not be read: a relay list — even an empty one, even the same one — is asked, listing it', () => {
    const empty = describeSettingsPatch({ relays: [] }, undefined);
    expect(empty).toMatchObject({ kind: 'ask' });
    if (empty.kind === 'ask') {
      expect(empty.prompt.detail).toContain('could not be read');
      expect(empty.prompt.detail).toContain('(none');
    }
    const one = describeSettingsPatch({ relays: [relay('wss://a.example.com')] }, undefined);
    expect(one).toMatchObject({ kind: 'ask' });
    if (one.kind === 'ask') expect(one.prompt.detail).toContain('a.example.com');
    // With the baseline known, the same list is no change.
    expect(
      describeSettingsPatch(
        { relays: [relay('wss://a.example.com')] },
        { ...SETTINGS, relays: [relay('wss://a.example.com')] },
      ),
    ).toEqual({ kind: 'allow' });
  });

  it('settings that could not be read: seeding on is asked; a theme change still is not', () => {
    expect(
      describeSettingsPatch({ seeding: { enabled: true, diskCapBytes: 0 } }, undefined),
    ).toMatchObject({ kind: 'ask' });
    expect(describeSettingsPatch({ theme: 'dark' }, undefined)).toEqual({ kind: 'allow' });
  });

  it('settings that could not be read: any disk limit is asked; the seeding switch names none', () => {
    const some = describeSettingsPatch(
      { seeding: { enabled: false, diskCapBytes: 1024 ** 3 } },
      undefined,
    );
    expect(some).toMatchObject({ kind: 'ask' });
    if (some.kind === 'ask') {
      expect(some.prompt.detail).toContain('up to 1.00 GiB');
      expect(some.prompt.detail).toContain('the current limit could not be read');
    }
    // `seeder.setEnabled` carries no limit, so its question cannot speak of one.
    const on = describeSeedingSwitch(true, undefined);
    expect(on).toMatchObject({ kind: 'ask' });
    if (on.kind === 'ask') expect(on.prompt.detail).not.toContain('Let videos take');
  });

  it('a question with no money in it is not titled as a wallet one', () => {
    const seed = describeSettingsPatch({ seeding: { enabled: true, diskCapBytes: 0 } }, SETTINGS);
    expect(seed).toMatchObject({ kind: 'ask', prompt: { title: 'Settings' } });
    const mint = describeSettingsPatch({ defaultMints: [MINT] }, SETTINGS);
    expect(mint).toMatchObject({ kind: 'ask', prompt: { title: 'Wallet settings' } });
  });

  it('seeder.setEnabled(true) asks the seeding question unless seeding is known to be on; false never asks', () => {
    const on = { ...SETTINGS, seeding: { enabled: true, diskCapBytes: 0 } };
    const asked = describeSeedingSwitch(true, SETTINGS);
    expect(asked).toMatchObject({ kind: 'ask' });
    if (asked.kind === 'ask') expect(asked.prompt.detail).toContain('Seed videos');
    expect(asked).toEqual(
      describeSettingsPatch({ seeding: { enabled: true, diskCapBytes: 0 } }, SETTINGS),
    );
    expect(describeSeedingSwitch(true, undefined)).toMatchObject({ kind: 'ask' });
    expect(describeSeedingSwitch(true, on)).toEqual({ kind: 'allow' });
    expect(describeSeedingSwitch(false, SETTINGS)).toEqual({ kind: 'allow' });
    expect(describeSeedingSwitch(false, undefined)).toEqual({ kind: 'allow' });
    expect(describe_({ wc: 1, method: 'seeder.setEnabled', args: [true] })).toMatchObject({
      kind: 'ask',
    });
  });

  it('--dev-mocks never skips the probe question (a real file, like an upload)', async () => {
    const asked: string[] = [];
    const gate = createMoneyGate({
      devMocks: true,
      ask: (_wc, p) => {
        asked.push(p.title);
        return Promise.resolve(false);
      },
    });
    expect(
      await gate.confirm({ wc: 1, method: 'studio.probe', file: { name: 'take.mkv', size: 1 } }),
    ).toBe(false);
    expect(asked).toHaveLength(1);
    // Settings stay mock-mode questions: skipped like money.
    expect(await gate.confirm({ wc: 1, method: 'seeder.setEnabled', args: [true] })).toBe(true);
    expect(asked).toHaveLength(1);
  });
});

describe('2026-12 review, round 2: NFX seeding and the servers NFX reaches', () => {
  const nfxOff = { enabled: false, network: 'nfx:testnet:1', scopedRelays: [] };
  /** The host's settings with `nfx` (absent: never set), and a patch that replaces `nfx`. */
  const known = (nfx?: object): never =>
    ({ ...SETTINGS, ...(nfx === undefined ? {} : { nfx }) }) as never;
  const patch = (nfx: object): never => ({ nfx }) as never;
  const detail = (d: ReturnType<typeof describeSettingsPatch>): string =>
    d.kind === 'ask' ? d.prompt.detail : '';
  const ALLOW = { kind: 'allow' };

  it('free-video seeding switched on is asked: NFX on with `seed` absent counts as on', () => {
    for (const on of [
      { ...nfxOff, enabled: true },
      { ...nfxOff, enabled: true, seed: true },
    ]) {
      for (const was of [
        known(),
        known(nfxOff),
        known({ ...nfxOff, enabled: true, seed: false }),
        undefined, // settings that could not be read
      ])
        expect(detail(describeSettingsPatch(patch(on), was))).toContain('Seed free videos');
      // Already seeding: nothing to ask.
      expect(describeSettingsPatch(patch(on), known({ ...nfxOff, enabled: true }))).toEqual(ALLOW);
    }
    // Off, or on with seeding off: never asked; the paid seeder's switch is its own question.
    expect(describeSettingsPatch(patch(nfxOff), known())).toEqual(ALLOW);
    // (Round 4: NFX switched on with WebRTC on reaches the default WebRTC servers, asked below.)
    const quiet = { ...nfxOff, enabled: true, seed: false, webrtc: false };
    expect(describeSettingsPatch(patch(quiet), known())).toEqual(ALLOW);
    expect(describeSettingsPatch(patch(nfxOff), known({ ...nfxOff, enabled: true }))).toEqual(
      ALLOW,
    );
  });

  it('a server added to any list NFX reaches is asked and named; removals and defaults are not', () => {
    const base = { ...nfxOff, enabled: true, seed: false };
    const lists = [
      ['scopedRelays', 'wss://scoped.example.com', 'beacon relay'],
      ['irohRelays', 'https://iroh.example.com/', 'iroh relay'],
      ['meshRelays', 'wss://mesh.example.com', 'signalling relay'],
      ['stunServers', 'stun.example.com:3478', 'STUN server'],
    ] as const;
    for (const [field, url, label] of lists) {
      const one = { ...base, [field]: [url] };
      const none = { ...base, [field]: [] };
      const added = detail(describeSettingsPatch(patch(one), known(base)));
      expect(added).toContain('Let NFX reach more servers');
      expect(added).toContain(`+ ${label} ${url}`);
      // The same list again, or a shorter one: no question.
      expect(describeSettingsPatch(patch(one), known(one))).toEqual(ALLOW);
      expect(describeSettingsPatch(patch(none), known(one))).toEqual(ALLOW);
      // Settings that could not be read: every listed server is named.
      const unread = detail(describeSettingsPatch(patch(one), undefined));
      expect(unread).toContain('could not be read');
      expect(unread).toContain(`= ${label} ${url}`);
    }
    // The same replacement again: nothing new is reached.
    expect(describeSettingsPatch(patch(base), known(base))).toEqual(ALLOW);
    // Both questions in one prompt, not titled as a wallet one.
    const both = describeSettingsPatch(
      patch({ ...nfxOff, enabled: true, scopedRelays: ['wss://s.example.com'] }),
      known(),
    );
    expect(both).toMatchObject({ kind: 'ask', prompt: { title: 'Settings' } });
    expect(detail(both)).toContain('Seed free videos');
    expect(detail(both)).toContain('+ beacon relay wss://s.example.com');
  });
});

describe('2026-12 review, round 4: NFX servers judged as the host reaches them', () => {
  const NET = { network: 'nfx:testnet:1', scopedRelays: [] } as const;
  const known = (nfx: object): never => ({ ...SETTINGS, nfx }) as never;
  const patch = (nfx: object): never => ({ nfx }) as never;
  const detail = (d: ReturnType<typeof describeSettingsPatch>): string =>
    d.kind === 'ask' ? d.prompt.detail : '';
  const ALLOW = { kind: 'allow' };
  const MINE = {
    ...NET,
    enabled: true,
    seed: false,
    irohRelays: ['https://iroh.mine.example/'],
    meshRelays: ['wss://mesh.mine.example'],
    stunServers: ['stun.mine.example:3478'],
  };

  it('a list left out over customised ones is the host default: each default server is asked about, by name', () => {
    const { irohRelays: _i, meshRelays: _m, stunServers: _s, ...omitted } = MINE;
    const d = describeSettingsPatch(patch(omitted), known(MINE));
    expect(d).toMatchObject({ kind: 'ask', prompt: { title: 'Settings' } });
    const text = detail(d);
    expect(text).toContain('Let NFX reach more servers');
    for (const url of DEFAULT_NFX_MESH_RELAYS) expect(text).toContain(`+ signalling relay ${url}`);
    for (const s of DEFAULT_NFX_STUN_SERVERS) expect(text).toContain(`+ STUN server ${s}`);
    // An iroh list left out is none: the iroh relay is dropped, never asked about.
    expect(text).not.toContain('iroh');
    expect(text).not.toContain('mine.example');
  });

  it('WebRTC or NFX switched on with lists that did not change: the servers it starts to reach are asked about', () => {
    const off = { ...MINE, webrtc: false };
    for (const on of [MINE, { ...MINE, webrtc: true }]) {
      const text = detail(describeSettingsPatch(patch(on), known(off)));
      expect(text).toContain('+ signalling relay wss://mesh.mine.example');
      expect(text).toContain('+ STUN server stun.mine.example:3478');
      expect(text).not.toContain('iroh relay'); // reached before as well
    }
    const nfxOn = { ...MINE, scopedRelays: ['wss://scoped.mine.example'] };
    const text = detail(describeSettingsPatch(patch(nfxOn), known({ ...nfxOn, enabled: false })));
    expect(text).toContain('+ beacon relay wss://scoped.mine.example');
    expect(text).toContain('+ iroh relay https://iroh.mine.example/');
    expect(text).toContain('+ signalling relay wss://mesh.mine.example');
    expect(text).toContain('+ STUN server stun.mine.example:3478');
  });

  it('a replacement that adds nothing is not asked', () => {
    const { meshRelays: _m, stunServers: _s, ...defaults } = MINE;
    const explicit = {
      ...defaults,
      meshRelays: [...DEFAULT_NFX_MESH_RELAYS],
      stunServers: [...DEFAULT_NFX_STUN_SERVERS],
    };
    // The defaults written out, over the defaults left out, and the other way round.
    expect(describeSettingsPatch(patch(explicit), known(defaults))).toEqual(ALLOW);
    expect(describeSettingsPatch(patch(defaults), known(explicit))).toEqual(ALLOW);
    // Fewer servers.
    expect(describeSettingsPatch(patch({ ...MINE, meshRelays: [] }), known(MINE))).toEqual(ALLOW);
    expect(describeSettingsPatch(patch({ ...MINE, irohRelays: [] }), known(MINE))).toEqual(ALLOW);
    // WebRTC on with no signalling relay: it never starts, so its STUN server is not reached.
    const silent = { ...MINE, meshRelays: [], stunServers: ['stun.new.example:3478'] };
    expect(describeSettingsPatch(patch(silent), known({ ...silent, webrtc: false }))).toEqual(
      ALLOW,
    );
    // NFX off reaches nothing, whatever its lists say.
    const offNew = {
      ...MINE,
      enabled: false,
      scopedRelays: ['wss://scoped.new.example'],
      meshRelays: ['wss://mesh.new.example'],
    };
    expect(describeSettingsPatch(patch(offNew), known(MINE))).toEqual(ALLOW);
  });
});

describe('2026-12 review, round 5: the key of a question is its full values, never its clipped text', () => {
  const NET = { network: 'nfx:testnet:1', enabled: true, seed: false, webrtc: false } as const;
  const stem = `wss://relay.example.com/${'x'.repeat(90)}`;
  const A = `${stem}/a`;
  const B = `${stem}/b`;
  const known = (scopedRelays: string[]): never =>
    ({ ...SETTINGS, nfx: { ...NET, scopedRelays } }) as never;
  const patch = (scopedRelays: string[]): never => ({ nfx: { ...NET, scopedRelays } }) as never;
  const ask = (d: ReturnType<typeof describeSettingsPatch>): { detail: string; key: string } => {
    if (d.kind !== 'ask' || d.key === undefined) throw new Error('expected a settings question');
    return { detail: d.prompt.detail, key: d.key };
  };

  it('two servers of one role that read the same past the clip get different keys', () => {
    const forA = ask(describeSettingsPatch(patch([A, B]), known([B])));
    const forB = ask(describeSettingsPatch(patch([A, B]), known([A])));
    expect(forA.detail).toBe(forB.detail); // the dialog cannot tell them apart...
    expect(forA.key).not.toBe(forB.key); // ...the key can
    expect(forA.key).toContain(A);
  });

  it('the same additions give the same key, in any order', () => {
    const C = 'wss://c.example.com';
    expect(ask(describeSettingsPatch(patch([A, B]), known([B]))).key).toBe(
      ask(describeSettingsPatch(patch([A, B]), known([B]))).key,
    );
    expect(ask(describeSettingsPatch(patch([A, C]), known([]))).key).toBe(
      ask(describeSettingsPatch(patch([C, A]), known([]))).key,
    );
  });

  it('two mints on one host read the same in the top-up line; the key tells them apart', () => {
    const top = (fromMint: string): never =>
      ({ autoTopUp: { belowSats: 500, fromMint, amountSats: 2_000 } }) as never;
    const one = ask(describeSettingsPatch(top('https://mint.example.com/one'), SETTINGS));
    const two = ask(describeSettingsPatch(top('https://mint.example.com/two'), SETTINGS));
    expect(one.detail).toBe(two.detail);
    expect(one.key).not.toBe(two.key);
  });
});

describe('describeUpload (F7)', () => {
  it('names the file main resolved, strips control and bidi-override characters, bounds the length', () => {
    const d = describeUpload({ name: 'holiday‮gpj.exe\u0007', size: 3 * 1024 * 1024 });
    expect(d).toMatchObject({ kind: 'ask', prompt: { confirmLabel: 'Publish' } });
    if (d.kind === 'ask') {
      expect(d.prompt.message).toBe('Publish “holidaygpj.exe” to the network?');
      expect(d.prompt.detail).toContain('3.0 MiB');
    }
    const long = describeUpload({ name: 'x'.repeat(500), size: 1 });
    if (long.kind === 'ask') expect(long.prompt.message.length).toBeLessThan(160);
  });
});

describe('createMoneyGate — fails closed', () => {
  const zap = { wc: 1, method: 'nutzap', args: [VIDEO, 21, MINT] } as const;
  const upload = { wc: 1, method: 'studio.upload', file: { name: 'a.mp4', size: 1 } } as const;

  it('no dialog available → every question is refused; a refusal decision is never asked', async () => {
    const asked: string[] = [];
    const gate = createMoneyGate({ devMocks: false });
    expect(await gate.confirm(zap as never)).toBe(false);
    const withAsk = createMoneyGate({
      devMocks: false,
      ask: (_wc, p) => {
        asked.push(p.title);
        return Promise.resolve(true);
      },
    });
    expect(
      await withAsk.confirm({ wc: 1, method: 'seeder.melt', args: [MINT, 'lnbc1pqqqq'] }),
    ).toBe(false);
    expect(asked).toEqual([]);
    expect(await withAsk.confirm(zap as never)).toBe(true);
    expect(
      await withAsk.confirm({ wc: 1, method: 'updateSettings', args: [{ theme: 'dark' }] }),
    ).toBe(true);
    expect(asked).toEqual(['Zap the creator']); // the theme change asked nothing
  });

  it('a throwing or non-boolean dialog is a refusal', async () => {
    const throws = createMoneyGate({ devMocks: false, ask: () => Promise.reject(new Error('x')) });
    expect(await throws.confirm(zap as never)).toBe(false);
    const weird = createMoneyGate({ devMocks: false, ask: () => Promise.resolve(1 as never) });
    expect(await weird.confirm(zap as never)).toBe(false);
  });

  it('--dev-mocks skips money and settings questions (mock sats) but never the file question', async () => {
    const asked: string[] = [];
    const gate = createMoneyGate({
      devMocks: true,
      ask: (_wc, p) => {
        asked.push(p.title);
        return Promise.resolve(false);
      },
    });
    expect(await gate.confirm(zap as never)).toBe(true);
    expect(await gate.confirm(upload as never)).toBe(false);
    expect(asked).toEqual(['Publish a video']);
  });

  it('ADR 0013: sign-out is always asked — also with --dev-mocks — and never on a missing dialog', async () => {
    const out = { wc: 1, method: 'desktop.signer.signOut' } as const;
    expect(describe_(out)).toMatchObject({ kind: 'ask', prompt: { confirmLabel: 'Sign out' } });
    const asked: string[] = [];
    const gate = createMoneyGate({
      devMocks: true,
      ask: (_wc, p) => {
        asked.push(p.title);
        return Promise.resolve(false);
      },
    });
    expect(await gate.confirm(out)).toBe(false);
    expect(asked).toEqual(['Sign out']);
    expect(await createMoneyGate({ devMocks: false }).confirm(out)).toBe(false);
  });
});

describe('round 3 (contracts v22): the amount above which a paid play asks first', () => {
  it('raising it is a money setting and is asked; lowering it, or the same amount, is not', () => {
    // Absent = the default, 10 000.
    expect(describeSettingsPatch({ confirmPlayAboveSats: 10_000 as never }, SETTINGS)).toEqual({
      kind: 'allow',
    });
    expect(describeSettingsPatch({ confirmPlayAboveSats: 0 as never }, SETTINGS)).toEqual({
      kind: 'allow',
    });
    const raise = describeSettingsPatch({ confirmPlayAboveSats: 10_001 as never }, SETTINGS);
    expect(raise).toMatchObject({
      kind: 'ask',
      prompt: { title: 'Wallet settings', message: 'Change where your wallet may send sats?' },
    });
    if (raise.kind !== 'ask') throw new Error('asked');
    expect(raise.prompt.detail).toContain('up to 10,001 sats (now 10,000 sats)');
    const set = { ...SETTINGS, confirmPlayAboveSats: 50_000 as never };
    expect(describeSettingsPatch({ confirmPlayAboveSats: 40_000 as never }, set)).toEqual({
      kind: 'allow',
    });
    expect(describeSettingsPatch({ confirmPlayAboveSats: 50_001 as never }, set)).toMatchObject({
      kind: 'ask',
    });
  });

  it('settings that could not be read count as 0: any amount above it is asked', () => {
    expect(describeSettingsPatch({ confirmPlayAboveSats: 0 as never }, undefined)).toEqual({
      kind: 'allow',
    });
    const any = describeSettingsPatch({ confirmPlayAboveSats: 1 as never }, undefined);
    if (any.kind !== 'ask') throw new Error('asked');
    expect(any.prompt.detail).toContain('the current amount could not be read');
  });

  it('--dev-mocks skips it like every money setting', async () => {
    const gate = createMoneyGate({ devMocks: true });
    expect(
      await gate.confirm({
        wc: 1,
        method: 'updateSettings',
        args: [{ confirmPlayAboveSats: 10_000_000 as never }],
        known: SETTINGS,
      }),
    ).toBe(true);
    // Not in dev mode, and nothing to ask with: refused (fail closed).
    expect(
      await createMoneyGate({ devMocks: false }).confirm({
        wc: 1,
        method: 'updateSettings',
        args: [{ confirmPlayAboveSats: 10_000_000 as never }],
        known: SETTINGS,
      }),
    ).toBe(false);
  });
});
