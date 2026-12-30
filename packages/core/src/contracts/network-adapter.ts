import type { CatalogVideo, NfxVideo, PricePolicy, VideoManifest } from './manifest.js';
import type { NostrEvent, Profile, RelayConfig } from './nostr.js';
import type { PeerWindow } from './payment.js';
import type {
  IrohRelayUrl,
  MintUrl,
  NfxAddress,
  NostrEventId,
  NostrPubkey,
  RelayUrl,
  Sats,
  Sha256Hex,
  StunServer,
  TrackerUrl,
  UnixSeconds,
  VideoId,
} from './primitives.js';
import type { SignerStatus } from './signer.js';
import type { Wallet } from './wallet.js';

/**
 * NetworkAdapter — everything the UI is allowed to call (assumption A11, build-plan §2.1).
 *
 * `@sovit/ui` imports nothing else from core at runtime. Two implementations:
 *   - app-desktop: over worker IPC (preload exposes exactly these methods)
 *   - app-web (ADR 0022): NFX only, over Nostr relays, with nfx's web player for playback
 * plus `MockNetworkAdapter` (fixture videos, fake sats) for screens and Storybook.
 *
 * Every method that returns Nostr-derived data returns it already signature-verified.
 */

export type Unsubscribe = () => void;

export interface Page<T> {
  readonly items: readonly T[];
  /** Opaque cursor; `undefined` = no more. */
  readonly next?: string;
}

export interface FeedQuery {
  /**
   * `network` (v13): every free video on the chosen NFX network, newest first, whoever made it.
   * Needs no sign-in. A catalogue with no NFX network enabled returns an empty page.
   */
  readonly source: 'subscriptions' | 'trending' | 'tags' | 'author' | 'shorts' | 'network';
  readonly tags?: readonly string[];
  readonly author?: NostrPubkey;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface Comment {
  readonly id: NostrEventId;
  readonly author: NostrPubkey;
  readonly content: string; // raw; rendered by the markdown subset only
  readonly createdAt: UnixSeconds;
  readonly parent?: NostrEventId;
  readonly reactions: number;
  readonly event: NostrEvent;
}

export interface VideoStats {
  /** Unique paying pubkeys from kind 9321 — labelled "paid views" in the UI. */
  readonly paidViews: number;
  readonly satsToCreator: Sats;
  /** All NIP-25 reactions on the video (likes + dislikes + emoji), newest per pubkey. */
  readonly reactions: number;
  /**
   * v4: `+`/empty reactions, newest per pubkey. Dislikes are always shown (Cameron,
   * 2026-09-23, ADR 0007), so both counts are required.
   */
  readonly likes: number;
  /** v4: `-` reactions, newest per pubkey. */
  readonly dislikes: number;
  /** v4: the signed-in viewer's current reaction, when it is a like or a dislike. */
  readonly myReaction?: 'like' | 'dislike';
  readonly comments: number;
  /**
   * Seeders currently announcing this core (from swarm / 10019). v5 (L6-B request 5):
   * ABSENT = unknown — the adapter has no way to count them yet. Screens gate playback only
   * on a KNOWN 0; `play()` reports the truth either way.
   */
  readonly seedersOnline?: number;
}

/**
 * Core has no DOM lib (it runs on Bare too), so browser objects are typed structurally.
 * Shells narrow these to the real `File` / `Blob` / `MediaSource`.
 */
export interface BlobLike {
  readonly size: number;
  readonly type: string;
  arrayBuffer(): Promise<ArrayBuffer>;
}
export interface FileLike extends BlobLike {
  readonly name: string;
  readonly lastModified: number;
}
/** Marker for a DOM `MediaSource`; the web shell owns the real type. */
export interface MediaSourceLike {
  readonly readyState: 'closed' | 'open' | 'ended';
}

/**
 * v14 (ADR 0022): marker for a DOM `HTMLMediaElement` (a `<video>`), which a screen renders and
 * hands to an `element` source. Core has no DOM lib; the web shell narrows it to the real element.
 */
export interface MediaElementLike {
  readonly currentTime: number;
  readonly paused: boolean;
}

/**
 * v14 (ADR 0022): a source the adapter plays into a media element the screen owns, for a player
 * that drives the element itself (the web client: nfx's player, hls.js and the WebRTC mesh).
 */
export interface ElementPlaySource {
  readonly kind: 'element';
  /**
   * Plays the session into `el` and returns the detach, which stops feeding `el` and leaves the
   * session open; the session's `close()` detaches too. One element at a time: attaching another
   * detaches the first. The screen sets no `src` of its own on `el`.
   */
  attach(el: MediaElementLike): Unsubscribe;
}

/**
 * Spike S-B PASSED: Hypercore 11 + Hyperblobs run in-page over a WebSocket Duplex with an
 * in-memory `hypercore-storage` backend, so the web shell's primary source is
 * `service-worker` (SW answers `<video>` range requests from the in-page core). `mediasource`
 * is the A8 fallback (gateway-served sha256 segments + MSE) and stays available. (ADR 0022 built
 * no in-page Hypercore: the web client plays NFX only, through `element`, v14.)
 */
export type PlaySource =
  | { readonly kind: 'url'; readonly url: string } // desktop: hypercore-blob-server localhost range URL
  | { readonly kind: 'service-worker'; readonly url: string } // web: SW-served range URL from in-page core
  | { readonly kind: 'mediasource'; readonly mediaSource: MediaSourceLike } // web fallback: MSE
  | ElementPlaySource; // v14, web client: the adapter's player drives the screen's element

export interface PlaySession {
  readonly videoId: NostrEventId;
  readonly rendition: string;
  readonly source: PlaySource;
  readonly policy: PricePolicy;
  /** Live per-seeder spend for the peer panel. */
  onPeers(cb: (peers: readonly PeerSpend[]) => void): Unsubscribe;
  /** Live totals for the header chip: sats/min while playing. */
  onSpend(cb: (s: { readonly total: Sats; readonly ratePerMin: Sats }) => void): Unsubscribe;
  /** Prefetch depth in seconds (build-plan §6.2 "buffer = money"). */
  setPrefetchSeconds(sec: number): void;
  /** Pause = stop paying. Must be honoured by the transport, not just the element. */
  pause(): void;
  resume(): void;
  /** Switch rendition at a keyframe; the UI shows the price difference first. */
  switchRendition(label: string): Promise<PlaySession>;
  /**
   * v19 (ADR 0024): where each seeder's connection goes now (`PlaySourceAddress`, kind
   * `hypercore`, `id` = the seeder's pubkey as in `onPeers`). Other hosts' addresses: called only
   * while the viewer has asked to see them, never logged or stored. Absent: the shell cannot say.
   */
  addresses?(): Promise<readonly PlaySourceAddress[]>;
  close(): Promise<void>;
}

/**
 * v19 (ADR 0024): the transport a play's bytes came over, for the "stats for nerds" panel.
 * `origin`: an NFX-05 §6 HTTPS origin; `webrtc`: a mesh peer (NFX-10); `iroh`: an NFX-06 seeder;
 * `hyperdht`: a seeder over HyperDHT (NFX-12); `hypercore`: a paid seeder (Hyperswarm).
 */
export type PlaySourceKind = 'origin' | 'webrtc' | 'iroh' | 'hyperdht' | 'hypercore';

/** v19: at most this many sources are reported on one play (`NfxPlayStats.sources`). */
export const MAX_PLAY_SOURCES = 64 as const;

/**
 * v19 (ADR 0024): one source of a play's bytes. Its `id`, `via` and `label` come from the network
 * (a peer, a tracker or a beacon chose them): a screen shows them as text only.
 */
export interface PlaySourceStat {
  readonly kind: PlaySourceKind;
  /**
   * Who, within the session: an origin's host, or the peer's key or id in full (a WebRTC
   * session key, an iroh endpoint id, a HyperDHT key). A screen shows a short form. At most 64
   * characters of printable ASCII.
   */
  readonly id: string;
  /** What it was found through: a relay or tracker host, `nostr`, `beacon`; `''` none. */
  readonly via: string;
  /** Bytes received from it, and sent to it. */
  readonly bytesDown: number;
  readonly bytesUp: number;
  /** Whole files (segments, playlists) it delivered. */
  readonly files: number;
  /** Whether a connection to it is open now (an origin: whether the play uses it). */
  readonly connected: boolean;
  /** A hint shown beside it, never trusted (e.g. `nutflixd bridge?` for a peer id prefix). */
  readonly label?: string;
}

/**
 * v19 (ADR 0024): a free play's numbers, for the "stats for nerds" panel. Everything but
 * `sources` is optional: a shell reports what it knows.
 */
export interface NfxPlayStats {
  /** Most bytes first, open ones before closed ones; at most `MAX_PLAY_SOURCES`. */
  readonly sources: readonly PlaySourceStat[];
  /** What plays it, e.g. `hls.js 1.7.4 + p2p-media-loader 4.0.0`. */
  readonly engine?: string;
  /** Peer connections open now, and made since the play started. */
  readonly peers?: { readonly connected: number; readonly total: number };
  /** How peers find each other: the kind, and its relays or trackers (hosts). */
  readonly signaling?: {
    readonly kind: 'nostr' | 'trackers';
    readonly endpoints: readonly string[];
    /** Relay sockets open now (Nostr). */
    readonly open?: number;
  };
  /** Files checked against the hash list and accepted, and refused. */
  readonly verified?: number;
  readonly refused?: number;
  /** The player's bandwidth estimate, bits per second. */
  readonly bandwidthEstimate?: number;
  /**
   * v20 (ADR 0025): where the play takes its media segments from: peers first with an origin as
   * the rescue, peers only, or an origin first; how many segments were rescued from an origin;
   * and whether this shell can reach peers at all (`blocked`: it cannot). Absent: not said.
   */
  readonly transport?: {
    readonly source: 'peers-then-https' | 'peers-only' | 'https-first';
    readonly rescues?: number;
    readonly webrtc?: 'ok' | 'blocked';
  };
  /**
   * v23 (ADR 0025, amended 2026-12-29): the start-up files (the hash list, playlists, init
   * segments) that peers sent and that verified, and their bytes, which no source's `bytesDown`
   * counts. Absent: the shell cannot say, or its peers send segments only.
   */
  readonly startFiles?: { readonly files: number; readonly bytes: number };
}

/**
 * v19 (ADR 0024): where an open source's connection goes. **Other hosts' IP addresses**: a shell
 * returns them only from `addresses()`, which a screen calls only while its viewer has asked to
 * see them; neither logs nor stores them.
 */
export interface PlaySourceAddress {
  readonly kind: PlaySourceKind;
  /** `PlaySourceStat.id` (or a paid seeder's pubkey). */
  readonly id: string;
  /**
   * `ip:port` (`[v6]:port`) as the transport reports it; `''` when it hides it (a browser's mDNS
   * name or redacted candidate). At most 64 characters.
   */
  readonly address: string;
  /** `relayed` through a TURN or iroh relay (`via` names it), `direct`, or `unknown`. */
  readonly path: 'direct' | 'relayed' | 'unknown';
  readonly via?: string;
  readonly rttMs?: number;
  /** A transport detail, e.g. a WebRTC candidate type (`srflx/udp`). */
  readonly detail?: string;
}

/** v11 (ADR 0020 slice 5d): one rendition of an NFX video, as its hash list lists it. */
export interface NfxRenditionInfo {
  readonly id: string;
  /** Bits per second, from the hash list. */
  readonly bandwidth: number;
  /** `<width>x<height>`, when listed. */
  readonly resolution?: string;
}

/**
 * v15 (ADR 0022): something that went wrong in a play, for the watch page to say.
 *
 * - `refused`: a file did not match the hash list and was dropped (the play may go on from
 *   another source);
 * - `origin`: an origin's copy of the hash list did not verify, and the next origin was tried;
 * - `stopped`: the play cannot go on (no origin served a hash list that verifies, a media error);
 * - `peers` (v20, ADR 0025): this shell cannot reach any peer (in a browser, WebRTC is switched
 *   off or kept to a proxy), so the video comes from origins alone, or does not play where the
 *   shell takes it from peers only. A screen written before v20 ignores the kind.
 */
export interface NfxPlayProblem {
  readonly kind: 'refused' | 'origin' | 'stopped' | 'peers';
  /** One line for a viewer; it names no key or secret. */
  readonly message: string;
}

/** v15: at most this many problems are kept on a session (`NfxPlaySession.problems`). */
export const MAX_NFX_PLAY_PROBLEMS = 16 as const;

/**
 * v11 (ADR 0020 slice 5d): a free NFX play session. Nothing is paid, so it carries no price,
 * spend or peers, and nothing on it reaches the money plane. Switching rendition is closing it
 * and opening another, unless the session offers `setRendition` (v14).
 */
export interface NfxPlaySession {
  readonly videoId: NfxAddress;
  /** The rendition playing (after a `setRendition`, the one it switched to). */
  readonly rendition: string;
  readonly renditions: readonly NfxRenditionInfo[];
  readonly source: PlaySource;
  /**
   * v14 (ADR 0022): switch to rendition `id` (one of `renditions`) inside this session, the
   * element playing on; it resolves once the switch is under way and rejects `invalid-argument`
   * for an id not listed. Absent: switching is closing this session and opening another
   * (`playNfx(addr, id)`), as before v14.
   */
  setRendition?(id: string): Promise<void>;
  /**
   * v15 (ADR 0022): what went wrong so far, oldest first, at most `MAX_NFX_PLAY_PROBLEMS` (the
   * newest kept). Absent: the session reports none.
   */
  readonly problems?: readonly NfxPlayProblem[];
  /**
   * v20 (ADR 0025): set while the play has nothing to play and waits for a peer to deliver it:
   * `no-peer` when none is connected, `slow` when those connected have not delivered. `null` or
   * absent otherwise. `onChange` tells of a change.
   */
  readonly waiting?: 'no-peer' | 'slow' | null;
  /**
   * v20 (ADR 0025): from now on take this play's segments from peers only (`true`: nothing more
   * is asked of an HTTPS origin for a segment), or from peers first with an origin as the rescue
   * (`false`). The shell keeps the choice for later plays (`NfxSettings.peersOnly`).
   * `NfxPlayStats.transport.source` says which holds. Absent: the play has no such choice (it has
   * no mesh, or its shell fetches from no origin).
   */
  setPeersOnly?(on: boolean): Promise<void>;
  /**
   * v23 (ADR 0025): whether `setPeersOnly` holds now, known before the player is open: a play that
   * waits for its first peer has no `stats` yet, and turning HTTPS back on is its way out. Absent:
   * `NfxPlayStats.transport.source` alone says it.
   */
  readonly peersOnly?: boolean;
  /**
   * v15 (ADR 0022): `cb` is called after `renditions`, `rendition` or `problems` change, for a
   * session that learns them while it plays (an `element` source learns its renditions once
   * attached). Returns the unsubscribe; nothing is called after `close`. Absent: they are fixed
   * when `playNfx` resolves.
   */
  onChange?(cb: () => void): Unsubscribe;
  /**
   * v19 (ADR 0024): the play's numbers now (`NfxPlayStats`), for a panel that polls while it is
   * open. No addresses. Absent: the shell reports none.
   */
  stats?(): Promise<NfxPlayStats>;
  /**
   * v19 (ADR 0024): where each open source's connection goes (`PlaySourceAddress`). Other hosts'
   * addresses: called only while the viewer has asked to see them. Absent: the shell cannot say.
   */
  addresses?(): Promise<readonly PlaySourceAddress[]>;
  /**
   * v21 (ADR 0027, NFX-18): the viewer has played a minute of this video. A shell that keeps
   * (`NetworkAdapter.kept`) records it in the NFX history and keeps the video: it finishes the
   * rendition playing in the background, then seeds it. Resolves the keep's state, or `null` when
   * this device keeps nothing now (the user switched history off, or NFX is off). Rejects
   * `rate-limited` when the hour's budget of new keeps is spent, `forbidden` when the video does
   * not fit in the disk cap. Called at most once per session; a shell may refuse a call made
   * before a minute was played (`invalid-argument`). Absent: the shell keeps nothing.
   */
  markWatched?(): Promise<KeptState | null>;
  close(): Promise<void>;
}

/**
 * v21 (ADR 0027, NFX-18): why this device keeps a free video. `watched`: a minute of it was played;
 * `downloaded`: the user asked for it (Download). A video the user published is kept whole and
 * listed by neither.
 */
export type KeepReason = 'watched' | 'downloaded';

/**
 * v21 (ADR 0027): how far keeping a video got.
 *
 * - `fetching`: its files are being fetched;
 * - `waiting`: in line, for its own play to close, for another keep, for the hour's budget, or for
 *   NFX to be switched on;
 * - `seeding`: at least one rendition is held whole and served to other viewers;
 * - `kept`: held, but not served (seeding free videos is off);
 * - `failed`: stopped short (`error` says why); `kept.retry` tries again.
 */
export type KeptState = 'fetching' | 'waiting' | 'seeding' | 'kept' | 'failed';

/** v21: at most this many kept videos are listed (`kept.list`). */
export const MAX_KEPT_VIDEOS = 4096 as const;

/** v21 (ADR 0027): a free video this device keeps, and how far that got. */
export interface KeptVideo {
  readonly video: NfxAddress;
  /** Each reason once; never empty. */
  readonly reasons: readonly KeepReason[];
  readonly state: KeptState;
  /** The renditions held whole (hash-list rendition ids). */
  readonly held: readonly string[];
  /** The rendition being fetched, and how many of its files (the hash list included) are on disk. */
  readonly filling?: {
    readonly rendition: string;
    readonly done: number;
    readonly total: number;
  };
  /** With `failed`: one line for a viewer. It names no key, address or secret. */
  readonly error?: string;
}

/**
 * v21 (ADR 0027): an entry of the NFX history. `video` is the manifest's current revision, or
 * `null` when it is gone (deleted, or no longer free), so the entry can still be removed.
 */
export interface NfxHistoryItem {
  readonly address: NfxAddress;
  readonly video: NfxVideo | null;
  readonly positionSec: number;
  readonly at: UnixSeconds;
}

/** v21: the most entries the NFX history holds (the oldest go first). */
export const MAX_NFX_HISTORY = 500 as const;

/**
 * v21 (ADR 0027): the videos this device keeps (NFX-18). Absent: the shell keeps nothing (it
 * plays from the network only).
 */
export interface KeptVideos {
  /** Most recently used first, at most `MAX_KEPT_VIDEOS`. */
  list(): Promise<readonly KeptVideo[]>;
  /**
   * Stop keeping `video` for `reason` (absent: for every reason). With no reason left, its files
   * go from this device, unless the user published it. Resolves also when it was not kept.
   */
  remove(video: NfxAddress, reason?: KeepReason): Promise<void>;
  /** Try a `failed` or stalled keep again, from the seeders its beacons name now. */
  retry(video: NfxAddress): Promise<void>;
  /**
   * `cb(video)` after `list()` would answer differently for `video` (at most about once a second
   * per video).
   */
  onChange(cb: (video: NfxAddress) => void): Unsubscribe;
}

export interface PeerSpend {
  readonly pubkey: NostrPubkey;
  readonly sats: Sats;
  readonly ratePerMin: Sats;
  readonly blocks: number;
  readonly latencyMs?: number;
}

export interface UploadInput {
  /**
   * v5 (SE-1, L6-0): Desktop — the renderer passes an opaque FILE TOKEN minted by the main
   * process for a file the user picked, never a path; the host resolves it to a path before
   * the pipeline runs (an unknown token is `file-token-invalid`). Web: a File (the gateway
   * transcodes after the BUD-02 upload, Stage 3).
   */
  readonly file: string | FileLike;
  readonly title: string;
  readonly description: string;
  readonly tags: readonly string[];
  readonly kind: 21 | 22;
  readonly mints: readonly MintUrl[];
  readonly satsPerBlock: Sats;
  readonly split: { readonly seeder: number; readonly creator: number };
  readonly thumbnailChoice?: number | BlobLike;
  /**
   * v8 (ADR 0020): also package this video for NFX — CMAF files named by sha256 and a hash list,
   * kept in the node's NFX store — once the legacy upload has published. Free videos only
   * (`satsPerBlock` 0, issue #15): every boundary refuses `nfx` on a priced video, so the free
   * NFX path never undercuts a paid one. Absent or `false`: legacy only. An NFX failure never
   * fails the legacy upload.
   */
  readonly nfx?: boolean;
  /**
   * v16 (pear #97): the rendition sizes to make, each one of the source's offered sizes
   * (`SourceSizes.sizes`; a size is the short side's lines, so a portrait 1080x1920 video's 720p
   * is 720x1280): whole numbers, unique, at most `MAX_UPLOAD_SIZES`. A size the source does not
   * offer fails the upload (`unsupported-input`, naming the offered ones) before anything is
   * encoded. Absent or empty: one rendition, 720p, or the source's own size when it is smaller.
   * Never upscaled, never above 2160p. NIP-71 and NFX publish the same renditions (one encode
   * serves both).
   */
  readonly sizes?: readonly number[];
  // v6: no `mirrorTo` — media lives on Pear only (Cameron, 2026-09-25); nothing is mirrored to
  // Blossom servers and our manifests name none.
}

/** v16: the most sizes one upload names (every tier, 2160p to 360p, and the source's own). */
export const MAX_UPLOAD_SIZES = 7 as const;
/** v16: the tallest rendition height (and the most `SourceSizes.height` reads). */
export const MAX_UPLOAD_HEIGHT = 2160 as const;

/** v16 (pear #97): one size Studio offers for a source. */
export interface OfferedSize {
  /** Lines of the short side (`720` for 720p). */
  readonly height: number;
  /** The source's own size, which is no tier (Studio labels it "Original"). */
  readonly original: boolean;
  /** H.264 video + audio target, kbps: what a minute of it costs to store and stream. */
  readonly kbps: number;
}

/** v16 (pear #97): what `studio.probe` learns of a video file before it is uploaded. */
export interface SourceSizes {
  /** The source's size: its display short side (rotation applied), even, at most `MAX_UPLOAD_HEIGHT`. */
  readonly height: number;
  /** The sizes it may be published in, tallest first, the original (if any) last. */
  readonly sizes: readonly OfferedSize[];
  readonly durationSec?: number;
}

export type UploadProgress =
  | { readonly stage: 'probing' }
  | { readonly stage: 'transcoding'; readonly rendition: string; readonly percent: number }
  | { readonly stage: 'thumbnails'; readonly candidates: readonly string[] }
  | { readonly stage: 'writing'; readonly rendition: string; readonly percent: number }
  | { readonly stage: 'publishing' }
  | { readonly stage: 'done'; readonly video: VideoManifest }
  | { readonly stage: 'error'; readonly message: string };

export interface SeederStatus {
  readonly enabled: boolean;
  readonly pubkey: NostrPubkey;
  readonly videos: number;
  readonly bytesStored: number;
  readonly diskCapBytes: number;
  readonly peers: readonly PeerWindow[];
  readonly earned: {
    readonly total: Sats;
    readonly unswapped: Sats;
    readonly byMint: ReadonlyMap<MintUrl, Sats>;
  };
  readonly banned: readonly {
    readonly pubkey: NostrPubkey;
    readonly reason: string;
    readonly at: UnixSeconds;
  }[];
}

/**
 * v10 (ADR 0020, slice 5a): the NFX networks this build speaks (NFX-01 namespaces). Phase 1 is
 * nfx's testnet only; a namespace outside this list is refused at every boundary.
 */
export const NFX_NETWORKS = ['nfx:testnet:1'] as const;
export type NfxNetwork = (typeof NFX_NETWORKS)[number];

/** v10: the most NFX-04 scoped relays one network may list. */
export const MAX_NFX_SCOPED_RELAYS = 8 as const;

/** v12: the most iroh relays (NFX-06 §1) one network may list. */
export const MAX_NFX_IROH_RELAYS = 4 as const;

/** v14: the most WebTorrent trackers (NFX-10 §1) a client uses for one network. */
export const MAX_NFX_TRACKERS = 4 as const;

/** v17: the most STUN servers (NFX-10 §1) the desktop app's WebRTC side uses. */
export const MAX_NFX_STUN_SERVERS = 4 as const;

/** v18: the most relays (NFX-10 §6) a client signals its WebRTC connections on. */
export const MAX_NFX_MESH_RELAYS = 8 as const;

/**
 * v10 (ADR 0020): taking part in an NFX network. Off unless `enabled`: no NFX query, listing,
 * seeding or beacon happens without it.
 */
export interface NfxSettings {
  readonly enabled: boolean;
  readonly network: NfxNetwork;
  /**
   * The network's NFX-04 scoped relays: `wss://`, or `ws://` to a loopback address only (a
   * local node's embedded relay); unique; at most `MAX_NFX_SCOPED_RELAYS`. Beacons go here and
   * nowhere else (NFX-03 §7); the catalogue reads them only when the read relays have nothing
   * (NFX-04 §4).
   */
  readonly scopedRelays: readonly RelayUrl[];
  /**
   * v12 (ADR 0021): the network's own iroh relays (NFX-06 §1), the only relays the iroh helper
   * uses and the only ones beacons name; a relay a ticket names that is not here is dropped.
   * Unique; at most `MAX_NFX_IROH_RELAYS`. Absent = none: without one, iroh connects directly or
   * not at all. A local setting, never taken from a beacon.
   */
  readonly irohRelays?: readonly IrohRelayUrl[];
  /**
   * v14 (NFX-10 §1, ADR 0022): the network's WebTorrent trackers, the signalling path of the
   * browser mesh. `TrackerUrl`'s form; unique; at most `MAX_NFX_TRACKERS`. Absent = none. A web
   * client also uses the trackers that seeders' beacons name, within the same limit in all. The
   * desktop app has no browser mesh and does not use them. A stored v10 to v13 `nfx` stays valid.
   */
  readonly trackers?: readonly TrackerUrl[];
  /**
   * v17 (ADR 0023, pear #89): the desktop app trades video segments with web browsers over
   * WebRTC, as a seeder and as a viewer. Absent = `true` (the maintainer's decision of 2026-11-09:
   * on by default, with the disclosure that browser peers see the user's IP address and a STUN
   * server learns when they watch). `false`: no WebRTC at all. It needs `enabled`, and at least one
   * STUN server.
   */
  readonly webrtc?: boolean;
  /**
   * v17 (NFX-10 §1): the STUN servers the WebRTC side learns its public address from, the
   * network's own first. Unique; at most `MAX_NFX_STUN_SERVERS`. Absent = the network's default
   * (the shell's); empty = none, which leaves WebRTC off. A local setting, never taken from a
   * beacon. A stored v10 to v16 `nfx` stays valid.
   */
  readonly stunServers?: readonly StunServer[];
  /**
   * v18 (NFX-10 §6, ADR 0023): the relays WebRTC connections are signaled on, with no tracker:
   * ordinary Nostr relays that carry ephemeral kind 25050 (a scoped relay refuses it). `wss://`,
   * or `ws://` to a loopback address only; unique; at most `MAX_NFX_MESH_RELAYS`. Two peers meet
   * only on a relay both use. Absent = the shell's default; empty = none, which leaves WebRTC
   * off. These relays learn which videos the user seeds or watches (a room key maps back to a
   * rendition) and the user's IP address, never a connection's addresses. A stored v10 to v17
   * `nfx` stays valid.
   */
  readonly meshRelays?: readonly RelayUrl[];
  /**
   * v20 (ADR 0025): `true`: a shell that can fetch a free video's segments from an HTTPS origin
   * never does, and takes them from peers only (a play then waits when no peer delivers).
   * Absent or `false`: peers first, an origin as the rescue. Set by the switch in stats for nerds
   * (`NfxPlaySession.setPeersOnly`). A shell that fetches from no origin ignores it. A stored v10
   * to v19 `nfx` stays valid.
   */
  readonly peersOnly?: boolean;
  /**
   * v21 (ADR 0027, NFX-18): seed free videos: those the user published, watched or downloaded are
   * served to other viewers: the published ones announced by beacons, the kept ones found only
   * over WebRTC for now. Absent = `true` (the
   * maintainer's decision of 2026-11-26: on by default, with a notice). `false`: nothing is
   * served or announced, at once; kept videos stay on the device. It needs `enabled`. Before v21
   * free videos were served only with `Settings.seeding.enabled`. A stored v10 to v20 `nfx` stays
   * valid.
   */
  readonly seed?: boolean;
}

export interface Settings {
  readonly relays: readonly RelayConfig[];
  readonly defaultMints: readonly MintUrl[];
  readonly seeding: {
    readonly enabled: boolean;
    readonly diskCapBytes: number;
    /**
     * v6 (ADR 0015): serve creators' thumbnails and avatars (their profile cores), free, while
     * seeding. Absent = `true`. `false`: images are read for display and not served.
     */
    readonly serveImages?: boolean;
  };
  readonly prefetchSeconds: number;
  readonly hoverPreview: boolean;
  /**
   * v6 (security review F18, Cameron 2026-09-24): `false` (the default) loads only images whose
   * sha256 the publisher signed (a Blossom `x` / `image-x`), verified; any other image — a
   * tracking pixel in waiting — is refused and the UI keeps its placeholder. `true` loads any
   * `https:` image, and its host sees the viewer's IP address.
   */
  readonly loadRemoteImages: boolean;
  readonly theme: 'dark' | 'light' | 'system';
  /** v10 (ADR 0020): absent = off. */
  readonly nfx?: NfxSettings;
  /**
   * v21 (ADR 0027): keep a watch history. Absent = `true` (the maintainer's decision of
   * 2026-11-26). `false`: nothing new is recorded, and no watched video is kept; what is there
   * stays until the user removes it.
   */
  readonly history?: boolean;
  /**
   * v21 (ADR 0027): notices the user has seen, each the time they dismissed it. `keep`: that what
   * they watch for a minute is kept and seeded, who can see that, and where to switch it off.
   */
  readonly notices?: { readonly keep?: UnixSeconds };
  /**
   * v16 (pear #97): the rendition sizes Studio pre-selects for the next upload, the creator's
   * last choice: whole numbers from 2 to `MAX_UPLOAD_HEIGHT`, unique, 1 to `MAX_UPLOAD_SIZES` of
   * them. Studio turns a size a smaller source does not offer into the tallest offered size at or
   * below it. Absent: 720p (or the source's own size when it is smaller).
   */
  readonly publishSizes?: readonly number[];
  /**
   * v5 (L5-Settings/Wallet, L6-B, SE-4) — normative: `belowSats <= 0` means DISABLED (a patch
   * cannot remove the key, so "off" is written as 0). `belowSats` is compared with the balance
   * at the mint a payment is about to draw from, and the top-up is funded from `fromMint`
   * (melt there, mint at the target); it never fires for `fromMint` itself. The target must be
   * one of `defaultMints` — never a mint first seen in a video's manifest (security review F4:
   * a creator's own mint would otherwise receive the user's sats unattended).
   *
   * v6 amendment (Stage 3, issue #2, Cameron 2026-09-24) — auto top-ups EXECUTE: off by default
   * (absent, or `belowSats <= 0`); each top-up moves `amountSats` (1 … `AUTO_TOP_UP_MAX_SATS`;
   * absent = `AUTO_TOP_UP_MAX_SATS`), at most `AUTO_TOP_UP_MAX_SATS_PER_DAY` in any rolling
   * 24 hours; the first top-up into a given mint needs the money gate's native confirm; every
   * top-up is a wallet history entry.
   */
  readonly autoTopUp?: {
    readonly belowSats: Sats;
    readonly fromMint: MintUrl;
    readonly amountSats?: Sats;
  };
  /**
   * v22 (pear #196, the maintainer's decision of 2026-12-20: confirm above an amount, no
   * aggregate cap): a paid play whose WORST CASE is more than this many sats asks the user first,
   * in the shell's own dialog, before anything is opened, paused or topped up. The worst case is
   * the session's whole budget — the blocks it may pay for, its rendition's blocks twice plus one
   * window (`2 × blockLength + DEFAULT_WINDOW_BLOCKS`) — at the manifest's `satsPerBlock`. Whole
   * sats, 0 … `PLAY_CONFIRM_MAX_SATS`; 0 asks before every paid play. Absent =
   * `PLAY_CONFIRM_DEFAULT_SATS`. Raising it is a money setting (asked); lowering it is not. A
   * shell that pays for no play ignores it.
   */
  readonly confirmPlayAboveSats?: Sats;
}

/** Issue #2: the most one auto top-up moves (and the default top-up size). */
export const AUTO_TOP_UP_MAX_SATS = 10_000;
/** Issue #2: the most auto top-ups move in any rolling 24 hours. */
export const AUTO_TOP_UP_MAX_SATS_PER_DAY = 50_000;
/**
 * v22: `Settings.confirmPlayAboveSats` when absent — the most one auto top-up moves
 * (`AUTO_TOP_UP_MAX_SATS`): a single play never commits more than one unattended top-up's worth
 * without asking.
 */
export const PLAY_CONFIRM_DEFAULT_SATS = 10_000;
/** v22: the highest `Settings.confirmPlayAboveSats` (0.1 BTC, the auto top-up threshold's ceiling). */
export const PLAY_CONFIRM_MAX_SATS = 10_000_000;

export interface NetworkAdapter {
  /** Which shell we are in. The UI uses this only for capability copy, never for logic. */
  readonly platform: 'desktop' | 'web' | 'mock';

  // ---- identity ------------------------------------------------------------------
  signer(): Promise<SignerStatus>;
  me(): Promise<NostrPubkey | null>;
  profile(pubkey: NostrPubkey): Promise<Profile | null>;
  /**
   * v6 (ADR 0015 part c): set the signed-in user's profile picture. The image (JPEG, PNG or WebP,
   * at most `MAX_IMAGE_BYTES`) goes into their profile core on Pear, and their kind 0 is
   * re-published with every other field kept and `picture` = its `hyper://` URL (+ sha256, size).
   */
  setProfilePicture(image: { readonly bytes: Uint8Array; readonly type: string }): Promise<Profile>;

  // ---- catalog -------------------------------------------------------------------
  /** v9: may hold NFX videos (subscriptions, tags, author); trending and shorts are NIP-71 only. */
  feed(q: FeedQuery): Promise<Page<CatalogVideo>>;
  video(id: NostrEventId): Promise<VideoManifest | null>;
  /** v9 (ADR 0020): the current revision of an NFX manifest, unless deleted or not free. */
  nfxVideo(addr: NfxAddress): Promise<NfxVideo | null>;
  /**
   * v11 (ADR 0020 slice 5d): play a free NFX video from the seeders its beacons name, every file
   * checked against the hash list. `rendition` is a hash-list rendition id (default: the best).
   */
  playNfx(addr: NfxAddress, rendition?: string): Promise<NfxPlaySession>;
  stats(id: NostrEventId): Promise<VideoStats>;
  related(id: NostrEventId, limit?: number): Promise<readonly VideoManifest[]>;
  search(q: {
    readonly text: string;
    readonly cursor?: string;
    readonly filters?: SearchFilters;
  }): Promise<Page<CatalogVideo>>;

  // ---- social --------------------------------------------------------------------
  comments(videoId: NostrEventId, sort: 'new' | 'top', cursor?: string): Promise<Page<Comment>>;
  comment(videoId: NostrEventId, content: string, parent?: NostrEventId): Promise<Comment>;
  /**
   * NIP-25 reaction content: `+` (like), `-` (dislike) or an emoji. Publishing a new
   * reaction replaces the viewer's previous one (clients count the newest per pubkey), so
   * like -> dislike is a second `react`, not an `unreact` first.
   */
  react(videoId: NostrEventId, reaction: string): Promise<void>;
  /**
   * v4: withdraw the viewer's reaction on the video (NIP-09 deletion request for their
   * kind-7 events on it). Returns the viewer to neutral. Never implemented as a `-`
   * reaction: dislikes are public, so un-like must not register as one.
   */
  unreact(videoId: NostrEventId): Promise<void>;
  nutzap(videoId: NostrEventId, amount: Sats, mint: MintUrl, comment?: string): Promise<void>;
  subscribe(channel: NostrPubkey): Promise<void>;
  unsubscribe(channel: NostrPubkey): Promise<void>;
  subscriptions(): Promise<readonly NostrPubkey[]>;
  report(videoId: NostrEventId, reason: string): Promise<void>;

  // ---- library (NIP-51; private sets are encrypted) ------------------------------
  library: {
    history(cursor?: string): Promise<
      Page<{
        readonly video: VideoManifest;
        readonly positionSec: number;
        readonly at: UnixSeconds;
      }>
    >;
    recordProgress(videoId: NostrEventId, positionSec: number): Promise<void>;
    watchLater(): Promise<readonly VideoManifest[]>;
    setWatchLater(videoId: NostrEventId, on: boolean): Promise<void>;
    playlists(author?: NostrPubkey): Promise<readonly Playlist[]>;
    savePlaylist(p: Omit<Playlist, 'id' | 'author'> & { readonly id?: string }): Promise<Playlist>;
    liked(): Promise<readonly VideoManifest[]>;
    /**
     * v21 (ADR 0027): the free videos watched for at least a minute, most recent first. Kept in a
     * private NIP-78 event (kind 30078, encrypted to the user's key) when signed in, on the device
     * when not. Absent: the shell keeps no NFX history.
     */
    nfxHistory?(cursor?: string): Promise<Page<NfxHistoryItem>>;
    /**
     * v21: how far into `video` the viewer got. Updates its entry; adds one only once the video
     * was marked watched (`NfxPlaySession.markWatched`). Nothing while `Settings.history` is off.
     */
    recordNfxProgress?(video: NfxAddress, positionSec: number): Promise<void>;
    /**
     * v21: remove `video` from the history it is in (a NIP-71 id, or an NFX address). A free
     * video watched here also stops being kept for `watched` (`KeptVideos.remove`), so its files
     * go unless it was downloaded or published.
     */
    forget?(video: VideoId): Promise<void>;
  };

  // ---- keeping (v21, ADR 0027) ------------------------------------------------------
  /** The free videos this device keeps and seeds. Absent: the shell keeps nothing. */
  readonly kept?: KeptVideos;

  // ---- playback ------------------------------------------------------------------
  play(videoId: NostrEventId, rendition?: string): Promise<PlaySession>;
  /**
   * Verifies the Blossom `x` hash before handing back a displayable URL (T16). v6 (ADR 0015): a
   * `hyper://` image (a creator's profile core) is read over Pear and needs `sha256` AND `size`
   * (`Rendition.image.size`, `Profile.pictureSize`).
   */
  image(url: string, sha256?: Sha256Hex, size?: number): Promise<string>;

  // ---- money ---------------------------------------------------------------------
  readonly wallet: Wallet;

  // ---- studio --------------------------------------------------------------------
  studio: {
    /**
     * v16 (pear #97): the sizes `file` may be published in (`UploadInput.file`'s form), read with
     * ffprobe before anything is uploaded or published. Rejects as `upload` would for a file it
     * cannot read (`unsupported-input`, `no-video-stream`, `ffmpeg-not-found`); a shell that
     * cannot probe (the web client) rejects `unsupported`, and Studio then offers every size (the
     * pipeline never upscales).
     */
    probe(file: string | FileLike): Promise<SourceSizes>;
    upload(input: UploadInput, onProgress: (p: UploadProgress) => void): Promise<VideoManifest>;
    myVideos(cursor?: string): Promise<Page<VideoManifest>>;
    analytics(
      videoId: NostrEventId,
    ): Promise<VideoStats & { readonly satsByRendition: ReadonlyMap<string, Sats> }>;
  };

  // ---- seeder --------------------------------------------------------------------
  seeder: {
    status(): Promise<SeederStatus>;
    setEnabled(on: boolean): Promise<void>;
    melt(mint: MintUrl, bolt11: string): Promise<{ paid: boolean }>;
    unban(pubkey: NostrPubkey): Promise<void>;
    onStatus(cb: (s: SeederStatus) => void): Unsubscribe;
  };

  // ---- settings ------------------------------------------------------------------
  settings(): Promise<Settings>;
  updateSettings(patch: Partial<Settings>): Promise<Settings>;

  // ---- live ----------------------------------------------------------------------
  /** New videos from followed channels + replies to my comments, while open. */
  notifications(cb: (n: Notification) => void): Unsubscribe;
}

export interface SearchFilters {
  readonly since?: UnixSeconds;
  readonly until?: UnixSeconds;
  readonly minDurationSec?: number;
  readonly maxDurationSec?: number;
  readonly tags?: readonly string[];
  readonly author?: NostrPubkey;
}

export interface Playlist {
  readonly id: string; // NIP-51 `d` tag
  readonly author: NostrPubkey;
  readonly title: string;
  readonly description?: string;
  readonly videoIds: readonly NostrEventId[];
  readonly isPrivate: boolean;
}

export type Notification =
  | { readonly type: 'new-video'; readonly video: VideoManifest }
  | { readonly type: 'reply'; readonly comment: Comment; readonly videoId: NostrEventId }
  | { readonly type: 'nutzap-received'; readonly amount: Sats; readonly videoId?: NostrEventId };
