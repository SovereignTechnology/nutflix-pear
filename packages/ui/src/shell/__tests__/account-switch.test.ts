/**
 * What belongs to one account leaves the screen when the signer changes. The real shell with the
 * real Wallet and Studio screens; only the adapter is the mock.
 */
import { act, createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { mocks } from '@sovit/core';
import type { NostrPubkey, SignerStatus } from '@sovit/core';
import { fire, render, type Rendered } from '../../components/testing/render.js';
import type { Route } from '../../screens/index.js';
import { Shell, type SignerFlow } from '../Shell.js';
import { createShellModel } from '../model.js';

const { MockNetworkAdapter, MINTS } = mocks;

/** `sats` absent: no wallet is open, so the host refuses every wallet call. */
interface Account {
  readonly who: NostrPubkey | null;
  readonly sats?: number;
  readonly locked?: boolean;
}
const A: Account = { who: 'a'.repeat(64) as NostrPubkey, sats: 1234 };
const A_LOCKED: Account = { who: A.who, locked: true };
const B = 'b'.repeat(64) as NostrPubkey;
const SIGNED_OUT: Account = { who: null };

let mounted: Rendered[] = [];
afterEach(() => {
  for (const r of mounted) r.unmount();
  mounted = [];
});

async function flush(rounds = 12): Promise<void> {
  await act(async () => {
    for (let i = 0; i < rounds; i++) await new Promise((r) => setTimeout(r, 0));
  });
}

interface App {
  readonly r: Rendered;
  /** The signer changes: the host swaps the wallet, then sends one status event. */
  become(next: Account): Promise<void>;
  /** A link to the Wallet that asks for an invoice at once. */
  fund(): Promise<void>;
  /** The invoices the wallet has made so far. */
  invoices(): number;
}

async function start(route: Route, first: Account): Promise<App> {
  let now = first;
  let changed: (() => void) | undefined;
  const adapter = new MockNetworkAdapter();
  adapter.me = () => Promise.resolve(now.who);
  adapter.signer = (): Promise<SignerStatus> =>
    Promise.resolve({
      kind: 'local',
      pubkey: now.who,
      locked: now.locked === true,
      supportsSignSecret: true,
    });
  const ifOpen = <T>(value: (sats: number) => T): Promise<T> =>
    now.sats === undefined
      ? Promise.reject(new Error('payments-unavailable: no wallet yet'))
      : Promise.resolve(value(now.sats));
  adapter.wallet.balances = () => ifOpen((n) => new Map([[MINTS.a, mocks.sats(n)]]));
  adapter.wallet.mints = () => ifOpen(() => [MINTS.a]);
  adapter.wallet.history = () => ifOpen(() => []);
  const ask = adapter.wallet.mintQuote.bind(adapter.wallet);
  let invoices = 0;
  adapter.wallet.mintQuote = (mint, amount) =>
    ifOpen(() => ++invoices).then(() => ask(mint, amount));
  const done = (): Promise<unknown> => Promise.resolve({});
  const signerFlow: SignerFlow = {
    info: done,
    connect: done,
    unlock: done,
    lock: done,
    signOut: done,
    onChange: (cb) => {
      changed = cb;
      return () => {
        changed = undefined;
      };
    },
  };
  const model = createShellModel(adapter, route);
  const r = render(
    createElement(Shell, {
      adapter: model.adapter,
      coordinator: model.coordinator,
      router: model.router,
      signerFlow,
    }),
  );
  mounted.push(r);
  await flush();
  return {
    r,
    become: async (next) => {
      now = next;
      expect(changed).toBeTypeOf('function');
      act(() => changed?.());
      await flush();
    },
    fund: async () => {
      const walletIntent = { action: 'fund', mint: MINTS.a, amount: 500 } as const;
      act(() => {
        model.router.navigate({ name: 'wallet' }, { walletIntent });
      });
      await flush();
    },
    invoices: () => invoices,
  };
}

const chip = (app: App): string => app.r.get('.nf-walletchip').getAttribute('aria-label') ?? '';
const page = (app: App): string => app.r.get('main.nf-shell__main').innerHTML;

describe("the header's total", () => {
  it('is the next account’s', async () => {
    const app = await start({ name: 'home' }, A);
    expect(chip(app)).toContain('1,234 sats');
    await app.become({ who: B, sats: 5 });
    expect(chip(app)).toContain('5 sats');
    expect(chip(app)).not.toContain('1,234');
  });

  it('goes when the next account has no wallet open', async () => {
    const app = await start({ name: 'home' }, A);
    expect(chip(app)).toContain('1,234 sats');
    await app.become({ who: B });
    expect(chip(app)).not.toContain('1,234');
  });
});

describe('Wallet', () => {
  it.each([
    ['Lock', A_LOCKED],
    ['Sign out', SIGNED_OUT],
    ['another account', { who: B }],
  ])('%s takes the balance off the page', async (_what, next) => {
    const app = await start({ name: 'wallet' }, A);
    expect(page(app)).toContain('Total balance: 1,234 sats');
    await app.become(next);
    expect(page(app)).not.toContain('1,234');
  });

  it('Unlock brings it back', async () => {
    const app = await start({ name: 'wallet' }, A);
    await app.become(A_LOCKED);
    await app.become(A);
    expect(page(app)).toContain('Total balance: 1,234 sats');
  });

  it('a link that asks for an invoice asks once, also when the account is unlocked after', async () => {
    const app = await start({ name: 'home' }, A);
    await app.fund();
    expect(app.invoices()).toBe(1);
    await app.become(A_LOCKED);
    await app.become(A);
    expect(app.invoices()).toBe(1);
    // Followed again, it asks again.
    await app.fund();
    expect(app.invoices()).toBe(2);
  });

  it('a link followed while the account is locked asks when it is unlocked', async () => {
    const app = await start({ name: 'home' }, A_LOCKED);
    await app.fund();
    expect(app.invoices()).toBe(0);
    await app.become(A);
    expect(app.invoices()).toBe(1);
  });
});

describe('Studio', () => {
  const titleOf = (app: App): string =>
    app.r.container.querySelector<HTMLInputElement>('input[name="title"]')?.value ?? '';

  /** Studio with a chosen file and a title typed for it. */
  async function filled(first: Account): Promise<App> {
    const app = await start({ name: 'studio', tab: 'upload' }, first);
    const input = app.r.get('input[type="file"]');
    Object.defineProperty(input, 'files', {
      value: [new File(['x'], 'clip.mp4', { type: 'video/mp4' })],
      configurable: true,
    });
    fire(input, new Event('change', { bubbles: true }));
    await flush();
    const title = app.r.get('input[name="title"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(
      title,
      'Not published yet',
    );
    fire(title, new Event('input', { bubbles: true }));
    expect(titleOf(app)).toBe('Not published yet');
    return app;
  }

  it('Sign out takes the earnings off the page', async () => {
    const app = await start({ name: 'studio', tab: 'seeder' }, A);
    expect(page(app)).toContain('earned by this seeder');
    await app.become(SIGNED_OUT);
    expect(page(app)).not.toContain('earned by this seeder');
    expect(page(app)).toContain('Sign in to use Studio');
  });

  it('a sign-in opens it', async () => {
    const app = await start({ name: 'studio' }, SIGNED_OUT);
    await app.become(A);
    expect(page(app)).not.toContain('Sign in to use Studio');
  });

  it('keeps a filled-in upload when its account is unlocked to publish it', async () => {
    const app = await filled(A_LOCKED);
    await app.become(A);
    expect(titleOf(app)).toBe('Not published yet');
  });

  it.each([
    ['Lock', A_LOCKED],
    ['Sign out', SIGNED_OUT],
    ['another account', { who: B, sats: 5 }],
  ])('%s clears it', async (_what, next) => {
    const app = await filled(A);
    await app.become(next);
    expect(titleOf(app)).toBe('');
    await app.become(A);
    expect(titleOf(app)).toBe('');
  });
});
