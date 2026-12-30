/**
 * The host's money plane (ADR 0012): the one place in the desktop app that can spend.
 *
 *   wallet   `CashuWallet` over `Nip60ProofStore` (the user's NIP-60 wallet on their relays,
 *            NIP-44 to self through the signer), keyed by the NIP-60 wallet key (kind 17375, held
 *            by the signer or in secure memory). The user's kind 10019 is published so creators'
 *            shares can reach them. Its mints are reached through `mint-transport.ts`
 *            (`node:http(s)`, each request sent once: issue #8 fix round 2). Its journal (ADR 0014
 *            and its amendment, issue #8) is a sealed file per identity in `journalDir`
 *            (`wallet-journal.ts`): every operation's outputs are on disk before its request
 *            reaches the mint, and what a crash cut off is
 *            settled at the next open (`recoverPending`, NUT-09). While entries are left, the
 *            plane settles them by itself (`SettleLoop`): a send or melt whose answer is unknown
 *            holds its inputs out of the balance, and they come back (or leave) once the mint can
 *            say — with no restart and no other payment needed. A journal that does not open
 *            refuses the whole wallet — loudly, and the file is kept (it may be money).
 *   viewer   `RealPaymentEngine` (viewer side) building OUR PAYs.
 *   seller   the hooks the worker's seeder engine calls: keysets (rate-limited), redeem, NUT-07
 *            checks, nutzaps.
 *
 * The worker handles peer data, so everything it asks is treated as coming from a less-trusted
 * process (it is re-validated by the IPC guards before reaching here). What this module adds is
 * AUTHORISATION:
 *
 *   - `pay.build` pays only for an open play session the host itself registered
 *     (`authorizeSession`), only for that session's core and blob range, only on its manifest
 *     terms (creator key, split, block size, mints; a price at most the manifest's), and only up
 *     to a block budget of twice the blob (headroom for the duplicate deliveries of F33). A
 *     compromised worker cannot pay a stranger, pay for another video, or drain the wallet.
 *   - Lane P2-owed-viewer (ADR 0018 amendment): a session that closes with blocks still unpaid
 *     (`revokeSession(sid, unpaid)`: what the worker's `play.close` reported, or `null` when the
 *     worker could not say — gone, or the app quitting past its bound) leaves a TAIL
 *     authorisation (`tails.ts`): the same core, blob range and manifest terms, a budget of at
 *     most what the session had left, persisted per identity for `TAIL_TTL_MS`. A later
 *     `pay.build` naming that session is checked against it exactly like an open session's; its
 *     blocks come off the budget on disk before the PAY is built. So a seeder that reports those
 *     blocks on a later connection is paid for what the worker's record holds, and never more
 *     than the session could have paid.
 *   - PAY builds and melts at one mint never overlap (`pay-melt-gate.ts`, ADR 0012 amendment
 *     2026-09-25): every melt of this wallet — the user's withdrawal, an auto top-up's funding
 *     melt — goes through the gate (`GatedCashuWallet.melt`), and a PAY is refused at once, with
 *     nothing spent, while a melt is pending or in flight at its mint. A PAY queued behind a melt
 *     could be built after the worker's deadline, its proofs lost. At its turn a PAY must still
 *     have time for its worst case — which grows with the journal entries left at its mint (each
 *     P2PK send settles every one first) and shrinks once the mint is loaded
 *     (`payBuildStartByMs`, cross-lane review round 4).
 *   - Lane W8a (final cross-lane review): the wallet's long operations at a mint — a NUT-13
 *     restore, a reissue and its plan, the journal settle, the startup restore of this device's
 *     unpublished range — go through the same gate (`holdMint` → `PayMeltGate.hold`): a PAY there
 *     is refused at once while one runs. Before its turn, a PAY's mint is loaded and its keyset
 *     probed (`CashuWallet.prepare`), and each of its sends is bounded (`SendBound`): asked again
 *     at its own turn in core (`sendStartByMs`), never re-run after a NUT-13 counter collision.
 *     The belt counts what a seeded send costs (`payBuildStartByMs(…, seeded)`).
 *   - `pay.hello` signs a kind-HELLO event over a `pay/1` challenge and nothing else.
 *   - `seller.*` act only at the wallet's own mints; `redeem` only takes proofs locked to the
 *     wallet key (the wallet refuses others); a nutzap goes only to a creator the host has seen in
 *     a manifest, or — for the user's own videos — is redeemed straight into the wallet.
 */
import type {
  CashuP2pkPubkey,
  CoreKeyHex,
  HyperblobId,
  LockedProofSet,
  MeltQuote,
  MintKeyset,
  MintUrl,
  NostrEvent,
  NostrFilter,
  NostrPubkey,
  PayMessage,
  PricePolicy,
  RelayConfig,
  RelayUrl,
  Sats,
  Signer,
  UnixSeconds,
  Wallet,
} from '@sovit/core';
import {
  DEFAULT_WINDOW_BLOCKS,
  PAY_HELLO_KIND,
  nostr,
  payProtocol,
  payment,
  wallet as walletMod,
} from '@sovit/core';

import { PAY_BUILD_SENDS, payBuildStartByMs, sendStartByMs } from '../ipc/deadlines.js';
import { isMintUrl } from '../ipc/guards.js';
import type { SessionId } from '../ipc/protocol.js';
import type { HostMethodTable, RedeemResult } from '../ipc/worker-protocol.js';
import { hostError } from './errors.js';
import type { Logger } from './log.js';
import { hostMintRequest } from './mint-transport.js';
import type { Arrival } from './pay-melt-gate.js';
import { GateRefusal, PAY_TOO_LATE, PayMeltGate } from './pay-melt-gate.js';
import type { PlaneSeed } from './recovery/service.js';
import { TailBook } from './tails.js';
import type { TopUpVault } from './topup/auto-topup.js';
import { openWalletJournal } from './wallet-journal.js';
import type { HostRequestHandlers } from './worker/supervisor.js';

type RequestFn = NonNullable<
  ConstructorParameters<typeof walletMod.CashuMintConnections>[0]
>['request'];

export interface MoneyPlaneOptions {
  /** The connected, unlocked signer. */
  readonly signer: Signer;
  readonly pool: nostr.PoolLike;
  readonly relays: () => readonly RelayConfig[];
  /** Settings' mints: a NEW wallet event lists them; the wallet also holds ecash there. */
  readonly defaultMints: () => readonly MintUrl[];
  readonly log: Logger;
  /**
   * Tests: the in-process `TestMint` transport. Default: `hostMintRequest()` (`mint-transport.ts`),
   * `node:http(s)` sending each request ONCE — never cashu-ts's own fetch transport, which retries
   * swaps and melts at a NUT-19 mint (issue #8, fix round 2). An injected transport must not retry
   * either: the wallet reads a coded answer as the mint's answer to its one request.
   */
  readonly mintRequest?: RequestFn;
  /**
   * Where the sealed wallet journal lives (`<userData>/wallet`, created 0700). Required, so no
   * caller loses durability by leaving it out: `null` (tests only) keeps the journal in memory,
   * where a crash loses an operation whose answer was lost.
   */
  readonly journalDir: string | null;
  /**
   * Lane P2-owed-viewer: where closed sessions' tail authorisations live (`<userData>/tails`,
   * created 0700). Required, like `journalDir`, so no caller loses them at a restart by leaving
   * it out: `null` (tests only) keeps them in memory, lost with the process.
   */
  readonly tailDir: string | null;
  /** Tests: the tail authorisations' wall clock in ms (default: `now`, else `Date.now`). */
  readonly tailClock?: () => number;
  /**
   * Make a NEW wallet key when the relays hold none — only for an explicit "create my wallet".
   * Default false: at startup a miss may just be unreachable relays, and creating then would
   * replace the user's real wallet event (kind 17375 is replaceable).
   */
  readonly createWallet?: boolean;
  readonly now?: () => UnixSeconds;
  /**
   * Issue #2: a PAY for an open play session drew (or, short, tried to draw) from `mint` — the
   * one trigger of an auto top-up outside a play opening. Called after the PAY's authorisation
   * passed and it reached the wallet, never for a refused one (by its terms, or by the PAY/melt
   * gate); not awaited — its result is ignored, and a throw or a rejected promise is swallowed.
   */
  readonly onPayment?: (mint: MintUrl) => unknown;
  /** Tests: the journal settle loop's timer (default `setTimeout`, unref'd). */
  readonly settleTimer?: walletMod.SettleTimer;
  /**
   * Tests: the PAY/melt gate's monotonic clock in ms (default `performance.now`) — when a PAY
   * request arrived and whether it may still reach the wallet (`PAY_BUILD_START_BY_MS`).
   */
  readonly clock?: () => number;
  /**
   * ADR 0016: this device's recovery phrase (`RecoveryService.seedFor`). With it, every mint
   * connection derives its outputs from the seed and draws NUT-13 counters from the counters
   * file, and `seeded` is the wallet's seeded view (reissue, restore). The plane owns the seed:
   * it is wiped when the plane closes (or fails to open).
   */
  readonly seed?: PlaneSeed;
}

/**
 * The money plane's wallet: core's `CashuWallet`, whose every melt goes through the plane's
 * PAY/melt gate — whoever holds the wallet (the renderer's `wallet.melt` through the adapter, the
 * auto top-up through `liveWallet`, a test) can only melt that way. `melt` is the one
 * `CashuWallet` method that pays an invoice (`pay-melt-gate.test.ts` pins that core adds no other
 * behind the gate's back).
 */
class GatedCashuWallet extends walletMod.CashuWallet {
  constructor(
    o: walletMod.CashuWalletOptions,
    private readonly gate: PayMeltGate,
  ) {
    super(o);
  }

  override melt(quote: MeltQuote): Promise<{ paid: boolean; preimage?: string; change: Sats }> {
    return this.gate.melt(quote.mint, () => super.melt(quote));
  }
}

interface SessionBudget {
  readonly core: CoreKeyHex;
  readonly first: number;
  readonly last: number;
  readonly policy: PricePolicy;
  readonly budgetBlocks: number;
  paidBlocks: number;
}

/** Blocks a session may pay for: the blob twice (duplicate deliveries, F33) plus one window. */
export function sessionBudgetBlocks(blob: HyperblobId): number {
  return 2 * blob.blockLength + DEFAULT_WINDOW_BLOCKS;
}

/**
 * The mints streaming payments use: those the media worker's start message takes (`isMintUrl`:
 * https, nothing odd in the address), and no more than a pay/1 HELLO can name. Other apps write to
 * a NIP-60 wallet too and may list an `http://` mint, or dozens. One list with all of them made the
 * worker refuse its start, and then nothing played, free videos included.
 *
 * When more fit the rule than a HELLO can name, those the user has in Settings (`listed`) come
 * first: that list can be edited in this app, the wallet's own cannot. A mint left out stays in the
 * wallet, with its balance and its recovery.
 */
export function streamingMints(
  mints: readonly MintUrl[],
  listed: readonly MintUrl[],
): readonly MintUrl[] {
  const usable = mints.filter((m) => isMintUrl(m));
  const mine = new Set(listed);
  const chosen = new Set(
    [...usable.filter((m) => mine.has(m)), ...usable.filter((m) => !mine.has(m))].slice(
      0,
      payProtocol.MAX_HELLO_MINTS,
    ),
  );
  return usable.filter((m) => chosen.has(m));
}

/**
 * 2026-12 audit: every session carries its own budget, so a renderer that opens many sessions at
 * once is bounded only by the sum of them. Cap the number of concurrently open sessions; a viewer
 * has one or two. Closing a session frees its slot. A slot held for a play still being opened
 * (`reserveSession`) counts too.
 */
export const MAX_OPEN_SESSIONS = 8;

/** A session slot held while a play is opened (`MoneyPlane.reserveSession`). */
export interface SessionSlot {
  /** Frees the slot; idempotent (`authorizeSession` takes it over the same way). */
  release(): void;
}

function tooManySessions(): Error {
  return hostError('rate-limited', 'too many open paid sessions — close one and try again');
}

/**
 * Lane W8a: how long a swap (sign-out, lock, a recovery reopen, a quit) waits, at most, for a closed
 * plane's wallet to drain — its running operations to end and its NUT-13 watermark to be written —
 * before it moves on. After that the watermark write is skipped for good (`MoneyPlane.drained`):
 * it could otherwise land after the next plane's counters file, or a rotation's. Nothing depends on
 * that write (a stale watermark only restores more at the next start).
 */
export const PLANE_DRAIN_MS = 2_000;

/** A PAY build in flight at a mint (W8a): when its request arrived, how many sends it started. */
interface Building {
  readonly arrived: Arrival;
  sends: number;
}

export class MoneyPlane {
  readonly wallet: walletMod.CashuWallet;
  readonly pubkey: NostrPubkey;
  readonly p2pk: CashuP2pkPubkey;
  /** Every mint of the wallet: its own list and the one in Settings when it opened. */
  readonly mints: readonly MintUrl[];
  /** Those of `mints` the media worker pays and is paid at (`streamingMints`). */
  private readonly streamMints: readonly MintUrl[];
  /** How the wallet key is held (the UI must say which, build-plan §3). */
  readonly mode: 'signer' | 'memory';
  /** ADR 0016: the wallet's seeded view, when the plane opened with this device's phrase. */
  readonly seeded: walletMod.CoreSeededWallet | undefined;
  /**
   * The startup settle of a journal a crash left entries in (ADR 0014 amendment): its counts, or
   * `null` when there was nothing to settle (or it failed; the next payment retries).
   */
  recovery: Promise<{ readonly recovered: number; readonly left: number } | null> =
    Promise.resolve(null);
  /**
   * Lane W8a (ADR 0016 §3, core's contract request 4): after that settle, a seeded plane restores
   * this device's own unpublished counter range at its mints (`CashuWallet.restoreUnpublished`,
   * each mint inside the PAY/melt gate). What it found (counts), or `null`: not seeded, closed
   * first, or failed (the next open scans again).
   */
  startupRestore: Promise<{ readonly restoredMints: number; readonly unfinished: number } | null> =
    Promise.resolve(null);
  /**
   * Settles the journal whenever an entry can be decided (issue #8 review, finding 1): held
   * inputs come back after `PENDING_SETTLE_AFTER_S` even when nothing else runs at that mint.
   */
  readonly settles: walletMod.SettleLoop;
  private readonly sessions = new Map<SessionId, SessionBudget>();
  /** Slots held for plays still being opened (`reserveSession`); they count against the cap. */
  private reserved = 0;
  /** Lane P2-owed-viewer: closed sessions' tails, per identity (see the module comment). */
  private readonly tails: TailBook;
  private readonly creators = new Map<string, NostrPubkey>();
  private readonly viewer: payment.RealPaymentEngine;
  /** PAY builds and melts at one mint never overlap (`pay-melt-gate.ts`). */
  private readonly gate: PayMeltGate;
  /** The wallet's store: its journal entries per mint (a PAY's belt, an open top-up's melt). */
  private readonly store: walletMod.Nip60ProofStore;
  /** The wallet's mint connections (a melt quote's state, read only). */
  private readonly conns: walletMod.CashuMintConnections;
  /** Mints whose wallet has loaded: a PAY there needs no load round trip (`payBuildWorstMs`). */
  private readonly loaded: ReadonlySet<MintUrl>;
  private readonly keyset: (mint: MintUrl, id: string) => Promise<MintKeyset | undefined>;
  private readonly now: () => UnixSeconds;
  private readonly closeKey: () => void;
  private readonly closeJournal: () => void;
  private readonly closeSeed: () => void;
  private readonly closeCounters: () => void;
  private closed = false;
  /** W8a: the PAY build in flight per mint (the gate lets one through per mint at a time). */
  private readonly building = new Map<MintUrl, Building>();
  /** W8a: the wallet's own close (`CashuWallet.close`), started by `close()`. */
  private draining: Promise<void> = Promise.resolve();
  /** W8a: the swap moved on (`drained` timed out): the close writes no watermark any more. */
  private released = false;
  /** W8a: the close's watermark write had started when the swap timed out: it is waited for. */
  private flushing = false;
  private drainedOnce: Promise<void> | undefined;

  private constructor(
    private readonly o: MoneyPlaneOptions,
    parts: {
      readonly wallet: walletMod.CashuWallet;
      readonly gate: PayMeltGate;
      readonly store: walletMod.Nip60ProofStore;
      readonly conns: walletMod.CashuMintConnections;
      readonly loaded: ReadonlySet<MintUrl>;
      readonly pubkey: NostrPubkey;
      readonly nip60: walletMod.Nip60Wallet;
      readonly journal: walletMod.SealedJournal | undefined;
      readonly tails: TailBook;
    },
  ) {
    this.wallet = parts.wallet;
    this.tails = parts.tails;
    this.gate = parts.gate;
    this.store = parts.store;
    this.conns = parts.conns;
    this.loaded = parts.loaded;
    this.pubkey = parts.pubkey;
    this.p2pk = parts.nip60.p2pk;
    this.mints = [...new Set([...parts.nip60.mints, ...o.defaultMints()])];
    this.streamMints = streamingMints(this.mints, o.defaultMints());
    if (this.streamMints.length < this.mints.length)
      o.log.warn('streaming payments leave out mints of this wallet they cannot use', {
        mints: this.mints.length,
        leftOut: this.mints.length - this.streamMints.length,
      });
    this.mode = parts.nip60.mode;
    this.closeKey = () => {
      parts.nip60.close();
    };
    this.closeJournal = () => {
      parts.journal?.close();
    };
    // ADR 0016: a seed the wallet did not take (core's option not recognised) is never a silent
    // "covered": logged, wiped at once, and the recovery status reads `unreadable`.
    const seeded = o.seed?.core.seeded(parts.wallet);
    if (o.seed !== undefined && seeded === undefined) {
      o.log.error('recovery phrase not taken by the wallet: new ecash is not covered');
      o.seed.material.seed.wipe();
    }
    this.seeded = seeded;
    this.closeSeed = () => {
      o.seed?.material.seed.wipe();
    };
    this.closeCounters = () => {
      parts.conns.seeding?.counters.close();
    };
    this.now = o.now ?? ((): UnixSeconds => Math.floor(Date.now() / 1000) as UnixSeconds);
    this.viewer = new payment.RealPaymentEngine({
      config: {
        windowBlocks: DEFAULT_WINDOW_BLOCKS,
        acceptedMints: [],
        ownP2pk: this.p2pk,
        ownPubkey: this.pubkey,
        flushEveryBlocks: 64,
        flushEveryMs: 60_000,
      },
      // W8a: the engine's sends are a PAY build's — each one bounded (`paySend`).
      wallet: { send: (amount, opts) => this.paySend(amount, opts) },
      now: this.now,
    });
    this.keyset = walletMod.guardedKeyset((m, id) => this.wallet.keyset(m, id));
    this.settles = new walletMod.SettleLoop({
      wallet: this.wallet,
      now: this.now,
      ...(o.settleTimer === undefined ? {} : { timer: o.settleTimer }),
      onSettled: (r) => {
        if (r.recovered > 0)
          o.log.info('wallet journal settled', { recovered: r.recovered, left: r.left });
      },
    });
  }

  /**
   * Open the user's NIP-60 wallet with `signer` and publish their kind 10019. A plane that does
   * not open wipes the seed it was given, whatever failed (integration fix 2: before, a signer or
   * NIP-60 failure — `no-wallet`, unreachable relays — left that to the caller).
   */
  static async open(o: MoneyPlaneOptions): Promise<MoneyPlane> {
    try {
      return await MoneyPlane.openWith(o);
    } catch (err) {
      o.seed?.material.seed.wipe();
      throw err;
    }
  }

  private static async openWith(o: MoneyPlaneOptions): Promise<MoneyPlane> {
    const relays = nip60Relays(o.pool, o.relays);
    const pubkey = await o.signer.getPublicKey();
    const nip60 = await walletMod.openNip60Wallet({
      signer: o.signer,
      relays,
      defaultMints: o.defaultMints(),
      ...(o.createWallet === true ? { create: true } : {}),
      ...(o.now === undefined ? {} : { now: o.now }),
    });
    let journal: walletMod.SealedJournal | undefined;
    let built: walletMod.CashuMintConnections | undefined;
    try {
      // Sealed to this identity; a file that does not open refuses the wallet (and is kept).
      if (o.journalDir !== null)
        journal = await openWalletJournal({ dir: o.journalDir, signer: o.signer, pubkey });
      const now = o.now;
      const tailClock = o.tailClock ?? (now === undefined ? undefined : () => now() * 1000);
      const tails = await TailBook.open({
        dir: o.tailDir,
        pubkey,
        log: o.log,
        ...(tailClock === undefined ? {} : { now: tailClock }),
      });
      const store = await walletMod.Nip60ProofStore.load({
        signer: o.signer,
        relays,
        ...(o.now === undefined ? {} : { now: o.now }),
        ...(journal === undefined ? {} : { journal }),
      });
      // One attempt per request (fix round 2): never cashu-ts's retrying fetch transport — not by
      // default, and not for a mint an injected (test) transport leaves out.
      const single = hostMintRequest();
      const gate = new PayMeltGate(o.clock === undefined ? {} : { clock: o.clock });
      const conns = new walletMod.CashuMintConnections({
        request: (mint) => o.mintRequest?.(mint) ?? single,
        // ADR 0016: with this device's phrase, every output derives from it and draws NUT-13
        // counters from the counters file (core's option, recovery/core.ts WIRING POINT).
        ...(o.seed === undefined ? {} : o.seed.core.seedOption(o.seed.material)),
      });
      built = conns;
      // Which mints have loaded (cached by `conns` from then on): a PAY's belt counts no load
      // round trip for them. Recorded by wrapping `conns.wallet` on this instance, so the wallet
      // is handed the connections object itself (ADR 0016: a seeded wallet finds its seed there).
      const loaded = new Set<MintUrl>();
      const load = conns.wallet.bind(conns);
      conns.wallet = (mint) =>
        load(mint).then((w) => {
          loaded.add(mint);
          return w;
        });
      const wallet = new GatedCashuWallet(
        {
          mints: conns,
          store,
          key: nip60.key,
          configuredMints: [...new Set([...nip60.mints, ...o.defaultMints()])],
          ...(o.now === undefined ? {} : { now: o.now }),
          // W8a: restores, reissues and the journal settle hold their mint in the gate.
          holdMint: (mint, run) => gate.hold(mint, run),
        },
        gate,
      );
      const plane = new MoneyPlane(o, {
        wallet,
        gate,
        store,
        conns,
        loaded,
        pubkey,
        nip60,
        journal,
        tails,
      });
      // What a crash cut off (a request sent, its answer never seen) is settled now: NUT-09
      // restores what the mint signed; every operation at a mint settles it first anyway.
      if ((journal?.initial.ops.length ?? 0) > 0)
        plane.recovery = wallet.recoverPending().then(
          (r) => {
            o.log.info('wallet journal settled after a restart', {
              recovered: r.recovered,
              left: r.left,
            });
            return r;
          },
          () => {
            o.log.warn('wallet journal not settled yet (it is retried at the next payment)');
            return null;
          },
        );
      // From then on, entries settle by themselves when the mint can decide them (after the
      // startup settle, so the two do not ask the mint twice). W8a (ADR 0016 §3): a seeded plane
      // then restores this device's own unpublished range at its mints, each inside the gate.
      plane.startupRestore = plane.recovery.then(async () => {
        plane.settles.start();
        return await plane.restoreAtStart();
      });
      // Where the user takes nutzaps: creators' shares of their own videos (best effort).
      walletMod
        .publishNutzapInfo({
          signer: o.signer,
          relays,
          readRelays: readRelays(o.relays()),
          mints: plane.mints,
          p2pk: plane.p2pk,
          ...(o.now === undefined ? {} : { now: o.now }),
        })
        .catch(() => {
          o.log.warn('kind 10019 not published (relays unreachable)');
        });
      o.log.info('money plane open', { mode: plane.mode, mints: plane.mints.length });
      return plane;
    } catch (err) {
      nip60.close();
      journal?.close();
      // W8a: connections built before the failure hold a live counter source over this
      // identity's counters store — closed, so the next open (a rotated phrase too) gets its own.
      built?.seeding?.counters.close();
      o.seed?.material.seed.wipe();
      throw err;
    }
  }

  /** The startup restore (`startupRestore`); never throws. */
  private async restoreAtStart(): Promise<{
    readonly restoredMints: number;
    readonly unfinished: number;
  } | null> {
    if (this.seeded === undefined || this.closed) return null;
    try {
      const reports = await this.wallet.restoreUnpublished();
      const restoredMints = reports.filter((r) => r.outcome === 'restored').length;
      const unfinished = reports.filter(
        (r) => r.resume !== undefined || (r.outcome !== 'restored' && r.outcome !== 'nothing'),
      ).length;
      if (reports.length > 0)
        this.o.log.info('recovery phrase: this device’s unpublished outputs scanned at startup', {
          restoredMints,
          unfinished,
        });
      return { restoredMints, unfinished };
    } catch {
      this.o.log.warn(
        'the startup restore of this device’s outputs did not run (retried at the next open)',
      );
      return null;
    }
  }

  /**
   * What the worker's init carries (public values only). `mints` are the ones it pays and is paid
   * at (`streamingMints`), which may be none: it is then started without payments.
   */
  payments(): { pubkey: NostrPubkey; p2pk: CashuP2pkPubkey; mints: readonly MintUrl[] } {
    return { pubkey: this.pubkey, p2pk: this.p2pk, mints: this.streamMints };
  }

  /**
   * 2026-12 review: hold a session slot BEFORE a play's balance check. That check may start an
   * auto top-up, which moves sats; it must not run for a session the cap would refuse. Throws
   * `rate-limited` when every slot is open or held. `authorizeSession(…, slot)` takes the slot
   * over; `release()` frees it when the open fails first.
   */
  reserveSession(): SessionSlot {
    if (this.sessions.size + this.reserved >= MAX_OPEN_SESSIONS) throw tooManySessions();
    this.reserved += 1;
    let held = true;
    return {
      release: () => {
        if (!held) return;
        held = false;
        this.reserved -= 1;
      },
    };
  }

  /**
   * Let the worker pay for `sid` — the session's core, blob range and manifest terms only. `slot`
   * (from `reserveSession`, of this plane or a closed one) is released first, in the same
   * synchronous step, so the session takes its place.
   */
  authorizeSession(
    sid: SessionId,
    s: { readonly core: CoreKeyHex; readonly blob: HyperblobId; readonly policy: PricePolicy },
    creator?: NostrPubkey,
    slot?: SessionSlot,
  ): void {
    slot?.release();
    // A session is authorised once: a second call would reset what it has paid.
    if (this.sessions.has(sid)) throw hostError('internal', 'this session is already authorised');
    if (this.sessions.size + this.reserved >= MAX_OPEN_SESSIONS) throw tooManySessions();
    const session: SessionBudget = {
      core: s.core,
      first: s.blob.blockOffset,
      last: s.blob.blockOffset + s.blob.blockLength - 1,
      policy: s.policy,
      budgetBlocks: sessionBudgetBlocks(s.blob),
      paidBlocks: 0,
    };
    this.sessions.set(sid, session);
    // R2: what a crash of the whole app would leave payable for it (`tails.ts`).
    if (!this.closed)
      this.provisionalTail(sid, session).catch(() => {
        this.o.log.warn('the crash tail of an open session could not be written');
      });
    if (creator !== undefined) this.rememberCreator(s.policy.creatorP2pk, creator);
  }

  /**
   * The session closed: nothing more is paid for it as a session. Lane P2-owed-viewer: with blocks
   * still unpaid (`unpaid` > 0, what the worker reported at `play.close`; `null` = unknown, the
   * worker could not say), it leaves a tail authorisation for at most what it had left (see the
   * module comment). Resolves once that is on disk (a failed write is logged; the tail is then
   * not payable after a restart — respected, never paid).
   */
  revokeSession(sid: SessionId, unpaid: number | null = 0): Promise<void> {
    const s = this.sessions.get(sid);
    this.sessions.delete(sid);
    if (s === undefined || this.closed) return Promise.resolve();
    return this.keepTail(sid, s, unpaid);
  }

  /**
   * Every tail write started so far has finished (the host's quit waits for it). Once the plane
   * is closed, that is every write its book will ever make.
   */
  flushTails(): Promise<void> {
    return this.tails.flush();
  }

  /** A creator seen in a manifest: nutzaps for proofs locked to `p2pk` go to `pubkey`. */
  rememberCreator(p2pk: CashuP2pkPubkey, pubkey: NostrPubkey): void {
    if (this.creators.size >= 10_000) this.creators.clear();
    this.creators.set(p2pk.toLowerCase(), pubkey);
  }

  /** The worker's requests (`pay.*`, `seller.*`). */
  handlers(): Omit<HostRequestHandlers, 'studio.publish'> {
    return {
      'pay.build': (a) => this.payBuild(a),
      'pay.hello': (a) => this.payHello(a),
      'seller.keyset': (a) => this.sellerKeyset(a),
      'seller.redeem': (a) => this.sellerRedeem(a),
      'seller.checkSpent': (a) => {
        this.ownMint(a.mint);
        return this.wallet.checkSpent(a);
      },
      'seller.spentByUs': (a) => {
        this.ownMint(a.mint);
        return this.wallet.spentByUs(a);
      },
      'seller.nutzap': (a) => this.sellerNutzap(a),
    };
  }

  /**
   * The wallet while the plane still holds its key; `undefined` once `close` ran (signed out,
   * locked, another signer). Issue #2: what an auto top-up runs with, so one in flight stops
   * before its melt.
   */
  get liveWallet(): walletMod.CashuWallet | undefined {
    return this.closed ? undefined : this.wallet;
  }

  /**
   * What an auto top-up needs from this plane besides its wallet (cross-lane review round 4):
   * the identity; sealing to it — NIP-44 to self through the signer, how the NIP-60 proofs are
   * kept, for a target quote that is bearer money once paid unless the mint locked it; whether a
   * melt is still journaled; the mint's own state of a melt quote (a read); the startup settle.
   * Refused once the plane is closed (its signer is no longer the user's).
   */
  topUpVault(): TopUpVault {
    return {
      owner: this.pubkey,
      seal: async (plain) => {
        this.open();
        return await this.o.signer.nip44Encrypt(this.pubkey, plain);
      },
      unseal: async (sealed) => {
        this.open();
        return await this.o.signer.nip44Decrypt(this.pubkey, sealed);
      },
      meltPending: async (mint, quoteId) =>
        (await this.store.pending(mint)).some(
          (op) => op.kind === 'melt' && op.key.includes(quoteId),
        ),
      meltState: async (mint, quoteId) => {
        this.open();
        const state: unknown = (await (await this.conns.wallet(mint)).checkMeltQuoteBolt11(quoteId))
          .state;
        if (state !== 'UNPAID' && state !== 'PENDING' && state !== 'PAID')
          throw hostError('internal', 'the mint answered no melt quote state');
        return state;
      },
      recovery: () => this.recovery,
    };
  }

  /**
   * W8a: how many journal entries are at `mint` — operations whose outcome the mint has not
   * decided yet. The recovery service's reissue rule reads it (fix round 9): nothing moves at that
   * mint while there is one; the reissue stays pending while one is young (`youngPendingAt`) and
   * the mint answers, and the mint counts done but watched once every one is overdue; a replaced
   * phrase's relay copy stays while one is at a mint the new phrase did not record.
   */
  async pendingAt(mint: MintUrl): Promise<number> {
    this.open();
    return (await this.store.pending(mint)).length;
  }

  /**
   * Fix round 9: how many of `mint`'s journal entries are still YOUNG — made less than
   * `PENDING_SETTLE_AFTER_S` ago, so their request may still be in flight and what they hold may
   * come back at any moment. An older one is overdue: a melt the mint still reports PENDING, or a
   * mint that could not be asked (core's `settleSchedule` counts the same). Store reads only; the
   * entries' `created` is the wallet's clock, which is this plane's `now`.
   */
  async youngPendingAt(mint: MintUrl): Promise<number> {
    this.open();
    const now = this.now();
    return (await this.store.pending(mint)).filter(
      (op) => now - op.created < walletMod.PENDING_SETTLE_AFTER_S,
    ).length;
  }

  /**
   * Wipe a wallet key held in memory and the journal key; later calls reject, and an operation
   * still in flight can journal nothing more (its entry, already on disk, is settled at the next
   * open). Lane P2-owed-viewer: the open sessions' tails are the tail book's last writes; the book
   * is then closed (`tails.ts`). Lane W8a: the wallet's own close starts too (`drained`).
   */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    // Lane P2-owed-viewer: signed out or locked with sessions open — the worker is restarted
    // without saying what they left unpaid, so each keeps its remaining budget as a tail.
    for (const [sid, s] of this.sessions) void this.keepTail(sid, s, null);
    this.sessions.clear();
    // Fix round 7: those are the book's last writes (`flushTails` waits for them). The next plane's
    // book owns the file from here on; a tail PAY still waiting for its turn at a mint is refused
    // at its turn and writes nothing (its blocks stay off the budget on disk: respected, never paid).
    this.tails.close();
    this.settles.stop();
    // ADR 0016, integration fix 2 (core's contract request 4): the wallet's NUT-13 counter source
    // is closed now — every later reservation or advance is refused, so this plane's source never
    // writes the counters file again. Left open, an operation still running or queued at a mint
    // (the journal's settle moving the counters past a collision, a PAY behind another) could
    // save a lease after a rotation had given that file to the new phrase: core lets an OPEN
    // source take over a file another phrase wrote. Not `CashuWallet.close()`, whose watermark
    // flush lands whenever the running operations end — after a quit's writes, or in the middle
    // of the next plane's counters-file rotation; without it the watermark only lags (a larger
    // startup range for `restoreUnpublished`), as before.
    this.closeCounters();
    this.closeKey();
    this.closeJournal();
    // The seam's contract: core refuses to derive from a wiped seed (never from zeros).
    this.closeSeed();
    // W8a (core's contract request 4): the wallet's own close, with the plane's fences in place —
    // new operations refused, the running and queued ones ended, then the NUT-13 watermark
    // written, unless the swap already moved on (`drained`): that late write is what raced the
    // next plane's counters file or a rotation (integration fix 2). The seed is wiped already.
    this.draining = this.wallet
      .close({
        flush: () => {
          if (this.released) return false;
          this.flushing = true;
          return true;
        },
      })
      .catch(() => undefined);
  }

  /**
   * W8a: resolves once the closed plane's wallet has drained (its operations ended, its watermark
   * written) or `ms` passed — whichever is first. From then on this plane never writes the counters
   * file again: past `ms` its watermark write is skipped, and one already started is waited for (a
   * local disk write). The swap awaits it before a rotation moves the counters file, before the next
   * plane opens, and before a quit ends. Idempotent (the first call's `ms` applies).
   */
  drained(ms: number = PLANE_DRAIN_MS): Promise<void> {
    if (!this.closed) return Promise.reject(new Error('invalid-argument: the plane is open'));
    this.drainedOnce ??= (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = await Promise.race([
        this.draining.then(() => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(
            () => {
              resolve(true);
            },
            Math.max(0, ms),
          );
          timer.unref();
        }),
      ]);
      clearTimeout(timer);
      if (!late) return;
      this.released = true;
      if (this.flushing) await this.draining;
    })();
    return this.drainedOnce;
  }

  // ---- viewer ----------------------------------------------------------------------------

  private async payBuild(a: HostMethodTable['pay.build'][0]): Promise<PayMessage> {
    // The belt's clock starts when the request arrives (`PAY_BUILD_START_BY_MS`).
    const arrived = this.gate.now();
    this.open();
    // An open session, else (lane P2-owed-viewer) a closed session's tail: checked alike.
    const open = this.sessions.get(a.sid);
    const found = open === undefined ? this.tails.lookup(a.sid) : undefined;
    if (found === 'expired')
      throw hostError('forbidden', 'the tail authorisation of that session has expired');
    const tail = found;
    const s: SessionBudget | undefined = open ?? tail;
    if (s === undefined) throw hostError('session-closed', 'no open play session for this PAY');
    if (a.range.core !== s.core) throw hostError('forbidden', 'the PAY is for another video');
    if (a.range.fromBlock < s.first || a.range.toBlock > s.last)
      throw hostError('forbidden', 'the PAY covers blocks outside the video');
    const p = a.policy;
    const m = s.policy;
    if (
      p.creatorP2pk.toLowerCase() !== m.creatorP2pk.toLowerCase() ||
      p.split.seeder !== m.split.seeder ||
      p.split.creator !== m.split.creator ||
      p.blockSize !== m.blockSize ||
      p.satsPerBlock > m.satsPerBlock ||
      !p.mints.every((x) => m.mints.includes(x)) ||
      !m.mints.includes(a.seeder.mint)
    )
      throw hostError('forbidden', 'the PAY terms are not the video’s');
    const blocks = a.range.toBlock - a.range.fromBlock + 1;
    if (s.paidBlocks + blocks > s.budgetBlocks)
      throw hostError('forbidden', 'the session has paid for its whole budget');
    s.paidBlocks += blocks;
    if (tail !== undefined) {
      // A tail's blocks leave its budget ON DISK before anything is spent (a crash can never
      // leave more authorised than was left).
      try {
        await this.tails.save();
      } catch {
        s.paidBlocks -= blocks;
        throw hostError('internal', 'the tail authorisation could not be updated');
      }
    } else {
      // R2: so do an open session's, from its crash tail (the wallet's journal needs the disk
      // for this PAY anyway: a write that fails refuses it, nothing spent).
      try {
        await this.provisionalTail(a.sid, s);
      } catch {
        s.paidBlocks -= blocks;
        throw hostError('internal', 'the crash tail of the session could not be updated');
      }
    }
    try {
      // Refused at once (`rate-limited:`, nothing spent) while a melt, a restore, a reissue or a
      // settle is pending or running at this mint, or once the PAY has waited too long for its
      // turn there (the gate's rules): how long depends on the journal entries left at the mint,
      // read at its turn (round 4), and on whether the wallet is seeded (W8a).
      const mint = a.seeder.mint;
      const marked = this.gate.refusal(mint);
      if (marked !== undefined) throw marked;
      // W8a: the mint loaded and its keyset probed BEFORE the turn (spends nothing): neither
      // round trip then falls inside the build, which the belt below leaves out. Its time counts
      // against the belt all the same (the clock started when the request arrived).
      await this.wallet.prepare(mint).catch((e: unknown) => {
        this.open(); // closed meanwhile: said so, not as the closed wallet's refusal
        throw e;
      });
      const seeded = this.seeded !== undefined;
      const startBy = async (): Promise<number> =>
        payBuildStartByMs((await this.store.pending(mint)).length, this.loaded.has(mint), seeded);
      return await this.gate.pay(
        mint,
        arrived,
        async () => {
          // The turn may have come after a sign-out or the session's end: spend nothing then.
          this.open();
          const still = tail === undefined ? this.sessions.get(a.sid) : this.tails.get(a.sid);
          if (still !== s)
            throw hostError('session-closed', 'the play session closed before the PAY was built');
          this.building.set(mint, { arrived, sends: 0 });
          try {
            return await this.viewer.pay(a.range, a.seeder, p, { carryIn: a.carryIn });
          } finally {
            this.building.delete(mint);
            // Issue #2: the mint the next PAY draws from (an auto top-up checks it; never awaited).
            this.paidAt(a.seeder.mint);
          }
        },
        startBy,
      );
    } catch (err) {
      s.paidBlocks -= blocks;
      // The blocks go back to the tail's budget on disk — unless the plane closed while the PAY
      // waited for its turn: its book is then closed and writes nothing (fix round 7), so the
      // next plane's book, which owns the file by now, is never overwritten with this one.
      if (tail !== undefined) void this.tails.save().catch(() => undefined);
      // R2: and to an open session's crash tail — only while it is still open (a closed one's
      // entry is its ordinary tail now, or gone: never written back as provisional).
      else if (this.sessions.get(a.sid) === s)
        void this.provisionalTail(a.sid, s).catch(() => undefined);
      if (err instanceof walletMod.WalletError && err.code === 'insufficient-funds')
        throw hostError('no-balance', 'not enough sats at this mint to keep streaming');
      throw err;
    }
  }

  /**
   * W8a: a send of the PAY build in flight at its mint (the viewer engine's only way to spend),
   * bounded (`SendBound`): asked again when its turn at the mint comes in core — past what is left
   * of the worker's deadline for this send and the ones after it, it is refused with nothing spent
   * — and never run again after a NUT-13 counter collision. A send outside a PAY build is refused.
   */
  private paySend(amount: Sats, opts: Parameters<Wallet['send']>[1]): Promise<LockedProofSet> {
    const b = this.building.get(opts.mint);
    if (b === undefined)
      return Promise.reject(hostError('forbidden', 'a payment outside a PAY build'));
    return this.wallet.send(amount, {
      ...opts,
      bound: { onTurn: () => this.sendTurn(opts.mint, b) },
    });
  }

  /** `SendBound.onTurn` of a PAY's send (see `paySend`): throws to refuse it. */
  private async sendTurn(mint: MintUrl, b: Building): Promise<void> {
    this.open();
    const left = Math.max(1, PAY_BUILD_SENDS - b.sends);
    b.sends++;
    const limit = sendStartByMs(
      (await this.store.pending(mint)).length,
      this.loaded.has(mint),
      this.seeded !== undefined,
      left,
    );
    // `!(… <= limit)`: a NaN bound refuses.
    if (!(this.gate.now() - b.arrived <= limit)) throw new GateRefusal(PAY_TOO_LATE);
  }

  /** R2: `sid`'s crash tail — at most what the open session `s` has left (`tails.ts`). */
  private provisionalTail(sid: SessionId, s: SessionBudget): Promise<void> {
    return this.tails.provisional({
      sid,
      core: s.core,
      first: s.first,
      last: s.last,
      policy: s.policy,
      budgetBlocks: s.budgetBlocks - s.paidBlocks,
    });
  }

  /**
   * Keep `s`'s tail (see `revokeSession`): at most what it had left. It replaces the session's
   * crash tail (R2); nothing left unpaid drops that.
   */
  private keepTail(sid: SessionId, s: SessionBudget, unpaid: number | null): Promise<void> {
    const left = s.budgetBlocks - s.paidBlocks;
    const want =
      unpaid === null
        ? left
        : Number.isSafeInteger(unpaid) && unpaid > 0
          ? Math.min(unpaid, left)
          : 0;
    if (want < 1)
      return this.tails.drop(sid).catch(() => {
        this.o.log.warn('the crash tail of a closed session could not be removed');
      });
    return this.tails
      .add({
        sid,
        core: s.core,
        first: s.first,
        last: s.last,
        policy: s.policy,
        budgetBlocks: want,
      })
      .catch(() => {
        this.o.log.warn('a tail authorisation could not be written (not payable after a restart)');
      });
  }

  private paidAt(mint: MintUrl): void {
    const hook = this.o.onPayment;
    if (hook === undefined) return;
    // A top-up check never breaks a payment: a throw — or an async hook's rejection, which a
    // `try` would not see (an async function passes for a `void` one) — is swallowed here.
    void Promise.resolve()
      .then(() => hook(mint))
      .catch(() => undefined);
  }

  private async payHello(
    a: HostMethodTable['pay.hello'][0],
  ): Promise<HostMethodTable['pay.hello'][1]> {
    this.open();
    const ev = await this.o.signer.signEvent({
      kind: PAY_HELLO_KIND,
      created_at: this.now(),
      tags: [['challenge', a.challenge]],
      content: '',
    });
    return { pubkey: ev.pubkey, createdAt: ev.created_at as UnixSeconds, signature: ev.sig };
  }

  // ---- seller ----------------------------------------------------------------------------

  private ownMint(mint: MintUrl): void {
    this.open();
    if (!this.mints.includes(mint)) throw hostError('forbidden', 'not a mint this wallet uses');
  }

  private async sellerKeyset(
    a: HostMethodTable['seller.keyset'][0],
  ): Promise<HostMethodTable['seller.keyset'][1]> {
    if (!this.mints.includes(a.mint)) return null;
    return (await this.keyset(a.mint, a.id)) ?? null;
  }

  private async sellerRedeem(a: HostMethodTable['seller.redeem'][0]): Promise<RedeemResult> {
    this.ownMint(a.mint);
    try {
      return { ok: true, sats: await this.wallet.receive(a) };
    } catch (err) {
      return {
        ok: false,
        spent: err instanceof walletMod.WalletError && err.code === 'spent',
      };
    }
  }

  private async sellerNutzap(a: HostMethodTable['seller.nutzap'][0]): Promise<undefined> {
    this.ownMint(a.set.mint);
    // The user's own video: the creator share is ours — redeem it rather than nutzap ourselves.
    if (a.set.lockedTo.toLowerCase() === this.p2pk.toLowerCase()) {
      await this.wallet.receive(a.set);
      return undefined;
    }
    const creator = this.creators.get(a.set.lockedTo.toLowerCase());
    if (creator === undefined)
      throw hostError('not-found', 'no creator known for this share yet (retried next flush)');
    await nostr.nutzapPublisher({
      signer: this.o.signer,
      pool: this.o.pool,
      relays: writeRelays(this.o.relays()),
      recipientFor: () => creator,
    })(a.set, { core: a.core });
    return undefined;
  }

  private open(): void {
    if (this.closed) throw hostError('payments-unavailable', 'the wallet is locked');
  }
}

function readRelays(r: readonly RelayConfig[]): RelayUrl[] {
  return r.filter((x) => x.read).map((x) => x.url);
}

function writeRelays(r: readonly RelayConfig[]): RelayUrl[] {
  return r.filter((x) => x.write).map((x) => x.url);
}

/** The NIP-60 store's relay port over the host's pool (write relays out, read relays in). */
function nip60Relays(
  pool: nostr.PoolLike,
  relays: () => readonly RelayConfig[],
): walletMod.Nip60Relays {
  return {
    publish: async (ev: NostrEvent) => {
      const res = await pool.publish(writeRelays(relays()), ev);
      if (!res.some((x) => x.ok))
        throw hostError('relay-down', 'no relay accepted the wallet event');
    },
    query: async (filter: NostrFilter) => {
      const raw = await pool.query(readRelays(relays()), filter, { maxWaitMs: 5000 });
      const out: NostrEvent[] = [];
      for (const r of raw) {
        const ev = nostr.verifyIncoming(r);
        if (ev !== null) out.push(ev);
      }
      return out;
    },
  };
}
