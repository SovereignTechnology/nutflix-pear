import type { NostrEventId, NostrPubkey, RelayUrl, Sha256Hex, UnixSeconds } from './primitives.js';

/**
 * Nostr wire types. Shape-compatible with `nostr-tools` `Event`/`UnsignedEvent`/`Filter`
 * so implementations can pass them straight through; duplicated here so the contracts
 * package has no runtime dependency.
 */

/** A tag is a non-empty string array; index 0 is the tag name. Enforced at parse time. */
export type NostrTag = readonly string[];

export interface UnsignedNostrEvent {
  readonly kind: number;
  readonly created_at: number;
  readonly tags: readonly NostrTag[];
  readonly content: string;
  readonly pubkey: NostrPubkey;
}

export interface NostrEvent extends UnsignedNostrEvent {
  readonly id: NostrEventId;
  readonly sig: string;
}

/** Subset of NIP-01 filter fields the data layer needs. */
export interface NostrFilter {
  readonly ids?: readonly string[];
  readonly authors?: readonly NostrPubkey[];
  readonly kinds?: readonly number[];
  readonly since?: UnixSeconds;
  readonly until?: UnixSeconds;
  readonly limit?: number;
  readonly search?: string; // NIP-50
  readonly [tag: `#${string}`]: readonly string[] | undefined;
}

/**
 * Event kinds used by the network. Single source of truth; do not scatter literals.
 * See build-plan §2.2.
 */
export const NostrKind = {
  Profile: 0,
  Follows: 3,
  /** v5 (L6-B request 4): NIP-09 deletion request — `unreact` withdraws kind-7 reactions with it. */
  Deletion: 5,
  Reaction: 7,
  Video: 21, // NIP-71 normal
  ShortVideo: 22, // NIP-71 short
  Comment: 1111, // NIP-22
  Report: 1984, // NIP-56
  NutzapPayout: 9321, // NIP-61
  WalletToken: 7375, // NIP-60
  WalletHistory: 7376, // NIP-60
  RelayList: 10002, // NIP-65
  NutzapInfo: 10019, // NIP-61
  BlossomServerList: 10063, // BUD-03
  WalletInfo: 17375, // NIP-60
  /**
   * v5 (ADR 0010): the event a `pay/1` HELLO signature is made over (ephemeral, never sent to
   * a relay) — see `PAY_HELLO_KIND` in `pay-protocol.ts`.
   */
  PayHello: 21071,
  BlossomAuth: 24242, // BUD-01
  ChannelSet: 30000, // NIP-51 follow set used as "subscriptions"
  VideoSet: 30005, // NIP-51 playlist
  /**
   * Reproducible-build release notice from the org key (build-plan §7, threat T13).
   * Addressable (NIP-01 30000–39999): `d` = app id (e.g. `nutflix-web`), `x` = sha256 of the
   * dist tree, `files`/`size`, optional `version`/`commit`/`r`. Emitted by
   * `scripts/reproducible-build.mjs`; verified by the web shell (L7) against the served bundle.
   * Deliberately NOT 30063: vendored NIP-51 defines that as "Release artifact sets" with
   * `e`→kind-1063 tags, a different shape. ADR 0004.
   */
  ReleaseNotice: 30071,
  /**
   * v21 (ADR 0027): NIP-78 application data, addressable. This app keeps one: the NFX history
   * (`d` = `NFX_HISTORY_D`), private items only, encrypted to the user's own key. Not a NIP-51 set
   * on purpose: an older build lists every kind-30005 set it does not know as a playlist.
   */
  AppData: 30078,
} as const;
export type NostrKind = (typeof NostrKind)[keyof typeof NostrKind];

/** Resolved kind-0 profile with NIP-05 verification state. */
export interface Profile {
  readonly pubkey: NostrPubkey;
  readonly name?: string;
  readonly displayName?: string;
  readonly about?: string;
  readonly picture?: string;
  /**
   * v6 (ADR 0015): when `picture` is a `hyper://` URL in the creator's profile core, its sha256 and
   * byte size (kind 0 `picture_sha256` / `picture_size`); a `hyper://` picture without both is
   * dropped by the parser.
   */
  readonly pictureSha256?: Sha256Hex;
  readonly pictureSize?: number;
  readonly banner?: string;
  /** v6 (ADR 0015): as `pictureSha256` / `pictureSize`, for `banner`. */
  readonly bannerSha256?: Sha256Hex;
  readonly bannerSize?: number;
  readonly nip05?: string;
  /** `verified` only after a live NIP-05 lookup succeeded for this pubkey. */
  readonly nip05Status: 'none' | 'unverified' | 'verified' | 'failed';
  readonly lud16?: string;
  readonly fetchedAt: UnixSeconds;
}

/** Relay pool the data layer talks to. Read/write split so the UI can show it. */
export interface RelayConfig {
  readonly url: RelayUrl;
  readonly read: boolean;
  readonly write: boolean;
}
