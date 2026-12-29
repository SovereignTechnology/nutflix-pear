/**
 * PeerSession — one replication connection, as the seeder sees it.
 *
 * Identity: the Noise public key (transport, known at handshake) and, once `pay/1` `HELLO`
 * binds one, the Nostr pubkey (payment identity). Accounting always goes to the
 * `PaymentEngineSeeder` under `accountId()`; before `HELLO` that is the Noise key hex used
 * *as* the pubkey string (same 32-byte hex shape — the provisional identity of ADR 0004
 * (d)), and on `bindPubkey()` the engine moves that accounting onto the real pubkey with
 * `rebind(noiseHex, pubkey)` (per-core counts included, provisional entry dropped). A
 * viewer that never sends `HELLO` is therefore cut after `windowBlocks` like any other
 * non-payer.
 *
 * The cut (spike S-A, ADR 0003): `onUpload()` is called synchronously from Hypercore's
 * `upload` event, calls `recordUpload(id, {core, index..index}, pricing)` (synchronous by
 * contract; v5 records the block INDEX, ADR 0010), and if the returned window has
 * `outstanding > windowBlocks` bans (ban list + engine + hyperswarm `PeerInfo`) and destroys
 * the stream IN THE SAME TICK. No `await` anywhere on that path.
 */
import type {
  CoreKeyHex,
  MuxLike,
  NostrPubkey,
  PayMessage,
  PaymentEngineSeeder,
  PayProtocolEvents,
  PeerWindow,
  PricePolicy,
  VerifyResult,
} from '@sovit/core';

/** v5: what `recordUpload` needs of a core's policy (its effective window). */
export type UploadPricing = Pick<PricePolicy, 'satsPerBlock' | 'minPaySats'>;

const UNPRICED: UploadPricing = { satsPerBlock: 0 as PricePolicy['satsPerBlock'] };
import type { ReplicationStream } from 'hypercore';
import type { PeerInfo } from 'hyperswarm';

import type { Logger } from '../log/logger.js';
import type { BanList } from '../store/ban-list.js';
import { toHex } from '../util/hex.js';

export type CutReason = Parameters<PayProtocolEvents['close']>[0];

export interface PeerSessionInfo {
  readonly noiseKeyHex: string;
  readonly pubkey: NostrPubkey | null;
  readonly uploadedBlocks: number;
  readonly uploadedBytes: number;
  readonly openedAt: number;
  readonly cutReason: CutReason | null;
  readonly closed: boolean;
  readonly window: PeerWindow | undefined;
}

export interface PeerSessionOptions {
  /**
   * `false` while this seeder must not take on more PAYs (its queue of accepted-but-unredeemed
   * PAYs is at its cap — a mint outage): the next block is not sent, the session is cut ('local',
   * no ban). Checked on every upload, before anything is recorded.
   */
  readonly accepting?: () => boolean;
  /**
   * ADR 0015: cores served OUTSIDE payment (a creator's profile core: thumbnails, avatars). Their
   * blocks are sent without `recordUpload`, without the window check, and never trip the
   * pending-PAY back-pressure; `beforeBlock` still runs (the seeder says `PRICE { free: true }`).
   * Default: none.
   */
  readonly isFree?: (core: CoreKeyHex) => boolean;
  readonly noiseKey: Uint8Array;
  readonly stream: ReplicationStream;
  readonly engine: PaymentEngineSeeder;
  readonly banList: BanList;
  readonly logger: Logger;
  /** hyperswarm PeerInfo when the connection came through the swarm; `ban(true)` target. */
  readonly peerInfo?: PeerInfo | null;
  readonly now?: () => number;
  /** v5: the price of a core, for the engine's effective window. Default: unpriced. */
  readonly pricing?: (core: CoreKeyHex) => UploadPricing;
  /** Called exactly once when the underlying stream closes (after any cut). */
  readonly onClose?: (session: PeerSession) => void;
  /**
   * Called when this session is about to bind `pubkey` (a verified HELLO), BEFORE the engine
   * rebind. The registry cuts any other live session holding the same pubkey there: the engine
   * keeps one creator carry per pubkey × core, so two live channels would fight over it (a
   * reconnect while the old connection lingers — found by the real-mint lane).
   */
  readonly onBind?: (session: PeerSession, pubkey: NostrPubkey) => void;
  /**
   * Called synchronously before EVERY block this session sends — free (`free: true`, before the
   * free early return) or counted (after the back-pressure check, before `recordUpload` and the
   * window check) — BEFORE it is written to the wire (spike S-A). Where the seeder announces the
   * core's terms (contracts v6 amendment, rule 1): a `PRICE` sent here precedes the block on the
   * same Protomux stream. The seeder dedupes per session; this hook only says what is served.
   * `nextIndexFor(core)` still excludes the block being sent (the `effectiveFromBlock` to use).
   * If it throws, the block is NOT sent: the session is cut (`local`, no ban) in the same tick —
   * a block never goes out without its terms.
   */
  readonly beforeBlock?: (session: PeerSession, core: CoreKeyHex, free: boolean) => void;
}

export class PeerSession {
  readonly noiseKey: Uint8Array;
  readonly noiseKeyHex: string;
  readonly stream: ReplicationStream;
  readonly openedAt: number;

  private pubkeyBound: NostrPubkey | null = null;
  private provisionalUploads = 0;
  private uploaded = 0;
  private uploadedBytesTotal = 0;
  private readonly coresUploaded = new Set<string>();
  /** core → one past the highest block index sent (the `effectiveFromBlock` of a PRICE). */
  private readonly nextIndex = new Map<string, number>();
  private readonly pricing: (core: CoreKeyHex) => UploadPricing;
  private cutWith: CutReason | null = null;
  private isClosed = false;
  private readonly engine: PaymentEngineSeeder;
  private readonly banList: BanList;
  private readonly log: Logger;
  private readonly peerInfo: PeerInfo | null;
  private readonly onBind: ((session: PeerSession, pubkey: NostrPubkey) => void) | undefined;
  private readonly beforeBlock: PeerSessionOptions['beforeBlock'];
  private readonly accepting: PeerSessionOptions['accepting'];
  private readonly isFree: PeerSessionOptions['isFree'];

  constructor(opts: PeerSessionOptions) {
    this.noiseKey = opts.noiseKey;
    this.noiseKeyHex = toHex(opts.noiseKey);
    this.stream = opts.stream;
    this.engine = opts.engine;
    this.banList = opts.banList;
    this.peerInfo = opts.peerInfo ?? null;
    this.pricing = opts.pricing ?? ((): UploadPricing => UNPRICED);
    this.openedAt = (opts.now ?? Date.now)();
    this.log = opts.logger.child({ noiseKey: this.noiseKeyHex });
    this.onBind = opts.onBind;
    this.beforeBlock = opts.beforeBlock;
    this.accepting = opts.accepting;
    this.isFree = opts.isFree;
    this.stream.once('close', () => {
      this.isClosed = true;
      opts.onClose?.(this);
    });
  }

  get pubkey(): NostrPubkey | null {
    return this.pubkeyBound;
  }

  get closed(): boolean {
    return this.isClosed;
  }

  /**
   * Whether the engine has banned this peer's account — whatever reason code the PAY that did it
   * carried (`peer-banned`, `double-spend`, or `bad-dleq` for a DLEQ forged against a known
   * keyset). The pay bridge cuts on it after sending the ACK.
   */
  get engineBanned(): boolean {
    return this.engine.isBanned(this.accountId());
  }

  get cutReason(): CutReason | null {
    return this.cutWith;
  }

  get uploadedBlocks(): number {
    return this.uploaded;
  }

  /** Distinct cores this session has uploaded at least one block from (hex keys). */
  get uploadedCores(): ReadonlySet<string> {
    return this.coresUploaded;
  }

  /** One past the highest block index of `core` sent on this session (0 if none). */
  nextIndexFor(core: string): number {
    return this.nextIndex.get(core) ?? 0;
  }

  /**
   * The `Protomux` instance of this connection, when the stream went through Hypercore's
   * `createProtocolStream()` (every `Seeder.replicate()` / swarm stream does). This is what
   * a `PayProtocol` attaches to; `null` on a stream that carries no muxer.
   */
  get mux(): MuxLike | null {
    const m: unknown = this.stream.noiseStream.userData;
    return isMuxLike(m) ? m : null;
  }

  /** Identity the PaymentEngine accounts under. See the module comment. */
  accountId(): NostrPubkey {
    return this.pubkeyBound ?? (this.noiseKeyHex as NostrPubkey);
  }

  info(): PeerSessionInfo {
    return {
      noiseKeyHex: this.noiseKeyHex,
      pubkey: this.pubkeyBound,
      uploadedBlocks: this.uploaded,
      uploadedBytes: this.uploadedBytesTotal,
      openedAt: this.openedAt,
      cutReason: this.cutWith,
      closed: this.isClosed,
      window: this.engine.window(this.accountId()),
    };
  }

  /**
   * SYNCHRONOUS. Called from inside Hypercore's `upload` handler, before the block is
   * written to the wire. Returns the post-update window.
   */
  onUpload(coreKeyHex: string, index: number, byteLength: number): PeerWindow | null {
    if (this.cutWith !== null || this.isClosed) return null;
    // ADR 0015: a free core's block is not a sale — nothing to record, no window. Its terms are
    // still announced first (`PRICE { free: true }`, v6 amendment).
    if (this.isFree?.(coreKeyHex as CoreKeyHex) === true) {
      if (!this.announce(coreKeyHex, true)) return null;
      this.uploadedBytesTotal += byteLength; // bytes sent, but not a sold block
      return this.engine.window(this.accountId()) ?? null;
    }
    if (this.accepting !== undefined && !this.accepting()) {
      // Back-pressure, not a verdict on the peer: it may come back once the queue drains.
      this.log.warn('pending-PAY queue full — not serving, cutting the session');
      this.cut('local');
      return null;
    }
    // The core's terms first (v6 amendment, rule 1); a block whose terms cannot be said is not sent.
    if (!this.announce(coreKeyHex, false)) return null;
    this.uploaded++;
    this.uploadedBytesTotal += byteLength;
    this.coresUploaded.add(coreKeyHex);
    this.nextIndex.set(coreKeyHex, Math.max(this.nextIndexFor(coreKeyHex), index + 1));
    if (this.pubkeyBound === null) this.provisionalUploads++;
    // v5 (ADR 0010): the block INDEX travels, so `range-not-uploaded` is exact per block
    // (seeks, several seeders); the core's price sets the effective window. The window
    // itself stays per peer, summed over cores.
    const core = coreKeyHex as CoreKeyHex;
    const w = this.engine.recordUpload(
      this.accountId(),
      { core, fromBlock: index, toBlock: index },
      this.pricing(core),
    );
    if (w.outstanding > w.windowBlocks) {
      this.log.warn('window exceeded — cutting', {
        core: coreKeyHex,
        index,
        outstanding: w.outstanding,
        windowBlocks: w.windowBlocks,
      });
      this.cut('window-exceeded');
    }
    return w;
  }

  /**
   * `beforeBlock`. Fails closed: a hook that throws means this block's terms were not said, so
   * the session is cut (`local`, no ban — a local fault, not the peer's) before the block is
   * written, and `false` tells `onUpload` to record nothing.
   */
  private announce(core: string, free: boolean): boolean {
    if (this.beforeBlock === undefined) return true;
    try {
      this.beforeBlock(this, core as CoreKeyHex, free);
      return true;
    } catch (err) {
      this.log.error('before-block hook threw — not sending the block', { error: err });
      this.cut('local');
      return false;
    }
  }

  /**
   * Bind the Nostr pubkey from a verified `HELLO`. Refuses (and cuts) a banned pubkey.
   * Moves the provisional accounting (blocks uploaded before the bind, per core) onto
   * `pubkey` with `engine.rebind()` (ADR 0004 (d)): the engine SUMS it into any window the
   * pubkey already has from another session, drops the provisional entry, and — if the
   * merged `outstanding` crosses the window — bans and fires `onWindowExceeded`
   * synchronously, exactly like `recordUpload`. The seeder's `onWindowExceeded`
   * subscription then cuts this session before `rebind` even returns; the check below is
   * belt and braces for an engine without listeners.
   */
  bindPubkey(pubkey: NostrPubkey): boolean {
    if (this.cutWith !== null || this.isClosed) return false;
    if (this.banList.isPubkeyBanned(pubkey) || this.engine.isBanned(pubkey)) {
      this.log.warn('banned pubkey attempted HELLO — cutting', { pubkey });
      this.pubkeyBound = pubkey;
      this.cut('banned');
      return false;
    }
    if (this.pubkeyBound !== null && this.pubkeyBound !== pubkey) {
      this.log.warn('pubkey rebind attempt — cutting', { pubkey, bound: this.pubkeyBound });
      this.cut('protocol-error');
      return false;
    }
    const alreadyBound = this.pubkeyBound === pubkey;
    this.pubkeyBound = pubkey;
    const provisional = this.provisionalUploads;
    this.provisionalUploads = 0;
    if (!alreadyBound) {
      // The newest channel of a pubkey wins: older live sessions of it are cut first.
      try {
        this.onBind?.(this, pubkey);
      } catch {
        // the registry's hook failing must not stop the bind
      }
      const w = this.engine.rebind(this.noiseKeyHex as NostrPubkey, pubkey);
      if (w.outstanding > w.windowBlocks) {
        this.cut('window-exceeded');
        return false;
      }
      if (w.banned) {
        // A ban carried over by the merge (engine-side state we could not see above).
        this.cut('banned');
        return false;
      }
    }
    this.log.info('pubkey bound', { pubkey, provisionalBlocks: provisional });
    return true;
  }

  /** Seeder-side `PAY` handling: offline verification via the engine (invariant 4). */
  async verifyPay(msg: PayMessage, policy: PricePolicy): Promise<VerifyResult> {
    if (this.cutWith !== null || this.isClosed)
      return { ok: false, reason: 'peer-banned', detail: 'session cut' };
    const r = await this.engine.verify(this.accountId(), msg, policy);
    if (r.ok) this.log.debug('PAY accepted', { blocks: r.blocks, credited: r.credited });
    else this.log.info('PAY rejected', { reason: r.reason, detail: r.detail });
    return r;
  }

  /**
   * Cut this peer. Synchronous, idempotent. For `window-exceeded` and `banned` the peer is
   * banned on both keys (ban list, engine, hyperswarm PeerInfo) BEFORE the destroy so it
   * cannot reconnect (S-A finding 6). Other reasons just drop the connection.
   */
  cut(reason: CutReason): void {
    const banning = reason === 'window-exceeded' || reason === 'banned';
    if (this.cutWith !== null) {
      // The check of its last PAY may end only now.
      if (banning && this.engineBanned) this.saveBan(reason);
      return;
    }
    this.cutWith = reason;
    if (banning) this.saveBan(reason);
    this.log.info('cut', { reason, pubkey: this.pubkeyBound, banned: banning });
    if (!this.stream.destroyed) this.stream.destroy();
  }

  private saveBan(reason: CutReason): void {
    const pubkey = this.pubkeyBound;
    // Record it if the account or the Noise key is not banned yet; an account keeps its reason.
    const prior = pubkey !== null ? this.banList.entryFor(pubkey) : undefined;
    const known = pubkey === null || prior !== undefined;
    if (!known || !this.banList.isNoiseBanned(this.noiseKey)) {
      this.banList.ban({ pubkey, noiseKey: this.noiseKey, reason: prior?.reason ?? reason });
    }
    const id = this.accountId();
    if (!this.engine.isBanned(id)) this.engine.ban(id, reason, this.noiseKey);
    this.peerInfo?.ban(true);
  }
}

/** Structural check for the contract's `MuxLike` (a protomux instance has `createChannel`). */
function isMuxLike(x: unknown): x is MuxLike {
  return (
    typeof x === 'object' &&
    x !== null &&
    typeof (x as { createChannel?: unknown }).createChannel === 'function'
  );
}
