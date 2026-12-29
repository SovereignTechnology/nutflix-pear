/**
 * The confirm gate (design §3 "Stage 2 hook"; security review F7, F8): main asks the USER — with
 * a native dialog, outside the renderer's reach — before relaying a call that
 *
 *   - moves sats out: `wallet.melt`, `seeder.melt`, `nutzap` (`MONEY_METHODS`; a nutzap is also
 *     capped at `MAX_NUTZAP_SATS` — a compromised renderer does not get to ask for absurd amounts).
 *     A withdrawal names the invoice it pays: a melt quote carries none, so the IPC gate remembers
 *     which invoice each was made for;
 *   - widens where money may go: an `updateSettings` patch that adds trusted mints, turns an
 *     auto top-up on (F4/F8), raises the amount a paid play may cost without asking
 *     (`confirmPlayAboveSats`, contracts v22), enables seeding (the paid seeder, or free videos
 *     over NFX), raises the disk space videos may take, changes the relays the app talks to, or
 *     has NFX reach a server it did not; and
 *     `seeder.setEnabled(true)`, the other way to switch seeding on. Each is judged against the
 *     host's CURRENT settings,
 *     which the IPC gate reads under its settings turn (`ipc-gate.ts`); settings it could not
 *     read are never taken for empty ones;
 *   - reads a file: `studio.probe`, naming it the way `studio.upload` does (F7 — a compromised
 *     renderer PROCESS can mint a token for any path it knows, so ffprobe is not run unasked);
 *   - publishes a file: `studio.upload`, naming the file main resolved from the SE-1 token (F7 —
 *     a compromised renderer PROCESS can mint a token for any path it knows);
 *   - signs out (`desktop.signer.signOut`, ADR 0013): it forgets the keychain's secrets.
 *
 * What the dialog says comes from the call's GUARDED arguments and from main's own state, never
 * from renderer-provided prose. `describe*` are pure and unit-tested; `createMoneyGate` wires them
 * to an injected `ask` (Electron's `dialog.showMessageBox` in main, a fake in tests).
 *
 * `--dev-mocks` (mock sats only) skips the money and settings questions, never the file ones
 * (`studio.upload`, `studio.probe`) or sign-out.
 */
import type { Method, MethodTable } from '../ipc/protocol.js';
import { DEFAULT_PLAY_CONFIRM_ABOVE_SATS, LIMITS } from '../ipc/protocol.js';
import { nfxEndpoints } from '../ipc/nfx-endpoints.js';

export const MONEY_METHODS = ['wallet.melt', 'seeder.melt', 'nutzap'] as const;

/**
 * A nutzap is a tip, not a settlement: no single zap may ask for more than this, no matter
 * what the renderer puts in the dialog. 100_000 sats ≈ 0.001 BTC.
 */
export const MAX_NUTZAP_SATS = 100_000;
export type MoneyMethod = (typeof MONEY_METHODS)[number];

export function isMoneyMethod(m: Method): m is MoneyMethod {
  return (MONEY_METHODS as readonly string[]).includes(m);
}

export type MoneyRequest = {
  [M in MoneyMethod]: {
    readonly wc: number;
    readonly method: M;
    readonly args: MethodTable[M][0];
  } & (M extends 'wallet.melt'
    ? {
        /** The invoice the quote was made for, as main saw it (`IpcGate`), never from the page. */
        readonly invoice: string;
      }
    : unknown);
}[MoneyMethod];

type SettingsPatch = MethodTable['updateSettings'][0][0];
type SettingsValue = MethodTable['settings'][1];

/** Everything the gate may be asked about. */
export type ConfirmRequest =
  | MoneyRequest
  | {
      readonly wc: number;
      readonly method: 'updateSettings';
      readonly args: MethodTable['updateSettings'][0];
      /** The host's settings, read just before (`undefined`: they could not be read). */
      readonly known?: SettingsValue | undefined;
    }
  /** 2026-12 review: seeding switched on directly is asked like the same settings patch. */
  | {
      readonly wc: number;
      readonly method: 'seeder.setEnabled';
      readonly args: MethodTable['seeder.setEnabled'][0];
      readonly known?: SettingsValue | undefined;
    }
  | {
      readonly wc: number;
      readonly method: 'studio.upload';
      readonly file: { readonly name: string; readonly size: number };
    }
  /** F7, widened (2026-12): probing runs ffprobe on the file; same rule as publishing it. */
  | {
      readonly wc: number;
      readonly method: 'studio.probe';
      readonly file: { readonly name: string; readonly size: number };
    }
  /** ADR 0013: signing out forgets the signer and what the OS keychain holds for it. */
  | { readonly wc: number; readonly method: 'desktop.signer.signOut' };

export interface ConfirmPrompt {
  readonly title: string;
  readonly message: string;
  readonly detail: string;
  /** The label of the button that says yes; the default button is always Cancel. */
  readonly confirmLabel: string;
}

export type GateDecision =
  | { readonly kind: 'allow' }
  | { readonly kind: 'refuse'; readonly reason: string }
  | {
      readonly kind: 'ask';
      readonly prompt: ConfirmPrompt;
      /**
       * Review round 5 (pear #196): exactly what a settings question asks the user to allow,
       * built from the full values in order-free form, never from the dialog's clipped text. A
       * confirmed settings change is posted without a new question only while its key is the
       * same (`ipc-gate.ts`); a question without one is always asked again.
       */
      readonly key?: string;
    };

export interface MoneyGate {
  /** `true` = relay the call; `false` = answer `forbidden`. Must never throw. */
  confirm(req: ConfirmRequest): Promise<boolean>;
}

const ALLOW: GateDecision = { kind: 'allow' };

function sats(n: number): string {
  return `${n.toLocaleString('en-US')} ${n === 1 ? 'sat' : 'sats'}`;
}

function host(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url.slice(0, 64);
  }
}

function bytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GiB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MiB`;
  if (n >= 1024) return `${(n / 1024).toFixed(0)} KiB`;
  return `${String(n)} bytes`;
}

/** Shorten an untrusted string for a dialog line (no control characters, bounded). */
export function clip(s: string, max = 80): string {
  // eslint-disable-next-line no-control-regex -- stripping control characters is the point
  const clean = s.replace(/[\u0000-\u001f\u007f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, '');
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

const BOLT11_HRP = /^ln(?:bc|tb|bcrt|sb|tbs)(\d+)?([munp])?1[02-9ac-hj-np-z]+$/;

/**
 * The amount a BOLT11 invoice asks for, in whole sats, read from its human-readable part (a
 * parse, not cryptography — the signature is the mint's to check). `null` for an invoice with no
 * amount, a sub-sat amount, or anything that is not an invoice.
 */
export function bolt11AmountSats(invoice: string): number | null {
  const m = BOLT11_HRP.exec(invoice.trim().toLowerCase());
  if (m?.[1] === undefined) return null;
  const n = Number(m[1]);
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  // Multipliers of 1 BTC = 100 000 000 sat: m = 1e-3, u = 1e-6, n = 1e-9, p = 1e-12.
  const msatPer: Record<string, number> = { m: 100_000_000, u: 100_000, n: 100, p: 0.1 };
  const msat = m[2] === undefined ? n * 100_000_000_000 : n * (msatPer[m[2]] ?? 0);
  if (!Number.isSafeInteger(msat) || msat % 1000 !== 0) return null;
  return msat / 1000;
}

/**
 * How a question names the invoice it pays. The page can be made to ask for another invoice than
 * the one the user gave it, of the same amount, so its start and its end are shown to compare.
 */
function invoiceLines(bolt11: string): string {
  const s = clip(bolt11, Number.POSITIVE_INFINITY);
  const ends = s.length > 40 ? `${s.slice(0, 24)} … ${s.slice(-12)}` : s;
  return `Invoice: ${ends}\nCompare it with the invoice you were given: both ends must match.`;
}

/** What to ask before a money call — or why to refuse without asking. */
export function describeMoneyCall(req: MoneyRequest): GateDecision {
  switch (req.method) {
    case 'wallet.melt': {
      const [q] = req.args;
      return {
        kind: 'ask',
        prompt: {
          title: 'Pay a Lightning invoice',
          message: `Pay ${sats(q.amount)} from your wallet?`,
          detail: `${invoiceLines(req.invoice)}\nMint: ${host(q.mint)}\nUp to ${sats(q.feeReserve)} more may go to Lightning fees (unused fees come back).\nThe mint's own quote is checked before anything is paid.`,
          confirmLabel: `Pay ${sats(q.amount)}`,
        },
      };
    }
    case 'seeder.melt': {
      const [mint, bolt11] = req.args;
      const amount = bolt11AmountSats(bolt11);
      if (amount === null)
        return { kind: 'refuse', reason: 'the invoice names no whole-sat amount' };
      return {
        kind: 'ask',
        prompt: {
          title: 'Withdraw seeding earnings',
          message: `Pay ${sats(amount)} of your seeding earnings to this invoice?`,
          detail: `${invoiceLines(bolt11)}\nMint: ${host(mint)}`,
          confirmLabel: `Pay ${sats(amount)}`,
        },
      };
    }
    case 'nutzap': {
      const [videoId, amount, mint] = req.args;
      if (!Number.isSafeInteger(amount) || amount < 1 || amount > MAX_NUTZAP_SATS)
        return {
          kind: 'refuse',
          reason: `a nutzap is capped at ${String(MAX_NUTZAP_SATS)} sats`,
        };
      return {
        kind: 'ask',
        prompt: {
          title: 'Zap the creator',
          message: `Send ${sats(amount)} to the creator of this video?`,
          detail: `Mint: ${host(mint)}\nVideo: ${videoId.slice(0, 12)}…`,
          confirmLabel: `Send ${sats(amount)}`,
        },
      };
    }
  }
}

const SEEDING_LINE =
  'Seed videos to other viewers from this device: it spends your disk (up to the configured cap) and your upload bandwidth, and your IP address is visible to peers you send blocks to.';

const NFX_SEEDING_LINE =
  'Seed free videos over NFX: the free videos you published, watched or downloaded are served from this device to other viewers. It spends your upload bandwidth, and your IP address is visible to the peers and relays that reach you.';

type NfxValue = NonNullable<SettingsValue['nfx']>;

/** One thing a settings question allows, in full (review round 5): a name and exact values. */
type Fact = readonly [string, unknown];

/** A copy in code-unit order: the same values in any order give the same key. */
function sorted(xs: readonly string[]): string[] {
  return [...xs].sort();
}

/** Free videos are seeded over NFX (contracts v21, as the host reads it: `seed` absent = on). */
function nfxSeeds(nfx: NfxValue | undefined): boolean {
  return nfx?.enabled === true && nfx.seed !== false;
}

/**
 * The servers NFX reaches, each of which sees the IP address (round 2 of the 2026-12 review):
 * scoped relays (beacons go there, the catalogue reads there), iroh relays (named in beacons,
 * carry connections), WebRTC signalling relays (learn which videos are seeded or watched) and
 * STUN servers.
 */
const NFX_SERVERS = [
  ['scopedRelays', 'beacon relay'],
  ['irohRelays', 'iroh relay'],
  ['meshRelays', 'signalling relay'],
  ['stunServers', 'STUN server'],
] as const;

/**
 * Main cannot see whether the host has the WebRTC helper, so it judges as if it does: it may ask
 * about a server a host without one would not reach, never the other way round.
 */
const HOST_HAS_WEBRTC_HELPER = true;

/**
 * NFX lines for a patch whose `nfx` replaces the whole of `Settings.nfx` (the host merges
 * settings one top-level key at a time): free-video seeding switched on, and every server the
 * host would START to reach. Round 4 of the 2026-12 review: before and after are judged by the
 * host's own defaults and rules (`nfxEndpoints`, `ipc/nfx-endpoints.ts`), never by the lists as
 * written: a list left out is the host's default (signalling relays, STUN servers) or none (iroh
 * relays); switching NFX or WebRTC on makes lists that did not change reached; NFX off reaches
 * nothing. `known` undefined: every server the patch would have NFX reach is named.
 */
function describeNfxPatch(
  nfx: NfxValue,
  known: SettingsValue | undefined,
  facts: Fact[],
): string[] {
  const lines: string[] = [];
  if (nfxSeeds(nfx) && (known === undefined || !nfxSeeds(known.nfx))) {
    lines.push(NFX_SEEDING_LINE);
    facts.push(['nfx-seeding', true]);
  }
  const was = nfxEndpoints(known?.nfx, HOST_HAS_WEBRTC_HELPER);
  const will = nfxEndpoints(nfx, HOST_HAS_WEBRTC_HELPER);
  const added: string[] = [];
  for (const [field, label] of NFX_SERVERS) {
    const before = new Set<string>(known === undefined ? [] : was[field]);
    const urls = will[field].filter((url) => !before.has(url));
    for (const url of urls)
      added.push(`  ${known === undefined ? '=' : '+'} ${label} ${clip(url)}`);
    if (urls.length > 0) facts.push([`nfx ${field}`, sorted(urls)]);
  }
  if (added.length > 0) {
    const head =
      known === undefined
        ? 'Set the servers NFX reaches (the current lists could not be read)'
        : 'Let NFX reach more servers';
    lines.push(
      `${head} — each one sees your IP address, and the relays learn which videos you seed or watch:\n${added.join('\n')}`,
    );
  }
  return lines;
}

/**
 * What to ask before a settings patch. Only the parts that widen exposure are asked about:
 * mints ADDED to the trusted list, an auto top-up switched on or changed, seeding switched ON
 * (the paid seeder, or free videos over NFX), the disk limit for videos RAISED, any change to the
 * relay set (they all see the IP and the read/write filters) and servers NFX would START to reach
 * (`describeNfxPatch`). Removing mints or NFX servers, turning top-ups or seeding off, lowering
 * the disk limit and every other setting pass without a question.
 * `known` is the host's current settings; `undefined` (they could not be read) is never taken
 * for an empty baseline: any seeding switch-on, disk limit, relay set, NFX server, mint list or
 * top-up is asked about.
 */
export function describeSettingsPatch(
  patch: SettingsPatch,
  known: SettingsValue | undefined,
): GateDecision {
  const lines: string[] = [];
  // Review round 5: what each line allows, in full (the dialog clips URLs and shows a mint's host).
  const facts: Fact[] = [['baseline', known === undefined ? 'unread' : 'read']];
  let money = false;
  if (patch.seeding?.enabled === true && known?.seeding.enabled !== true) {
    lines.push(SEEDING_LINE);
    facts.push(['seeding', true]);
  }
  // The limit covers what the paid seeder and the kept free videos store, so it counts with
  // seeding off too. Unread settings count as 0, the lowest.
  const cap = patch.seeding?.diskCapBytes;
  if (cap !== undefined) {
    const was = known?.seeding.diskCapBytes ?? 0;
    if (cap > was) {
      facts.push(['disk for videos', [cap, was]]);
      lines.push(
        `Let videos take up to ${bytes(cap)} of this device's disk (${known === undefined ? 'the current limit could not be read' : `now ${bytes(was)}`}).`,
      );
    }
  }
  if (patch.nfx !== undefined) lines.push(...describeNfxPatch(patch.nfx, known, facts));
  if (patch.relays !== undefined) {
    const key = (r: {
      readonly url: string;
      readonly read: boolean;
      readonly write: boolean;
    }): string =>
      `${r.url} (${r.read ? 'read' : ''}${r.read && r.write ? '+' : ''}${r.write ? 'write' : ''})`;
    if (known === undefined) {
      const listed = patch.relays.map((r) => `  = ${clip(r.url)}`);
      facts.push(['relays', sorted(patch.relays.map(key))]);
      lines.push(
        `Set the relays this app talks to (the current list could not be read) — every relay you list sees your IP and your read/write filters:\n${
          listed.length > 0 ? listed.join('\n') : '  (none: the app would talk to no relay)'
        }`,
      );
    } else {
      const before = new Map(known.relays.map((r) => [key(r), r.url]));
      const after = new Set(patch.relays.map(key));
      const adds = patch.relays.filter((r) => !before.has(key(r)));
      const removes = known.relays.filter((r) => !after.has(key(r)));
      const added = adds.map((r) => clip(r.url));
      const removed = removes.map((r) => clip(r.url));
      if (added.length > 0 || removed.length > 0) {
        facts.push(['relays +', sorted(adds.map(key))], ['relays -', sorted(removes.map(key))]);
        lines.push(
          `Change the relays this app talks to — every relay you list sees your IP and your read/write filters:\n${[
            ...added.map((u) => `  + ${u}`),
            ...removed.map((u) => `  − ${u}`),
          ].join('\n')}`,
        );
      }
    }
  }
  if (patch.defaultMints !== undefined) {
    const before = new Set(known?.defaultMints ?? []);
    const added = patch.defaultMints.filter((m) => !before.has(m));
    if (added.length > 0) {
      money = true;
      facts.push(['mints +', sorted(added)]);
      lines.push(
        `Trust ${added.length === 1 ? 'this mint' : `these ${String(added.length)} mints`} with your sats:\n${added.map((m) => `  • ${clip(m)}`).join('\n')}`,
      );
    }
  }
  const top = patch.autoTopUp;
  if (top !== undefined && Number.isFinite(top.belowSats) && top.belowSats > 0) {
    const was = known?.autoTopUp;
    // Issue #2: the amount decides how much moves unattended, so changing it is asked too.
    const amount = Math.min(
      top.amountSats ?? LIMITS.maxAutoTopUpAmountSats,
      LIMITS.maxAutoTopUpAmountSats,
    );
    if (
      was?.belowSats !== top.belowSats ||
      was.fromMint !== top.fromMint ||
      was.amountSats !== top.amountSats
    ) {
      money = true;
      facts.push(['auto top-up', [top.belowSats, top.fromMint, top.amountSats ?? null]]);
      lines.push(
        `Top up automatically: whenever a trusted mint you pay from falls below ${sats(top.belowSats)}, move ${sats(amount)} there from ${host(top.fromMint)} — at most ${sats(LIMITS.maxAutoTopUpSatsPerDay)} in any 24 hours, Lightning fees included. The first top-up into each mint asks you first; later ones run without asking.`,
      );
    }
  }
  // Round 3 (pear #196): plays up to this amount start without asking, so RAISING it is a money
  // setting; lowering it is never asked. Settings that could not be read count as 0, the lowest.
  const above = patch.confirmPlayAboveSats;
  if (above !== undefined) {
    const was =
      known === undefined ? 0 : (known.confirmPlayAboveSats ?? DEFAULT_PLAY_CONFIRM_ABOVE_SATS);
    if (above > was) {
      money = true;
      facts.push(['play without asking up to', [above, was]]);
      lines.push(
        `Start paid videos without asking when a play may cost up to ${sats(above)} (${known === undefined ? 'the current amount could not be read' : `now ${sats(was)}`}). Above it, Nutflix still asks first.`,
      );
    }
  }
  if (lines.length === 0) return ALLOW;
  return {
    kind: 'ask',
    prompt: {
      title: money ? 'Wallet settings' : 'Settings',
      message: money
        ? 'Change where your wallet may send sats?'
        : 'Change what this app shares with the network?',
      detail: lines.join('\n\n'),
      confirmLabel: 'Change settings',
    },
    key: JSON.stringify(facts),
  };
}

/**
 * 2026-12 review: `seeder.setEnabled` is the other way to switch seeding on — the same question
 * as an `updateSettings` patch that does it; switching it off is never asked. It leaves the disk
 * limit alone, so with unread settings the limit given here is 0, which asks nothing about it.
 */
export function describeSeedingSwitch(on: boolean, known: SettingsValue | undefined): GateDecision {
  if (!on || known?.seeding.enabled === true) return ALLOW;
  return describeSettingsPatch(
    { seeding: { ...(known?.seeding ?? { diskCapBytes: 0 }), enabled: true } },
    known,
  );
}

/** What to ask before `studio.upload` publishes the file main resolved from the token (F7). */
export function describeUpload(file: {
  readonly name: string;
  readonly size: number;
}): GateDecision {
  return {
    kind: 'ask',
    prompt: {
      title: 'Publish a video',
      message: `Publish “${clip(file.name, 120)}” to the network?`,
      detail: `${bytes(file.size)}. Once published, anyone can fetch and keep a copy.`,
      confirmLabel: 'Publish',
    },
  };
}

/** What to ask before ffprobe reads a file (F7, widened 2026-12): same file, same question. */
export function describeProbe(file: {
  readonly name: string;
  readonly size: number;
}): GateDecision {
  return {
    kind: 'ask',
    prompt: {
      title: 'Inspect a file',
      message: `Run ffprobe on “${clip(file.name, 120)}”?`,
      detail: `${bytes(file.size)}. ffprobe reads the file's structure to report duration and dimensions — it does not decode or send it anywhere.`,
      confirmLabel: 'Inspect',
    },
  };
}

/** What to ask before signing out (ADR 0013): a compromised page must not do it silently. */
export function describeSignOut(): GateDecision {
  return {
    kind: 'ask',
    prompt: {
      title: 'Sign out',
      message: 'Sign out of Nutflix on this device?',
      detail:
        'Payments and publishing stop until you connect a signer again. A passphrase or remote-signer session remembered in the OS keychain is forgotten. Your encrypted key file stays on this device.',
      confirmLabel: 'Sign out',
    },
  };
}

export function describe(req: ConfirmRequest): GateDecision {
  if (req.method === 'studio.upload') return describeUpload(req.file);
  if (req.method === 'studio.probe') return describeProbe(req.file);
  if (req.method === 'desktop.signer.signOut') return describeSignOut();
  if (req.method === 'updateSettings') return describeSettingsPatch(req.args[0], req.known);
  if (req.method === 'seeder.setEnabled') return describeSeedingSwitch(req.args[0], req.known);
  return describeMoneyCall(req);
}

export interface MoneyGateOptions {
  readonly devMocks: boolean;
  /**
   * Show `prompt` as a native dialog modal to webContents `wc`; resolve `true` only for the
   * confirm button. Absent = nothing can be asked, so every question is refused (fail closed).
   */
  readonly ask?: (wc: number, prompt: ConfirmPrompt) => Promise<unknown>;
}

export function createMoneyGate(opts: MoneyGateOptions): MoneyGate {
  return {
    async confirm(req) {
      try {
        const d = describe(req);
        if (d.kind === 'allow') return true;
        if (d.kind === 'refuse') return false;
        // Mock sats only: no question for money or settings in dev mode — but a file is real
        // (published or probed), and so is signing out.
        if (
          opts.devMocks &&
          req.method !== 'studio.upload' &&
          req.method !== 'studio.probe' &&
          req.method !== 'desktop.signer.signOut'
        )
          return true;
        if (opts.ask === undefined) return false;
        return (await opts.ask(req.wc, d.prompt)) === true;
      } catch {
        return false;
      }
    },
  };
}
