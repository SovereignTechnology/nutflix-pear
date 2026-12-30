/**
 * Design §3 row "IPC gate": sender frame, method allowlist, guards, raw path, flood — against a
 * `FakeHost` backed by `MockNetworkAdapter`. Plus SE-1 token swapping, the money gate, event
 * routing and the lifecycle (webContents gone, host down).
 */
import { describe, expect, it } from 'vitest';
import type { MeltQuote } from '@sovit/core';
import { mocks } from '@sovit/core';
import type { ReplyMsg } from '../../ipc/protocol.js';
import { CHANNEL, LIMITS } from '../../ipc/protocol.js';
import type { MoneyGate, MoneyRequest } from '../money-gate.js';
import { createMoneyGate, describeMoneyCall } from '../money-gate.js';
import { MAX_MELT_QUOTES, SETTINGS_ASK_ROUNDS } from '../ipc-gate.js';
import type { Harness } from './harness.js';
import { callMsg, createHarness, eventFrom, fileStat, topFrame } from './harness.js';

const { VIDEOS, MINTS } = mocks;
const VIDEO = VIDEOS[0]!;

function expectError(r: ReplyMsg, code: string): void {
  expect(r.ok).toBe(false);
  if (!r.ok) {
    expect(r.error.code).toBe(code);
    expect(r.error.message.startsWith(`${code}: `)).toBe(true);
  }
}

/** The methods of the calls the host received, in order. */
function hostCalls(h: Harness): string[] {
  return h.host.received.flatMap((m) => (m.kind === 'call' ? [m.msg.method] : []));
}

/** Every settings value the host's `settings` handler returns from now on, in order. */
function readsOf(h: Harness): unknown[] {
  const a = h.host.adapter;
  const settings = a.settings.bind(a);
  const reads: unknown[] = [];
  a.settings = async () => {
    const s = await settings();
    reads.push(s);
    return s;
  };
  return reads;
}

/** The host holds its next `updateSettings` until `release`; `atHost` once it is there. */
function holdFirstUpdate(h: Harness): { atHost: Promise<void>; release: () => void } {
  const a = h.host.adapter;
  const orig = a.updateSettings.bind(a);
  let release: () => void = () => undefined;
  const held = new Promise<void>((r) => {
    release = r;
  });
  let reached: () => void = () => undefined;
  const atHost = new Promise<void>((r) => {
    reached = r;
  });
  let first = true;
  a.updateSettings = async (patch) => {
    if (first) {
      first = false;
      reached();
      await held;
    }
    return orig(patch);
  };
  return {
    atHost,
    release: () => {
      release();
    },
  };
}

function uploadArgs(file: unknown, uploadId = 'b'.repeat(32)): unknown[] {
  return [
    {
      uploadId,
      file,
      title: 'My video',
      description: '',
      tags: [],
      kind: 21,
      mints: [MINTS.a],
      satsPerBlock: 2,
      split: { seeder: 50, creator: 50 },
    },
  ];
}

describe('IPC gate — sender check', () => {
  it('relays a call from the app window top frame and returns the host reply', async () => {
    const h = createHarness();
    const r = await h.gate.call(h.ev(), callMsg('video', [VIDEO.id]));
    expect(r.ok).toBe(true);
    if (r.ok) expect((r.result as { id: string }).id).toBe(VIDEO.id);
    expect(h.host.received).toHaveLength(1);
    expect(h.host.rejected).toHaveLength(0);
  });

  it.each([
    ['a subframe', { url: 'app://nutflix/index.html', parent: {} }],
    ['another origin', topFrame('https://evil.example/')],
    ['a file: page', topFrame('file:///home/u/index.html')],
    ['a look-alike host', topFrame('app://nutflix.evil/index.html')],
    ['a user-info trick', topFrame('app://x@nutflix/index.html')],
    ['a destroyed frame (null)', null],
  ])('refuses %s with forbidden and never reaches the host', async (_n, frame) => {
    const h = createHarness();
    for (const send of [
      () => h.gate.call(eventFrom(h.wc, frame), callMsg('me', [])),
      () =>
        h.gate.sub(eventFrom(h.wc, frame), {
          v: 1,
          op: 'sub',
          subId: 1,
          topic: { t: 'notifications' },
        }),
      () => h.gate.grant(eventFrom(h.wc, frame), { v: 1, path: '/tmp/x.mp4' }),
    ]) {
      expectError(await send(), 'forbidden');
    }
    await h.host.settled();
    expect(h.host.received).toHaveLength(0);
  });

  it('refuses a webContents main did not create for the app, and a destroyed one', async () => {
    const h = createHarness({ appWcIds: [1] });
    expectError(await h.gate.call(h.ev(h.other), callMsg('me', [])), 'forbidden');
    h.wc.destroyed = true;
    expectError(await h.gate.call(h.ev(h.wc), callMsg('me', [])), 'forbidden');
    await h.host.settled();
    expect(h.host.received).toHaveLength(0);
  });
});

describe('IPC gate — shape check', () => {
  it.each([
    ['an unknown method', callMsg('eval', ['1+1'])],
    ['an inherited name', callMsg('__proto__', [])],
    [
      'wallet.send (D3, excluded)',
      callMsg('wallet.send', [1, { p2pk: '02' + 'a'.repeat(64), mint: MINTS.a }]),
    ],
    ['wallet.receive (D3, excluded)', callMsg('wallet.receive', [{ mint: MINTS.a, proofs: [] }])],
    ['wallet.p2pkPubkey (D5, excluded)', callMsg('wallet.p2pkPubkey', [])],
    ['wallet.keyset (D5, excluded)', callMsg('wallet.keyset', [MINTS.a, 'kid'])],
    ['bad arguments', callMsg('video', ['not-hex'])],
    ['an extra argument', callMsg('me', [1])],
    ['an unknown key', { ...callMsg('me', []), extra: true }],
    ['a wrong version', { ...callMsg('me', []), v: 2 }],
    ['a non-object', 'me'],
    ['null', null],
  ])('refuses %s with invalid-argument before the host', async (_n, raw) => {
    const h = createHarness();
    expectError(await h.gate.call(h.ev(), raw), 'invalid-argument');
    await h.host.settled();
    expect(h.host.received).toHaveLength(0);
  });

  it('answers with the caller id when it is well formed, 0 otherwise', async () => {
    const h = createHarness();
    const r = await h.gate.call(h.ev(), callMsg('video', ['x'], 4242));
    expect(r.id).toBe(4242);
    expect((await h.gate.call(h.ev(), { id: -1 })).id).toBe(0);
  });

  it('refuses a duplicate id in flight', async () => {
    const h = createHarness({ stall: true });
    const first = h.gate.call(h.ev(), callMsg('me', [], 77));
    expectError(await h.gate.call(h.ev(), callMsg('me', [], 77)), 'invalid-argument');
    h.gate.hostDown();
    expectError(await first, 'backend-down');
  });
});

describe('IPC gate — SE-1 file tokens', () => {
  it('refuses a raw path in studio.upload (never a token swap, never the host)', async () => {
    const h = createHarness();
    h.files.set('/home/u/secret.key', fileStat('file'));
    expectError(
      await h.gate.call(h.ev(), callMsg('studio.upload', uploadArgs('/home/u/secret.key'))),
      'invalid-argument',
    );
    await h.host.settled();
    expect(h.host.received).toHaveLength(0);
  });

  it('refuses a well-formed but unknown token with file-token-invalid', async () => {
    const h = createHarness();
    expectError(
      await h.gate.call(h.ev(), callMsg('studio.upload', uploadArgs(`nf-file:${'c'.repeat(32)}`))),
      'file-token-invalid',
    );
    await h.host.settled();
    expect(h.host.received).toHaveLength(0);
  });

  it('swaps a granted token for {path,name,size} only on studio.upload, once', async () => {
    const h = createHarness();
    h.files.set('/home/u/Videos/clip.mp4', fileStat('file', 734_003_200));
    const g = await h.gate.grant(h.ev(), { v: 1, path: '/home/u/Videos/clip.mp4' });
    expect(g.ok).toBe(true);
    const token = g.ok ? (g.result as string) : '';
    expect(token).toMatch(/^nf-file:[0-9a-f]{32}$/);
    const r = await h.gate.call(h.ev(), callMsg('studio.upload', uploadArgs(token)));
    expect(r.ok).toBe(true);
    const call = h.host.received.find((m) => m.kind === 'call');
    expect(call?.kind === 'call' ? call.file : undefined).toEqual({
      path: '/home/u/Videos/clip.mp4',
      name: 'clip.mp4',
      size: 734_003_200,
    });
    expect(h.host.lastUpload?.path).toBe('/home/u/Videos/clip.mp4');
    // Single use.
    expectError(
      await h.gate.call(h.ev(), callMsg('studio.upload', uploadArgs(token))),
      'file-token-invalid',
    );
  });

  it('contracts v16: studio.probe asks like studio.upload (2026-12), token single-use', async () => {
    const h = createHarness();
    const seen: unknown[] = [];
    const gate = h.gate as unknown as {
      deps: { moneyGate: { confirm: (r: unknown) => Promise<boolean> } };
    };
    gate.deps.moneyGate.confirm = (r) => {
      seen.push(r);
      return Promise.resolve(false);
    };
    h.files.set('/home/u/Videos/clip.mp4', fileStat('file', 1234));
    const g = await h.gate.grant(h.ev(), { v: 1, path: '/home/u/Videos/clip.mp4' });
    const token = g.ok ? (g.result as string) : '';
    // Declined at the gate: nothing reaches the host.
    const refused = await h.gate.call(h.ev(), callMsg('studio.probe', [token]));
    expectError(refused, 'forbidden');
    expect(h.host.lastProbe).toBeUndefined();
    // The question names the file the token resolved to (F7).
    expect(seen).toEqual([
      { wc: 1, method: 'studio.probe', file: { name: 'clip.mp4', size: 1234 } },
    ]);
    // Second token, gate allows: the probe runs and the token is single use.
    gate.deps.moneyGate.confirm = () => Promise.resolve(true);
    const g2 = await h.gate.grant(h.ev(), { v: 1, path: '/home/u/Videos/clip.mp4' });
    const token2 = g2.ok ? (g2.result as string) : '';
    const r = await h.gate.call(h.ev(), callMsg('studio.probe', [token2]));
    expect(r.ok).toBe(true);
    expect(h.host.lastProbe).toEqual({
      path: '/home/u/Videos/clip.mp4',
      name: 'clip.mp4',
      size: 1234,
    });
    expectError(await h.gate.call(h.ev(), callMsg('studio.probe', [token2])), 'file-token-invalid');
    expectError(
      await h.gate.call(h.ev(), callMsg('studio.upload', uploadArgs(token2))),
      'file-token-invalid',
    );
    // A raw path is never a probe's file.
    expectError(
      await h.gate.call(h.ev(), callMsg('studio.probe', ['/home/u/Videos/clip.mp4'])),
      'invalid-argument',
    );
  });

  it('a token from another webContents is refused (and burnt)', async () => {
    const h = createHarness();
    h.files.set('/home/u/a.mp4', fileStat('file'));
    const g = await h.gate.grant(h.ev(h.wc), { v: 1, path: '/home/u/a.mp4' });
    const token = g.ok ? (g.result as string) : '';
    expectError(
      await h.gate.call(h.ev(h.other), callMsg('studio.upload', uploadArgs(token))),
      'file-token-invalid',
    );
    expectError(
      await h.gate.call(h.ev(h.wc), callMsg('studio.upload', uploadArgs(token))),
      'file-token-invalid',
    );
  });

  it('an expired token is refused', async () => {
    const h = createHarness();
    h.files.set('/home/u/a.mp4', fileStat('file'));
    const g = await h.gate.grant(h.ev(), { v: 1, path: '/home/u/a.mp4' });
    h.clock.now += 10 * 60 * 1000;
    expectError(
      await h.gate.call(h.ev(), callMsg('studio.upload', uploadArgs(g.ok ? g.result : ''))),
      'file-token-invalid',
    );
  });

  it.each([
    ['an empty path', ''],
    ['a relative path', 'Videos/clip.mp4'],
    ['a path with NUL', '/tmp/a\u0000.mp4'],
    ['a number', 42],
  ])('grant refuses %s', async (_n, path) => {
    const h = createHarness();
    expectError(await h.gate.grant(h.ev(), { v: 1, path }), 'invalid-argument');
    expect(h.tokens.count()).toBe(0);
  });

  it.each([
    ['a symlink', 'symlink'],
    ['a directory', 'dir'],
    ['a device', 'device'],
  ] as const)('grant refuses %s (lstat: regular files only)', async (_n, kind) => {
    const h = createHarness();
    h.files.set('/home/u/thing', fileStat(kind));
    expectError(await h.gate.grant(h.ev(), { v: 1, path: '/home/u/thing' }), 'unsupported-input');
    expectError(await h.gate.grant(h.ev(), { v: 1, path: '/home/u/missing' }), 'unsupported-input');
    expect(h.tokens.count()).toBe(0);
  });

  it('webContents gone: its tokens die with it', async () => {
    const h = createHarness();
    h.files.set('/home/u/a.mp4', fileStat('file'));
    await h.gate.grant(h.ev(), { v: 1, path: '/home/u/a.mp4' });
    expect(h.tokens.count(1)).toBe(1);
    h.gate.webContentsGone(1);
    expect(h.tokens.count(1)).toBe(0);
  });
});

describe('IPC gate — caps (flood)', () => {
  it(`answers rate-limited past ${String(LIMITS.inflightPerWc)} calls in flight, per webContents`, async () => {
    const h = createHarness({ stall: true });
    const inflight: Promise<ReplyMsg>[] = [];
    for (let i = 0; i < LIMITS.inflightPerWc; i++)
      inflight.push(h.gate.call(h.ev(), callMsg('me', [])));
    expectError(await h.gate.call(h.ev(), callMsg('me', [])), 'rate-limited');
    // Another webContents has its own budget.
    const theirs = h.gate.call(h.ev(h.other), callMsg('me', []));
    expect(h.gate.stats(1).calls).toBe(LIMITS.inflightPerWc);
    expect(h.gate.stats(2).calls).toBe(1);
    h.gate.hostDown();
    for (const r of await Promise.all([...inflight, theirs])) expectError(r, 'backend-down');
    expect(h.gate.stats(1).calls).toBe(0);
  });

  it(`answers rate-limited past ${String(LIMITS.subsPerWc)} subscriptions`, async () => {
    const h = createHarness();
    const acks = await Promise.all(
      Array.from({ length: LIMITS.subsPerWc }, (_x, i) =>
        h.gate.sub(h.ev(), { v: 1, op: 'sub', subId: i + 1, topic: { t: 'notifications' } }),
      ),
    );
    expect(acks.every((a) => a.ok)).toBe(true);
    expectError(
      await h.gate.sub(h.ev(), { v: 1, op: 'sub', subId: 9999, topic: { t: 'notifications' } }),
      'rate-limited',
    );
    expectError(
      await h.gate.sub(h.ev(), { v: 1, op: 'sub', subId: 1, topic: { t: 'notifications' } }),
      'invalid-argument',
    );
  });

  it('caps concurrent grants', async () => {
    const h = createHarness();
    let release: (() => void) | undefined;
    const slow = new Promise<void>((r) => {
      release = r;
    });
    const tokens = h.tokens as unknown as { deps: { lstat: (p: string) => Promise<unknown> } };
    const orig = tokens.deps.lstat;
    tokens.deps.lstat = async (p) => {
      await slow;
      return orig(p);
    };
    const pending = Array.from({ length: 4 }, () =>
      h.gate.grant(h.ev(), { v: 1, path: '/x/a.mp4' }),
    );
    expectError(await h.gate.grant(h.ev(), { v: 1, path: '/x/a.mp4' }), 'rate-limited');
    release?.();
    await Promise.all(pending);
  });
});

describe('IPC gate — money gate (Stage 2 hook)', () => {
  it.each([
    ['seeder.melt', [MINTS.a, 'lnbc1500n1ptest']],
    ['nutzap', [VIDEO.id, 21, MINTS.a]],
  ])(
    'asks before relaying %s; a refusal is forbidden and never reaches the host',
    async (method, args) => {
      const h = createHarness();
      h.money.allow = false;
      expectError(await h.gate.call(h.ev(), callMsg(method, args)), 'forbidden');
      expect(h.money.asked).toEqual([method]);
      await h.host.settled();
      expect(h.host.received).toHaveLength(0);
      h.money.allow = true;
      await h.gate.call(h.ev(), callMsg(method, args));
      expect(h.host.received.filter((m) => m.kind === 'call')).toHaveLength(1);
    },
  );

  // A melt quote names no invoice. A page (or a script in it) that quotes two and asks to pay the
  // second must not get the question the first would give, nor choose the numbers in it.
  describe('wallet.melt', () => {
    /** Shape only: the same amount, two different payments. */
    const invoice = (c: string): string => `lnbc50u1${c.repeat(80)}`;

    /** A gate whose question is recorded and answered with `allow`. */
    function asking(allow = true) {
      const h = createHarness();
      const asked: MoneyRequest[] = [];
      const gate = h.gate as unknown as {
        deps: { moneyGate: { confirm: (r: MoneyRequest) => Promise<boolean> } };
      };
      gate.deps.moneyGate.confirm = (r) => {
        asked.push(r);
        return Promise.resolve(allow);
      };
      const quote = async (c: string): Promise<MeltQuote> => {
        const r = await h.gate.call(h.ev(), callMsg('wallet.meltQuote', [MINTS.a, invoice(c)]));
        if (!r.ok) throw new Error(r.error.message);
        return r.result as MeltQuote;
      };
      const melt = (q: MeltQuote, wc = h.wc): Promise<ReplyMsg> =>
        h.gate.call(h.ev(wc), callMsg('wallet.melt', [q]));
      /** The quotes the host was asked to pay. */
      const paid = (): unknown[] =>
        h.host.received.flatMap((m) =>
          m.kind === 'call' && m.msg.method === 'wallet.melt' ? [m.msg.args[0]] : [],
        );
      return { h, asked, quote, melt, paid };
    }

    it('asks about the invoice the quote was made for; a refusal pays nothing', async () => {
      const { asked, quote, melt, paid } = asking(false);
      const [a, b] = [await quote('q'), await quote('p')];
      expectError(await melt(b), 'forbidden');
      expectError(await melt(a), 'forbidden');
      expect(asked).toMatchObject([
        { method: 'wallet.melt', args: [b], invoice: invoice('p') },
        { method: 'wallet.melt', args: [a], invoice: invoice('q') },
      ]);
      // What the user reads tells the two apart.
      const [one, two] = asked.map((r) => JSON.stringify(describeMoneyCall(r)));
      expect(one).not.toBe(two);
      expect(paid()).toEqual([]);
    });

    it('asks about, and sends on, the quote as the mint gave it, not as the page tells it', async () => {
      const { asked, quote, melt, paid } = asking();
      const q = await quote('q');
      await melt({ ...q, amount: 1, feeReserve: 0, expiry: 0 });
      expect(asked).toMatchObject([{ args: [q], invoice: invoice('q') }]);
      expect(paid()).toEqual([q]);
    });

    it('refuses a quote it did not see made, without a question', async () => {
      const { h, asked, quote, melt, paid } = asking();
      const q = await quote('q');
      expectError(await melt({ ...q, quoteId: 'other' }), 'not-found');
      // Quote ids are each mint's own.
      expectError(await melt({ ...q, mint: MINTS.b }), 'not-found');
      // A quote the mint refused was not made.
      const wallet = h.host.adapter.wallet;
      const make = wallet.meltQuote.bind(wallet);
      wallet.meltQuote = () => Promise.reject(new Error('mint-error: no route'));
      await expect(quote('p')).rejects.toThrow();
      wallet.meltQuote = make;
      expect(asked).toEqual([]);
      expect(paid()).toEqual([]);
    });

    it('the same invoice quoted twice: either quote can be paid', async () => {
      const { asked, quote, melt, paid } = asking();
      const [first, second] = [await quote('q'), await quote('q')];
      expect(second.quoteId).not.toBe(first.quoteId);
      await melt(first);
      await melt(second);
      expect(asked.map((r) => 'invoice' in r && r.invoice)).toEqual([invoice('q'), invoice('q')]);
      expect(paid()).toEqual([first, second]);
    });

    it('a quote outlives the page it was made on', async () => {
      const { h, quote, melt, paid } = asking();
      const q = await quote('q');
      h.gate.webContentsGone(1);
      await melt(q);
      await melt(q, h.other);
      expect(paid()).toEqual([q, q]);
    });

    it('remembers the newest quotes, a bounded number', async () => {
      const { quote, melt, paid } = asking();
      const quotes: MeltQuote[] = [];
      for (let i = 0; i <= MAX_MELT_QUOTES; i += 1) quotes.push(await quote('q'));
      expectError(await melt(quotes[0]!), 'not-found');
      await melt(quotes[1]!);
      await melt(quotes.at(-1)!);
      expect(paid()).toEqual([quotes[1], quotes.at(-1)]);
    });
  });

  it('a page that goes away while the confirmation is pending never reaches the host', async () => {
    const h = createHarness();
    let answer: ((ok: boolean) => void) | undefined;
    const gate = h.gate as unknown as { deps: { moneyGate: { confirm: () => Promise<boolean> } } };
    gate.deps.moneyGate.confirm = () =>
      new Promise<boolean>((r) => {
        answer = r;
      });
    const p = h.gate.call(h.ev(), callMsg('nutzap', [VIDEO.id, 21, MINTS.a]));
    await Promise.resolve();
    h.gate.webContentsGone(1);
    expectError(await p, 'session-closed');
    answer?.(true);
    await h.host.settled();
    expect(h.host.received.filter((m) => m.kind === 'call')).toHaveLength(0);
  });

  // Security review F7: a compromised renderer PROCESS can mint a token for any path it knows,
  // so main names the file it resolved — never renderer text — and a refusal uploads nothing.
  it('studio.upload asks about the file main resolved from the token; a refusal never reaches the host', async () => {
    const h = createHarness();
    const seen: unknown[] = [];
    const gate = h.gate as unknown as {
      deps: { moneyGate: { confirm: (r: unknown) => Promise<boolean> } };
    };
    gate.deps.moneyGate.confirm = (r) => {
      seen.push(r);
      return Promise.resolve(false);
    };
    h.files.set('/home/u/.ssh/id_ed25519', fileStat('file', 411));
    const g = await h.gate.grant(h.ev(), { v: 1, path: '/home/u/.ssh/id_ed25519' });
    const token = g.ok ? (g.result as string) : '';
    expectError(
      await h.gate.call(h.ev(), callMsg('studio.upload', uploadArgs(token))),
      'forbidden',
    );
    expect(seen).toEqual([
      { wc: 1, method: 'studio.upload', file: { name: 'id_ed25519', size: 411 } },
    ]);
    await h.host.settled();
    expect(h.host.received.filter((m) => m.kind === 'call')).toHaveLength(0);
  });

  // Security review F4/F8: settings that decide where sats may go are asked about. 2026-12
  // review: against the host's settings read in the change's own turn, never a copy an earlier
  // reply left. Round 2: a change that widens nothing is never asked; one that is, is asked
  // outside the turn and judged again in a new one.
  it('updateSettings is judged against the settings the host has when its turn comes', async () => {
    const h = createHarness();
    const seen: { method: string; known?: unknown }[] = [];
    const gate = h.gate as unknown as {
      deps: {
        moneyGate: { confirm: (r: { method: string; known?: unknown }) => Promise<boolean> };
      };
    };
    gate.deps.moneyGate.confirm = (r) => {
      seen.push(r);
      return Promise.resolve(true);
    };
    // A theme change widens nothing: posted unasked, after main read the settings itself.
    expect((await h.gate.call(h.ev(), callMsg('updateSettings', [{ theme: 'light' }]))).ok).toBe(
      true,
    );
    expect(seen).toHaveLength(0);
    await h.host.settled();
    expect(hostCalls(h)).toEqual(['settings', 'updateSettings']);
    // A relay change is asked, against the settings the first change left.
    const relays = [{ url: 'wss://added.example.com', read: true, write: true }];
    expect((await h.gate.call(h.ev(h.other), callMsg('updateSettings', [{ relays }]))).ok).toBe(
      true,
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]?.method).toBe('updateSettings');
    expect((seen[0]?.known as { theme?: unknown } | undefined)?.theme).toBe('light');
    await h.host.settled();
    // Read, asked outside the turn, read again in a new turn: the same question, so posted.
    expect(hostCalls(h).slice(2)).toEqual(['settings', 'settings', 'updateSettings']);
    expect((await h.host.adapter.settings()).relays).toEqual(relays);
  });

  it('a disable and an enable sent together: the enable is judged against the settings the disable left, and asked', async () => {
    const h = createHarness();
    const asked: string[] = [];
    const gate = h.gate as unknown as { deps: { moneyGate: MoneyGate } };
    gate.deps.moneyGate = createMoneyGate({
      devMocks: false,
      ask: (_wc, p) => {
        asked.push(p.detail);
        return Promise.resolve(false);
      },
    });
    const now = await h.host.adapter.settings();
    expect(now.seeding.enabled).toBe(true); // the mock's default
    const off = { seeding: { ...now.seeding, enabled: false } };
    const on = { seeding: { ...now.seeding, enabled: true } };
    // Two pages, no await between: the enable used to be judged against "on" and pass unasked.
    const [a, b] = await Promise.all([
      h.gate.call(h.ev(), callMsg('updateSettings', [off])),
      h.gate.call(h.ev(h.other), callMsg('updateSettings', [on])),
    ]);
    expect(a.ok).toBe(true);
    expectError(b, 'forbidden');
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('Seed videos');
    expect((await h.host.adapter.settings()).seeding.enabled).toBe(false);
    // The same race through seeder.setEnabled, the other switch.
    const [c, d] = await Promise.all([
      h.gate.call(h.ev(), callMsg('seeder.setEnabled', [false])),
      h.gate.call(h.ev(h.other), callMsg('seeder.setEnabled', [true])),
    ]);
    expect(c.ok).toBe(true);
    expectError(d, 'forbidden');
    expect(asked).toHaveLength(2);
    expect((await h.host.adapter.settings()).seeding.enabled).toBe(false);
  });

  it('seeder.setEnabled(true) is asked when seeding is off; a refusal never reaches the host; false is never asked', async () => {
    const h = createHarness();
    let answer = false;
    const asked: string[] = [];
    const gate = h.gate as unknown as { deps: { moneyGate: MoneyGate } };
    gate.deps.moneyGate = createMoneyGate({
      devMocks: false,
      ask: (_wc, p) => {
        asked.push(p.title);
        return Promise.resolve(answer);
      },
    });
    const sent = (): number =>
      h.host.received.filter((m) => m.kind === 'call' && m.msg.method === 'seeder.setEnabled')
        .length;
    expect((await h.gate.call(h.ev(), callMsg('seeder.setEnabled', [false]))).ok).toBe(true);
    expect(asked).toEqual([]);
    expectError(await h.gate.call(h.ev(), callMsg('seeder.setEnabled', [true])), 'forbidden');
    expect(asked).toHaveLength(1);
    await h.host.settled();
    expect(sent()).toBe(1); // only the switch-off
    answer = true;
    expect((await h.gate.call(h.ev(), callMsg('seeder.setEnabled', [true]))).ok).toBe(true);
    expect(asked).toHaveLength(2);
    expect((await h.host.adapter.settings()).seeding.enabled).toBe(true);
    // Already on: nothing to ask.
    expect((await h.gate.call(h.ev(), callMsg('seeder.setEnabled', [true]))).ok).toBe(true);
    expect(asked).toHaveLength(2);
  });

  it('settings the host could not read are never taken for empty ones: an empty relay list is asked', async () => {
    const h = createHarness();
    const asked: string[] = [];
    const gate = h.gate as unknown as { deps: { moneyGate: MoneyGate } };
    gate.deps.moneyGate = createMoneyGate({
      devMocks: false,
      ask: (_wc, p) => {
        asked.push(p.detail);
        return Promise.resolve(false);
      },
    });
    h.host.adapter.settings = () => Promise.reject(new Error('settings unreadable'));
    expectError(
      await h.gate.call(h.ev(), callMsg('updateSettings', [{ relays: [] }])),
      'forbidden',
    );
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('could not be read');
    expect(asked[0]).toContain('(none');
  });

  it('a settings change whose page goes away still holds the turn until the host answers it', async () => {
    const h = createHarness();
    const a = h.host.adapter;
    const reads = readsOf(h);
    const held = holdFirstUpdate(h);
    const one = h.gate.call(h.ev(), callMsg('updateSettings', [{ theme: 'light' }]));
    const two = h.gate.call(h.ev(h.other), callMsg('updateSettings', [{ theme: 'dark' }]));
    await held.atHost;
    h.gate.webContentsGone(1);
    expectError(await one, 'session-closed');
    await new Promise((r) => setTimeout(r, 5));
    expect(reads).toHaveLength(1); // the second waits for the host's answer to the first
    held.release();
    expect((await two).ok).toBe(true);
    expect(reads).toHaveLength(2);
    expect((reads[1] as { theme?: unknown }).theme).toBe('light');
    expect((await a.settings()).theme).toBe('dark');
  });

  it("round 2: calls go to the host under ids of main's own, so a reply left over from a page that went away answers nothing of the next one", async () => {
    const h = createHarness();
    const reads = readsOf(h);
    const held = holdFirstUpdate(h);
    const one = h.gate.call(h.ev(), callMsg('updateSettings', [{ theme: 'light' }], 500));
    await held.atHost;
    h.gate.webContentsGone(1); // the page is replaced...
    expectError(await one, 'session-closed');
    // ...and the next page in the same webContents reuses the id.
    const again = h.gate.call(h.ev(), callMsg('updateSettings', [{ theme: 'dark' }], 500));
    // The host never saw the page's id; a reply under it settles nothing.
    expect(
      h.host.received.flatMap((m) => (m.kind === 'call' ? [m.msg.id] : [])).includes(500),
    ).toBe(false);
    h.gate.fromHost({ kind: 'reply', wc: 1, msg: { v: 1, id: 500, ok: true, result: undefined } });
    await new Promise((r) => setTimeout(r, 5));
    expect(h.gate.stats(1).calls).toBe(1); // still waiting
    expect(reads).toHaveLength(1); // and the turn still belongs to the first change
    held.release();
    expect((await again).ok).toBe(true);
    expect((await h.host.adapter.settings()).theme).toBe('dark');
  });

  it('round 2: an open question in one window never holds up a switch-off in another', async () => {
    const h = createHarness();
    const asked: string[] = [];
    let answer: (ok: boolean) => void = () => undefined;
    const gate = h.gate as unknown as { deps: { moneyGate: MoneyGate } };
    gate.deps.moneyGate = createMoneyGate({
      devMocks: false,
      ask: (_wc, p) => {
        asked.push(p.detail);
        return new Promise((r) => {
          answer = r;
        });
      },
    });
    expect((await h.host.adapter.settings()).seeding.enabled).toBe(true); // the mock's default
    const relays = [{ url: 'wss://added.example.com', read: true, write: true }];
    const add = h.gate.call(h.ev(), callMsg('updateSettings', [{ relays }]));
    for (let i = 0; i < 100 && asked.length === 0; i++) await new Promise((r) => setTimeout(r, 1));
    expect(asked).toHaveLength(1); // the dialog is open...
    // ...and the other window's switch-off goes through meanwhile.
    expect((await h.gate.call(h.ev(h.other), callMsg('seeder.setEnabled', [false]))).ok).toBe(true);
    expect((await h.host.adapter.settings()).seeding.enabled).toBe(false);
    answer(true);
    expect((await add).ok).toBe(true);
    expect(asked).toHaveLength(1); // judged again: the same question, so posted
    expect((await h.host.adapter.settings()).relays).toEqual(relays);
  });

  it('round 2: settings that moved while the user was asked are judged again; a new question is asked again, a few times at most', async () => {
    const h = createHarness();
    const a = h.host.adapter;
    await a.updateSettings({ defaultMints: [MINTS.a] });
    const asked: string[] = [];
    const gate = h.gate as unknown as { deps: { moneyGate: MoneyGate } };
    gate.deps.moneyGate = createMoneyGate({
      devMocks: false,
      ask: async (_wc, p) => {
        asked.push(p.detail);
        // Another window changes the mints while this question is open.
        await a.updateSettings({ defaultMints: asked.length % 2 === 1 ? [] : [MINTS.a] });
        return true;
      },
    });
    const both = [MINTS.a, MINTS.b];
    expectError(
      await h.gate.call(h.ev(), callMsg('updateSettings', [{ defaultMints: both }])),
      'forbidden',
    );
    expect(asked).toHaveLength(SETTINGS_ASK_ROUNDS);
    expect(asked[0]).toContain('Trust this mint');
    expect(asked[1]).toContain('these 2 mints');
    expect((await a.settings()).defaultMints).not.toEqual(both);
    // Settings that stay put: asked once, then posted.
    gate.deps.moneyGate = createMoneyGate({
      devMocks: false,
      ask: (_wc, p) => {
        asked.push(p.detail);
        return Promise.resolve(true);
      },
    });
    expect(
      (await h.gate.call(h.ev(), callMsg('updateSettings', [{ defaultMints: both }]))).ok,
    ).toBe(true);
    expect(asked).toHaveLength(SETTINGS_ASK_ROUNDS + 1);
    expect((await a.settings()).defaultMints).toEqual(both);
  });

  it('round 5: consent is reused for exactly the same servers, never for the same dialog text', async () => {
    const h = createHarness();
    const a = h.host.adapter;
    // Two scoped relays that read the same in the dialog: they differ only past its 80-character clip.
    const stem = `wss://relay.example.com/${'x'.repeat(90)}`;
    const A = `${stem}/a`;
    const B = `${stem}/b`;
    const nfx = (scopedRelays: string[]): never =>
      ({
        enabled: true,
        network: 'nfx:testnet:1',
        seed: false,
        webrtc: false,
        scopedRelays,
      }) as never;
    await a.updateSettings({ nfx: nfx([B]) });
    const asked: string[] = [];
    const gate = h.gate as unknown as { deps: { moneyGate: MoneyGate } };
    gate.deps.moneyGate = createMoneyGate({
      devMocks: false,
      ask: async (_wc, p) => {
        asked.push(p.detail);
        // While the first question (about A) is open, another window swaps B for A.
        if (asked.length === 1) await a.updateSettings({ nfx: nfx([A]) });
        return true;
      },
    });
    const both = h.gate.call(h.ev(), callMsg('updateSettings', [{ nfx: nfx([A, B]) }]));
    expect((await both).ok).toBe(true);
    // Judged again, the change now adds B: the same text as the question about A, asked anyway.
    expect(asked).toHaveLength(2);
    expect(asked[1]).toBe(asked[0]);
    expect((await a.settings()).nfx?.scopedRelays).toEqual([A, B]);
  });

  it('round 2: a change the host leaves unanswered gives up the turn after its time; until it is answered, later ones are judged as if nothing were known', async () => {
    const h = createHarness({ settingsAnswerMs: 20 });
    const a = h.host.adapter;
    const asked: string[] = [];
    const gate = h.gate as unknown as { deps: { moneyGate: MoneyGate } };
    gate.deps.moneyGate = createMoneyGate({
      devMocks: false,
      ask: (_wc, p) => {
        asked.push(p.detail);
        return Promise.resolve(false);
      },
    });
    const same = (await a.settings()).relays;
    const held = holdFirstUpdate(h);
    const one = h.gate.call(h.ev(), callMsg('updateSettings', [{ theme: 'light' }]));
    await held.atHost;
    // A switch-off does not wait for the host's answer to the first.
    expect((await h.gate.call(h.ev(h.other), callMsg('seeder.setEnabled', [false]))).ok).toBe(true);
    // Meanwhile nothing is known: even the relays already set are asked about.
    expectError(
      await h.gate.call(h.ev(h.other), callMsg('updateSettings', [{ relays: same }])),
      'forbidden',
    );
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain('could not be read');
    held.release();
    expect((await one).ok).toBe(true);
    // Answered: the baseline is known again, and the same relays are no change.
    expect(
      (await h.gate.call(h.ev(h.other), callMsg('updateSettings', [{ relays: same }]))).ok,
    ).toBe(true);
    expect(asked).toHaveLength(1);
  });

  it('ADR 0013: sign-out is asked first; a refusal never reaches the host, a yes does', async () => {
    const h = createHarness();
    const seen: unknown[] = [];
    let answer = false;
    const gate = h.gate as unknown as {
      deps: { moneyGate: { confirm: (r: unknown) => Promise<boolean> } };
    };
    gate.deps.moneyGate.confirm = (r) => {
      seen.push(r);
      return Promise.resolve(answer);
    };
    expectError(await h.gate.call(h.ev(), callMsg('desktop.signer.signOut', [])), 'forbidden');
    await h.host.settled();
    expect(h.host.received.filter((m) => m.kind === 'call')).toHaveLength(0);
    answer = true;
    await h.gate.call(h.ev(), callMsg('desktop.signer.signOut', []));
    await h.host.settled();
    expect(seen).toEqual([
      { wc: 1, method: 'desktop.signer.signOut' },
      { wc: 1, method: 'desktop.signer.signOut' },
    ]);
    expect(h.host.received.filter((m) => m.kind === 'call')).toHaveLength(1);
  });

  it('never asks for anything else (a signer connect names a kind only; the prompt window asks)', async () => {
    const h = createHarness();
    await h.gate.call(h.ev(), callMsg('wallet.balances', []));
    await h.gate.call(h.ev(), callMsg('video', [VIDEO.id]));
    await h.gate.call(h.ev(), callMsg('desktop.signer.connect', [{ kind: 'local' }]));
    await h.gate.call(h.ev(), callMsg('desktop.signer.lock', []));
    expect(h.money.asked).toEqual([]);
  });
});

describe('IPC gate — subscriptions and events', () => {
  it('delivers events only to the subscribed webContents, and stops after unsub', async () => {
    const h = createHarness();
    const ack = await h.gate.sub(h.ev(), {
      v: 1,
      op: 'sub',
      subId: 5,
      topic: { t: 'notifications' },
    });
    expect(ack).toEqual({ v: 1, id: 5, ok: true, result: undefined });
    h.host.adapter.emitNotification({ type: 'nutzap-received', amount: 21 as never });
    await h.host.settled();
    expect(h.wc.sent).toHaveLength(1);
    expect(h.wc.sent[0]?.channel).toBe(CHANNEL.event);
    expect(h.wc.sent[0]?.msg.subId).toBe(5);
    expect(h.other.sent).toHaveLength(0);
    const un = await h.gate.sub(h.ev(), { v: 1, op: 'unsub', subId: 5 });
    expect(un.ok).toBe(true);
    h.host.adapter.emitNotification({ type: 'nutzap-received', amount: 21 as never });
    await h.host.settled();
    expect(h.wc.sent).toHaveLength(1);
  });

  it('drops events for a subId the gate never acknowledged, or for another webContents', () => {
    const h = createHarness();
    h.gate.fromHost({ kind: 'event', wc: 1, msg: { v: 1, subId: 99, payload: 'x' } });
    h.gate.fromHost({ kind: 'event', wc: 7, msg: { v: 1, subId: 1, payload: 'x' } });
    expect(h.wc.sent).toHaveLength(0);
  });

  it('an unknown unsub is acknowledged locally (idempotent)', async () => {
    const h = createHarness();
    expect((await h.gate.sub(h.ev(), { v: 1, op: 'unsub', subId: 3 })).ok).toBe(true);
    await h.host.settled();
    expect(h.host.received).toHaveLength(0);
  });

  it('a refused host subscription is not recorded', async () => {
    const h = createHarness();
    const r = await h.gate.sub(h.ev(), {
      v: 1,
      op: 'sub',
      subId: 8,
      topic: { t: 'session.spend', sid: 'd'.repeat(32) as never },
    });
    expectError(r, 'session-closed');
    expect(h.gate.stats(1).subs).toBe(0);
  });
});

describe('IPC gate — lifecycle', () => {
  it('webContents gone: posts wc-gone once and the host closes its sessions', async () => {
    const h = createHarness();
    const r = await h.gate.call(h.ev(), callMsg('play', [VIDEO.id]));
    expect(r.ok).toBe(true);
    expect(h.host.openSessions(1)).toHaveLength(1);
    h.gate.webContentsGone(1);
    h.gate.webContentsGone(1);
    await h.host.settled();
    expect(h.host.received.filter((m) => m.kind === 'wc-gone')).toHaveLength(1);
    expect(h.host.openSessions(1)).toHaveLength(0);
  });

  it('host down: calls in flight fail backend-down, new ones too', async () => {
    const h = createHarness({ stall: true });
    const p = h.gate.call(h.ev(), callMsg('me', []));
    h.host.running = false;
    h.gate.hostDown();
    expectError(await p, 'backend-down');
    expectError(await h.gate.call(h.ev(), callMsg('me', [])), 'backend-down');
    expectError(
      await h.gate.sub(h.ev(), { v: 1, op: 'sub', subId: 1, topic: { t: 'notifications' } }),
      'backend-down',
    );
  });

  it('errors from the host keep their code and prefix (no-seeders, no-balance, relay-down)', async () => {
    for (const failWith of ['no-seeders', 'relay-down'] as const) {
      const h = createHarness({ mock: { failWith } });
      const r = await h.gate.call(
        h.ev(),
        callMsg(
          failWith === 'no-seeders' ? 'play' : 'feed',
          failWith === 'no-seeders' ? [VIDEO.id] : [{ source: 'trending' }],
        ),
      );
      expectError(r, failWith);
    }
    const h = createHarness({ mock: { failWith: 'no-balance' } });
    expectError(await h.gate.call(h.ev(), callMsg('play', [VIDEO.id])), 'no-balance');
  });
});
