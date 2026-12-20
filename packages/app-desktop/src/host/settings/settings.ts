/**
 * `Settings` (contracts v4) persisted in userData `settings.json`, plus the shell-only
 * `desktop.json` (design §1: the ffmpeg location lives there until v5 adds
 * `Settings.ffmpegPath`). The host owns both files; the worker is told what it needs.
 */
import { join } from 'node:path';

import type {
  IrohRelayUrl,
  MintUrl,
  NfxSettings,
  RelayUrl,
  Sats,
  Settings,
  StunServer,
} from '@sovit/core';

import { isAbsolutePath, obj } from '../../ipc/guards.js';
import { validateArgs } from '../../ipc/guards.js';
import type { Logger } from '../log.js';
import { JsonFile } from './json-file.js';

export const SETTINGS_FILE = 'settings.json';
export const DESKTOP_FILE = 'desktop.json';
const FILE_V = 1 as const;

/**
 * First-run settings. Decisions (docs/archive/lanes/L6-B.md; ADR 0009): two public relays so a
 * first run shows something; no default mint (the user chooses who holds their money);
 * seeding OFF until the user opts in (it spends disk and upload bandwidth); NFX on, on the test
 * network's public relays (ADR 0020, 2026-11-08: `DEFAULT_NFX`); a 30 s prefetch ("buffer =
 * money"); theme follows the system.
 */
/**
 * ADR 0020's 2026-11-08 amendment (the maintainer): NFX is on from the first run, on the test
 * network's public relays, which SovTech runs: wss://relay.nutflix.xyz (the scoped relay: manifests
 * and beacons) and https://iroh.nutflix.xyz/ (the iroh relay, for peers behind NAT). Nothing is fixed:
 * Settings › NFX network switches it off, and either list can be emptied or replaced.
 *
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
export const DEFAULT_NFX: NfxSettings = Object.freeze({
  enabled: true,
  network: 'nfx:testnet:1',
  scopedRelays: Object.freeze(['wss://relay.nutflix.xyz' as RelayUrl]),
  irohRelays: Object.freeze(['https://iroh.nutflix.xyz/' as IrohRelayUrl]),
  webrtc: true,
  stunServers: DEFAULT_NFX_STUN_SERVERS,
  meshRelays: DEFAULT_NFX_MESH_RELAYS,
});

export const DEFAULT_SETTINGS: Settings = Object.freeze({
  // The maintainer, 2026-11-18: relay.damus.io refuses this project's address and nos.lol has
  // rate-limited it, so neither is a default any more.
  relays: Object.freeze([
    Object.freeze({ url: 'wss://relay.primal.net' as RelayUrl, read: true, write: true }),
    // ADR 0009's 2026-11-07 amendment: the one free, open relay that answers NIP-50 text search,
    // which this app's Search relies on. Without it Search finds nothing on a first run.
    Object.freeze({ url: 'wss://relay.ditto.pub' as RelayUrl, read: true, write: true }),
  ]),
  defaultMints: Object.freeze([]),
  // ADR 0015: once seeding is on, creators' thumbnails and avatars are shared too (free).
  seeding: Object.freeze({ enabled: false, diskCapBytes: 10 * 1024 ** 3, serveImages: true }),
  prefetchSeconds: 30,
  hoverPreview: true,
  // Security review F18: only hash-addressed images until the user opts in.
  loadRemoteImages: false,
  theme: 'system' as const,
  nfx: DEFAULT_NFX,
});

const SETTINGS_KEYS: readonly (keyof Settings)[] = [
  'relays',
  'defaultMints',
  'seeding',
  'prefetchSeconds',
  'hoverPreview',
  'loadRemoteImages',
  'theme',
  'autoTopUp',
  // Contracts v22 (pear #196): a paid play above this many sats asks first.
  'confirmPlayAboveSats',
  'nfx',
  'publishSizes',
  // Contracts v21 (ADR 0027): absent = a history is kept; the notices the user has dismissed.
  'history',
  'notices',
];

/** True when `patch` is a valid `Partial<Settings>` — the same guard main and the host run on IPC. */
export function isSettingsPatch(patch: unknown): patch is Partial<Settings> {
  return validateArgs.updateSettings([patch]);
}

/**
 * A stored settings object → `Settings`, or `null`. Unknown keys (e.g. written by a newer
 * build) are ignored; missing keys take their defaults; every present key must be valid —
 * except `nfx` (contracts v10), which is checked on its own: an invalid one (say, a network a
 * newer build added, or a bad v12 `irohRelays`) is replaced by the defaults switched OFF, never by
 * the default ON (`DEFAULT_NFX`), and leaves the rest of the file standing. An absent one is the
 * default: on (ADR 0020's 2026-11-08 amendment). A v10/v11 `nfx` (no `irohRelays`) is still valid.
 * `publishSizes` (contracts v16) is checked on its own too: an invalid one is dropped (Studio then
 * pre-selects 720p) and leaves the rest of the file standing. So is `notices` (contracts v21): a
 * newer build's notice this one does not know is dropped, keeping the ones it does (`keep`).
 */
export function parseStoredSettings(raw: unknown): StoredSettings | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const file = raw as Record<string, unknown>;
  if (file['v'] !== FILE_V) return null;
  const s = file['settings'];
  if (typeof s !== 'object' || s === null || Array.isArray(s)) return null;
  const picked: Record<string, unknown> = {};
  for (const k of SETTINGS_KEYS)
    if (Object.prototype.hasOwnProperty.call(s, k)) picked[k] = (s as Record<string, unknown>)[k];
  const { nfx, publishSizes, notices, ...rest } = picked;
  if (!isSettingsPatch(rest)) return null;
  const sizes: unknown = publishSizes === undefined ? {} : { publishSizes };
  const seen = readNotices(notices);
  const nfxPatch: unknown = nfx === undefined ? {} : { nfx };
  // A stored `nfx` this build cannot read never becomes "on": it falls back to the defaults, off.
  // Contracts v17/v18: when only its WebRTC fields are unreadable, WebRTC alone goes off.
  const kept = isSettingsPatch(nfxPatch)
    ? nfxPatch
    : (withoutWebrtc(nfx) ?? { nfx: { ...DEFAULT_NFX, enabled: false } });
  // Contracts v18: a stored `nfx` from before the signaling relays gets the default list, so
  // Settings lists the relays actually used (absent means that default) and the user can edit it.
  const filled: Partial<Settings> =
    kept.nfx === undefined || kept.nfx.meshRelays !== undefined
      ? kept
      : { nfx: { ...kept.nfx, meshRelays: DEFAULT_NFX_MESH_RELAYS } };
  return {
    v: FILE_V,
    settings: {
      ...DEFAULT_SETTINGS,
      ...rest,
      ...filled,
      ...(isSettingsPatch(sizes) ? sizes : {}),
      ...seen,
    },
  };
}

/** Contracts v21: the stored notices this build reads (`keep`); anything else is dropped. */
function readNotices(notices: unknown): Partial<Settings> {
  if (typeof notices !== 'object' || notices === null || Array.isArray(notices)) return {};
  const keep = (notices as Record<string, unknown>)['keep'];
  const patch: unknown = { notices: keep === undefined ? {} : { keep } };
  return isSettingsPatch(patch) ? patch : {};
}

/**
 * `nfx` with WebRTC off, and none of its STUN servers or signaling relays, if that much of it is
 * readable; else `null`.
 */
function withoutWebrtc(nfx: unknown): Partial<Settings> | null {
  if (typeof nfx !== 'object' || nfx === null || Array.isArray(nfx)) return null;
  const {
    webrtc: _webrtc,
    stunServers: _stun,
    meshRelays: _relays,
    ...rest
  } = nfx as Record<string, unknown>;
  const patch: unknown = { nfx: { ...rest, webrtc: false } };
  return isSettingsPatch(patch) ? patch : null;
}

/** What `settings.json` holds. */
export interface StoredSettings {
  readonly v: typeof FILE_V;
  readonly settings: Settings;
}

/**
 * Whether a top-up of `mint` (whose balance is `balance`) is due — the question the contract
 * defines; `../topup/auto-topup.ts` executes it (issue #2) behind its own caps and confirm:
 *
 *   - SE-4 (docs/archive/reviews/2026-09-23-pre-push-l5-v4.md): "off" when absent or `belowSats <= 0`
 *     (a patch cannot clear the optional key, so Settings/Wallet write `belowSats: 0`); the
 *     trigger is strictly `balance < belowSats`;
 *   - v5 (ADR 0010 item 5): `mint` is the mint a payment is about to draw from, the top-up is
 *     funded from `fromMint`, and it never fires for `fromMint` itself;
 *   - security review F4: only a mint on the user's own list (`defaultMints`) is ever topped up —
 *     never a mint first seen in a video's manifest, which a creator can run to siphon
 *     unattended top-ups.
 */
export function autoTopUpDue(settings: Settings, mint: MintUrl, balance: Sats): boolean {
  const a = settings.autoTopUp;
  if (a === undefined) return false;
  if (!(Number.isFinite(a.belowSats) && a.belowSats > 0)) return false;
  if (mint === a.fromMint) return false;
  if (!settings.defaultMints.includes(mint)) return false;
  return balance < a.belowSats;
}

export class SettingsStore {
  private readonly file: JsonFile<StoredSettings>;
  private readonly log: Logger;
  private current: Settings = DEFAULT_SETTINGS;
  private readonly listeners = new Set<(next: Settings, prev: Settings) => void>();
  /** The updates run one at a time, each from the settings the previous one left (`update`). */
  private turn: Promise<unknown> = Promise.resolve();

  constructor(userData: string, log: Logger) {
    this.log = log.child('settings');
    this.file = new JsonFile(join(userData, SETTINGS_FILE), parseStoredSettings, this.log);
  }

  /** Reads the file once at start-up. Never throws: a bad file means defaults. */
  async load(): Promise<Settings> {
    const r = await this.file.load();
    this.current = r.kind === 'ok' ? r.value.settings : DEFAULT_SETTINGS;
    return this.current;
  }

  get(): Settings {
    return this.current;
  }

  /**
   * Validates `patch`, merges it, persists atomically, then notifies listeners. A persist
   * failure rejects and leaves the in-memory settings unchanged.
   *
   * 2026-12 review, round 3: the whole read-merge-save runs one update at a time. Each merges its
   * patch into the settings the update before it LEFT, never into a snapshot taken while that one
   * was still being written — which would put back, with an unrelated patch, a change the user had
   * just approved (seeding switched on, then a theme change saving it off again).
   */
  async update(patch: Partial<Settings>): Promise<Settings> {
    if (!isSettingsPatch(patch)) throw new TypeError('invalid settings patch');
    // Queued at the call, in call order (this runs before the first await).
    const run = this.turn.then(() => this.apply(patch));
    this.turn = run.catch(() => undefined);
    return await run;
  }

  private async apply(patch: Partial<Settings>): Promise<Settings> {
    const prev = this.current;
    const next: Settings = { ...prev, ...patch };
    await this.file.save({ v: FILE_V, settings: next });
    this.current = next;
    for (const l of this.listeners) {
      try {
        l(next, prev);
      } catch {
        this.log.warn('settings listener threw');
      }
    }
    return next;
  }

  onChange(cb: (next: Settings, prev: Settings) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
}

// ---- desktop.json -------------------------------------------------------------------------

export interface DesktopConfig {
  /** System ffmpeg/ffprobe the user pointed Studio at (pre-v5 `Settings.ffmpegPath`). */
  readonly ffmpeg?: { readonly ffmpeg: string; readonly ffprobe: string };
}

const isFfmpegPaths = obj({ ffmpeg: isAbsolutePath, ffprobe: isAbsolutePath });

export function parseDesktopConfig(raw: unknown): DesktopConfig | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const file = raw as Record<string, unknown>;
  if (file['v'] !== FILE_V) return null;
  const f = file['ffmpeg'];
  if (f === undefined) return {};
  return isFfmpegPaths(f) ? { ffmpeg: { ffmpeg: f.ffmpeg, ffprobe: f.ffprobe } } : null;
}

export async function loadDesktopConfig(userData: string, log: Logger): Promise<DesktopConfig> {
  const r = await new JsonFile(join(userData, DESKTOP_FILE), parseDesktopConfig, log).load();
  return r.kind === 'ok' ? r.value : {};
}
