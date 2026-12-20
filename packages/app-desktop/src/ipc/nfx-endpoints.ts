/**
 * The servers NFX reaches, decided in one place for both sides (pear #196, the fourth round of the
 * 2026-12 review): the host's worker arguments (`nfxWorkerArgs`, `host/adapter.ts`) and main's
 * consent question (`describeSettingsPatch`, `main/money-gate.ts`) read the same defaults and the
 * same rules, so main asks about exactly the servers the host would start to reach.
 *
 * Moved here from `host/settings/settings.ts`, which re-exports the two lists.
 */
import type { IrohRelayUrl, NfxSettings, RelayUrl, StunServer } from '@sovit/core';

/**
 * ADR 0023 (the maintainer, 2026-11-09): WebRTC with web browsers is on too, with the disclosure
 * Settings gives, and learns its public address from the network's own STUN server, the one the
 * web client uses (relay.nutflix.xyz:3478, nfxd `--stun`, ADR 0022 item 4). Named
 * relay.nutflix.xyz since 2026-11-18 (the maintainer): the same address and STUN responder as
 * web.nutflix.xyz, under the network's own relay name.
 *
 * Two public servers follow it since 2026-11-30 (the maintainer's decision of 2026-11-26), so the
 * app still learns its public address when ours is unreachable. The helper asks all of them in each
 * round and uses the first answer, so all of them see the user's IP address. A stored list is kept
 * as it is, the old one-server default included; a stored `nfx` without a list takes this one.
 */
export const DEFAULT_NFX_STUN_SERVERS: readonly StunServer[] = Object.freeze([
  'relay.nutflix.xyz:3478' as StunServer,
  'stun.cloudflare.com:3478' as StunServer,
  'stun.l.google.com:19302' as StunServer,
]);
/**
 * Contracts v18 (the maintainer, 2026-11-15): WebRTC connections are signaled over Nostr relays
 * (NFX-10 §6). The maintainer's 2026-11-18 decision puts the network's own relay first:
 * `wss://relay.nutflix.xyz`, the scoped relay itself, which SovTech runs. NFX-04 §1, amended that
 * day as an exception to its freeze, lets a scoped relay accept kind 25050 `nfx-mesh/1` as an
 * ephemeral (never stored); one that does lists 25050 in its NIP-11 `nfx.kinds` (§3). The two
 * public relays after it are the app's default relays, picked by
 * `scripts/mesh-relay-soak.mjs`: on 2026-11-16 nos.lol, relay.primal.net and relay.ditto.pub each
 * accepted and delivered every kind-25050 event for ten minutes, and relay.damus.io refused the
 * connection (HTTP 403). These two are the pair with different operators and no history of
 * rate-limiting this project's own traffic. The web client signals on the same list, so a browser
 * and this app meet there. They learn the user's IP address and which videos' rooms it is in;
 * Settings › NFX network lists them, and any of them can be replaced or removed.
 */
export const DEFAULT_NFX_MESH_RELAYS: readonly RelayUrl[] = Object.freeze([
  'wss://relay.nutflix.xyz' as RelayUrl,
  'wss://relay.primal.net' as RelayUrl,
  'wss://relay.ditto.pub' as RelayUrl,
]);

/** The parts of `Settings.nfx` that decide which servers NFX reaches. */
export type NfxReach = Pick<
  NfxSettings,
  'enabled' | 'scopedRelays' | 'irohRelays' | 'webrtc' | 'stunServers' | 'meshRelays'
>;

/** #89 (contracts v18): the relays WebRTC is signaled on; absent = the default list. */
export function nfxSignalingRelays(nfx: NfxReach | undefined): readonly RelayUrl[] {
  return nfx?.meshRelays ?? DEFAULT_NFX_MESH_RELAYS;
}

/** #89 (contracts v17): the STUN servers; absent = the default list. */
export function nfxStunServers(nfx: NfxReach | undefined): readonly StunServer[] {
  return nfx?.stunServers ?? DEFAULT_NFX_STUN_SERVERS;
}

/**
 * #89 (contracts v17, v18): whether the worker runs a WebRTC side: it has a helper (`helper`),
 * NFX is on, WebRTC is not switched off (absent = on), and there is at least one STUN server and
 * one signaling relay (absent lists = the defaults). Without signaling nobody could reach it.
 */
export function nfxRtcActive(nfx: NfxReach | undefined, helper: boolean): boolean {
  return (
    helper &&
    nfx?.enabled === true &&
    nfx.webrtc !== false &&
    nfxStunServers(nfx).length > 0 &&
    nfxSignalingRelays(nfx).length > 0
  );
}

/** The servers NFX reaches, by role. */
export interface NfxEndpoints {
  /** Catalogue and beacon reads, manifests and (while free videos are seeded) beacons. */
  readonly scopedRelays: readonly RelayUrl[];
  /** Named in beacons; carry iroh connections. Absent = none. */
  readonly irohRelays: readonly IrohRelayUrl[];
  /** WebRTC signaling: they learn which videos' rooms the user is in. */
  readonly meshRelays: readonly RelayUrl[];
  readonly stunServers: readonly StunServer[];
}

/**
 * The servers the host reaches for `nfx`, by the host's own rules: none while NFX is off; while
 * it is on, the scoped relays and the iroh relays (absent = none); and, only while the worker runs
 * a WebRTC side (`nfxRtcActive`), the signaling relays and the STUN servers (absent = the
 * defaults).
 */
export function nfxEndpoints(nfx: NfxReach | undefined, helper: boolean): NfxEndpoints {
  if (nfx?.enabled !== true)
    return { scopedRelays: [], irohRelays: [], meshRelays: [], stunServers: [] };
  const rtc = nfxRtcActive(nfx, helper);
  return {
    scopedRelays: nfx.scopedRelays,
    irohRelays: nfx.irohRelays ?? [],
    meshRelays: rtc ? nfxSignalingRelays(nfx) : [],
    stunServers: rtc ? nfxStunServers(nfx) : [],
  };
}
