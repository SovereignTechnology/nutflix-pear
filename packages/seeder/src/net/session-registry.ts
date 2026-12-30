/**
 * Maps Noise key → PeerSession, applies admission control (ban list, rate limits, stream
 * cap) and attaches the `upload` gate to every seeded core.
 */
import type { CoreKeyHex, NostrPubkey, PaymentEngineSeeder } from '@sovit/core';
import type Hypercore from 'hypercore';
import type { ReplicationPeer, ReplicationStream } from 'hypercore';
import type { PeerInfo } from 'hyperswarm';

import type { Logger } from '../log/logger.js';
import type { BanList } from '../store/ban-list.js';
import { toHex } from '../util/hex.js';
import { PeerSession, type UploadPricing } from './peer-session.js';
import type { RateLimiter } from './rate-limit.js';

export type SessionEvent =
  | { readonly type: 'open'; readonly session: PeerSession }
  | { readonly type: 'close'; readonly session: PeerSession }
  | {
      readonly type: 'refused';
      readonly noiseKeyHex: string;
      readonly reason: 'banned' | 'global-cap' | 'per-key-cap' | 'connect-rate';
    };

export interface SessionRegistryOptions {
  readonly engine: PaymentEngineSeeder;
  readonly banList: BanList;
  readonly rateLimiter: RateLimiter;
  readonly logger: Logger;
  readonly now?: () => number;
  /**
   * v5: the price of a core, for the engine's effective window (`recordUpload`). Default:
   * unpriced (`{ satsPerBlock: 0 }` → the configured window).
   */
  readonly pricing?: (core: CoreKeyHex) => UploadPricing;
  /** Forwarded to every session (`PeerSessionOptions.beforeBlock`). */
  readonly beforeBlock?: (session: PeerSession, core: CoreKeyHex, free: boolean) => void;
  /** Forwarded to every session (`PeerSessionOptions.accepting`: the pending-PAY cap). */
  readonly accepting?: () => boolean;
  /** Forwarded to every session (`PeerSessionOptions.isFree`: ADR 0015 free cores). */
  readonly isFree?: (core: CoreKeyHex) => boolean;
  /**
   * A remote opened a gated core on an admitted session's stream (Hypercore's `peer-add`: both
   * ends of the core's replication channel are open), before it has asked for any block. Where the
   * seeder says the core's terms unprompted (contracts v6 amendment, rule 1; ADR 0015's viewer asks
   * a peer for an image block only after its `PRICE { free: true }`). Runs inside Hypercore's
   * channel-open handler: what it throws is caught and logged here, never let into Hypercore (the
   * seeder's `beforeBlock` still says the terms before the first block, and fails closed).
   */
  readonly onPeerAdd?: (session: PeerSession, core: CoreKeyHex) => void;
}

export class SessionRegistry {
  private readonly byNoise = new Map<string, PeerSession>();
  /** Every session whose stream is still open (a same-key reconnect replaces `byNoise` only). */
  private readonly live = new Set<PeerSession>();
  private closed = false;
  private readonly listeners = new Set<(e: SessionEvent) => void>();
  private readonly engine: PaymentEngineSeeder;
  private readonly banList: BanList;
  private readonly rateLimiter: RateLimiter;
  private readonly log: Logger;
  private readonly now: (() => number) | undefined;
  private readonly pricing: ((core: CoreKeyHex) => UploadPricing) | undefined;
  private readonly beforeBlock: SessionRegistryOptions['beforeBlock'];
  private readonly accepting: SessionRegistryOptions['accepting'];
  private readonly isFree: SessionRegistryOptions['isFree'];
  private readonly onPeerAdd: SessionRegistryOptions['onPeerAdd'];

  constructor(opts: SessionRegistryOptions) {
    this.engine = opts.engine;
    this.banList = opts.banList;
    this.rateLimiter = opts.rateLimiter;
    this.log = opts.logger;
    this.now = opts.now;
    this.beforeBlock = opts.beforeBlock;
    this.accepting = opts.accepting;
    this.isFree = opts.isFree;
    this.onPeerAdd = opts.onPeerAdd;
    this.pricing = opts.pricing;
  }

  on(cb: (e: SessionEvent) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  get size(): number {
    return this.byNoise.size;
  }

  get(noiseKey: Uint8Array | string): PeerSession | undefined {
    return this.byNoise.get(typeof noiseKey === 'string' ? noiseKey : toHex(noiseKey));
  }

  /** The current session of each Noise key. */
  all(): readonly PeerSession[] {
    return [...this.byNoise.values()];
  }

  /** Every session whose stream is still open, also one that a same-key reconnect has replaced. */
  open(): readonly PeerSession[] {
    return [...this.live];
  }

  /** The open sessions bound to `pubkey`, or provisionally accounted as it (a Noise key in hex). */
  find(pubkey: NostrPubkey): readonly PeerSession[] {
    return this.open().filter((s) => s.pubkey === pubkey || s.noiseKeyHex === pubkey);
  }

  /**
   * Admit a connection whose Noise handshake has completed. Refuses (destroys) when the
   * Noise key is banned or a rate limit / cap is hit, or after `closeAll()`, and ignores a stream
   * that has closed already. Returns the session or `null`.
   */
  admit(stream: ReplicationStream, peerInfo: PeerInfo | null = null): PeerSession | null {
    const noiseKey = stream.remotePublicKey;
    if (noiseKey === null) {
      stream.destroy(new Error('admit before handshake'));
      return null;
    }
    const hex = toHex(noiseKey);
    const existing = this.byNoise.get(hex);
    if (existing?.stream === stream) return existing;
    // Its `close` has been: a slot taken now would never be given back.
    if (stream.destroyed) return null;
    if (this.closed) {
      stream.destroy();
      return null;
    }

    if (this.banList.isNoiseBanned(hex)) {
      this.log.info('refused banned noise key', { noiseKey: hex });
      peerInfo?.ban(true);
      stream.destroy();
      this.emit({ type: 'refused', noiseKeyHex: hex, reason: 'banned' });
      return null;
    }
    const admitted = this.rateLimiter.admit(hex);
    if (!admitted.ok) {
      this.log.warn('refused by rate limit', { noiseKey: hex, reason: admitted.reason });
      stream.destroy();
      this.emit({ type: 'refused', noiseKeyHex: hex, reason: admitted.reason });
      return null;
    }
    // A second stream from the same key replaces the registry entry (per-key cap decides
    // how many may be live); the old session keeps running until its own stream closes.
    const session = new PeerSession({
      engine: this.engine,
      banList: this.banList,
      logger: this.log,
      noiseKey,
      stream,
      peerInfo,
      ...(this.now ? { now: this.now } : {}),
      ...(this.pricing ? { pricing: this.pricing } : {}),
      ...(this.beforeBlock ? { beforeBlock: this.beforeBlock } : {}),
      ...(this.accepting ? { accepting: this.accepting } : {}),
      ...(this.isFree ? { isFree: this.isFree } : {}),
      onClose: (s) => {
        admitted.release();
        this.live.delete(s);
        if (this.byNoise.get(hex) === s) this.byNoise.delete(hex);
        this.emit({ type: 'close', session: s });
      },
      onBind: (s, pubkey) => {
        this.supersede(s, pubkey);
      },
    });
    this.live.add(session);
    this.byNoise.set(hex, session);
    this.emit({ type: 'open', session });
    return session;
  }

  /**
   * `session` is binding `pubkey`: every OTHER live session of that pubkey is cut, without a ban
   * (a reconnect whose old connection has not closed yet). One pay/1 channel per pubkey keeps the
   * engine's per-pubkey carry unambiguous (security review F27).
   */
  private supersede(session: PeerSession, pubkey: NostrPubkey): void {
    for (const other of [...this.live]) {
      if (other === session || other.pubkey !== pubkey || other.closed) continue;
      this.log.info('an older session of this peer is superseded — cutting', {
        noiseKey: other.noiseKeyHex,
      });
      other.cut('local');
    }
  }

  /**
   * Attach the synchronous upload gate to a core. Every `upload` event resolves the peer's
   * session by Noise key and forwards to `session.onUpload()`. Every `peer-add` (the remote opened
   * the core) goes to `onPeerAdd` with the session of that stream — looked up, never admitted
   * (a stream that was not admitted carries no `pay/1` to say anything on). Returns a detach
   * function.
   */
  attachUploadGate(core: Hypercore): () => void {
    const coreKeyHex = toHex(core.key);
    const handler = (index: number, byteLength: number, peer: ReplicationPeer): void => {
      const session = this.resolvePeer(peer);
      if (session === null) return;
      session.onUpload(coreKeyHex, index, byteLength);
    };
    const onPeer = (peer: ReplicationPeer): void => {
      const session = this.sessionOf(peer);
      if (session === null) return;
      this.peerAdded(session, coreKeyHex as CoreKeyHex);
    };
    core.on('upload', handler);
    core.on('peer-add', onPeer);
    return () => {
      core.off('upload', handler);
      core.off('peer-add', onPeer);
    };
  }

  /**
   * The live, admitted session a replication peer belongs to: the one on the SAME stream (a second
   * connection from the same Noise key is another session, and a core paired on the old one is not
   * the new one's). `null` when none — never admits.
   */
  sessionOf(peer: ReplicationPeer): PeerSession | null {
    const found = this.byNoise.get(toHex(peer.remotePublicKey));
    if (found !== undefined && !found.closed && found.stream === peer.stream) return found;
    for (const s of this.live) if (!s.closed && s.stream === peer.stream) return s;
    return null;
  }

  /** The live sessions on whose streams `core` is paired now (`core.peers`), each once. */
  pairedSessions(core: Hypercore): readonly PeerSession[] {
    const out = new Set<PeerSession>();
    for (const peer of core.peers) {
      const s = this.sessionOf(peer);
      if (s !== null) out.add(s);
    }
    return [...out];
  }

  /** `onPeerAdd`, contained: nothing it throws reaches Hypercore's channel-open handler. */
  private peerAdded(session: PeerSession, core: CoreKeyHex): void {
    if (this.onPeerAdd === undefined) return;
    try {
      this.onPeerAdd(session, core);
    } catch (err) {
      this.log.error('peer-add hook threw', { error: err });
    }
  }

  /** Cut every session bound to (or provisionally accounted as) `pubkey`. */
  cutPubkey(pubkey: NostrPubkey, reason: 'window-exceeded' | 'banned'): number {
    let n = 0;
    for (const s of this.find(pubkey)) {
      s.cut(reason);
      n++;
    }
    return n;
  }

  /** Cut every session, without a ban, and admit no more: no block is sent and no PAY taken. */
  closeAll(): void {
    this.closed = true;
    for (const s of [...this.live]) s.cut('local');
  }

  /**
   * A peer whose stream was never admitted (e.g. a replication stream handed to
   * `Corestore.replicate()` directly, bypassing the swarm) gets a session on first upload
   * — through the same admission rules, so a banned or rate-limited key is still cut
   * before its first block leaves.
   */
  private resolvePeer(peer: ReplicationPeer): PeerSession | null {
    const hex = toHex(peer.remotePublicKey);
    const found = this.byNoise.get(hex);
    if (found && !found.closed) return found;
    return this.admit(peer.stream, null);
  }

  private emit(e: SessionEvent): void {
    for (const cb of this.listeners) {
      try {
        cb(e);
      } catch (err) {
        this.log.error('session listener threw', { error: err });
      }
    }
  }
}
