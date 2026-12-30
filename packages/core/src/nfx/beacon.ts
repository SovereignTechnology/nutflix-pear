/**
 * Kind-20464 availability beacons (NFX-03). Beacon content is untrusted: endpoints come from
 * it, trust never does. Every byte fetched through an endpoint is still verified against the
 * hash list (NFX-05 §4).
 *
 * This reader implements NFX-12, which nfx-proto does not yet: a `hyperdht` endpoint is parsed
 * strictly, and its `bind` must verify, or the whole beacon is invalid (NFX-12 §2).
 */
import { ed25519 } from '@noble/curves/ed25519.js';
import { hexToBytes } from 'nostr-tools/utils';

import type { NfxVideo, NostrEvent, NostrFilter } from '../contracts/index.js';
import { fail, ok, type NfxResult, type Verified } from './errors.js';
import { KIND_BEACON, KIND_MANIFEST, MAX_CLOCK_SKEW, singleTag, verifyEvent } from './event.js';
import { RESERVED_RENDITION_ID } from './hashlist.js';
import { JsonNumber, JsonObject, asU64, isJsonArray, parseJson, type JsonValue } from './json.js';
import type { Manifest } from './manifest.js';
import { Namespace, VideoAddr } from './namespace.js';
import {
  U64_MAX,
  compareCodePoints,
  isCanonicalSocketAddr,
  isHttpsUrl,
  isLowerHex,
  parseU64Strict,
  utf8,
} from './util.js';

/**
 * The beacon filter for one video (NFX-04 §5, "Live availability"): kind 20464 tagged with the
 * video's namespace and address. Beacons are ephemeral, so this filter only ever matches a live
 * subscription. (Moved from the desktop host, ADR 0022.)
 */
export function beaconFilter(video: Pick<NfxVideo, 'namespace' | 'id'>): NostrFilter {
  return { kinds: [KIND_BEACON], '#n': [video.namespace], '#a': [video.id] };
}

/** Allowed `expiration - created_at`, in seconds (NFX-03 §1). */
export const TTL_MIN = 60;
export const TTL_MAX = 120;

/** Where a seeder serves the video, in the NFX-03 §4 wire form's terms. */
export type Endpoint =
  /** NFX-06. `tickets` is ordered by key, as nfx-proto's `BTreeMap`. */
  | {
      readonly t: 'iroh';
      readonly node: string;
      readonly relay: string;
      readonly addrs: readonly string[];
      readonly tickets: ReadonlyMap<string, string>;
    }
  /**
   * NFX-05 §6: an origin's base URL. `renditions` (optional, as nfx adds it for `nfxd
   * --renditions`, pear #97): the renditions it holds; absent means every rendition. The parser
   * never yields an empty or repeating list (NFX-03 §4: such a beacon is invalid, pear #104).
   */
  | { readonly t: 'https'; readonly url: string; readonly renditions?: readonly string[] }
  /** NFX-10 §2: a bridge. Swarm ids are derived per rendition, never carried. */
  | {
      readonly t: 'webrtc';
      readonly trackerUrls: readonly string[];
      /**
       * Renditions whose swarms the bridge joins; empty means every rendition. A present `[]` is
       * read as absent, as nfx-proto reads it (NFX-10 §2 does not say a present list is non-empty).
       */
      readonly renditions: readonly string[];
    }
  /** The deprecated NFX-12 draft: parsed, never emitted by NFX-12 publishers, never dialed. */
  | { readonly t: 'hyper'; readonly drive: string }
  /**
   * NFX-12 §2: the seeder's HyperDHT peer key, and its `bind` to this seeder and network.
   * `renditions` (optional, NFX-12 §2 since 2026-11-26, as `https`'s): the renditions whose files
   * it serves, for a viewer that keeps some (NFX-18); absent means every rendition. The parser
   * never yields an empty or repeating list.
   */
  | {
      readonly t: 'hyperdht';
      readonly peer: string;
      readonly bind: string;
      readonly renditions?: readonly string[];
    }
  /**
   * NFX-10 §1: a STUN server the seeder runs (Binding only), for WebRTC peers' public mappings:
   * 1 to `MAX_STUN_ADDRS` distinct `ip:port`, each in canonical text form. Whether an address is
   * global unicast is for whoever uses one to check, not a parsing rule.
   */
  | { readonly t: 'stun'; readonly addrs: readonly string[] };

/** The most addresses one `stun` endpoint carries (NFX-10 §1). */
export const MAX_STUN_ADDRS = 4;
/**
 * The most different `hyperdht` endpoints read of one beacon: this reader's own bound. NFX-12 §2
 * gives a seeder one peer key, so an honest beacon has one. Each `bind` takes milliseconds to
 * check, on the thread that runs everything else, and anybody can send beacons.
 */
export const MAX_HYPERDHT_BINDS = 2;

/** How much of the hash list a seeder holds: all of it, or a count of entries. */
export type Chunks = 'all' | bigint;

/** Beacon content (NFX-03 §4). */
export interface BeaconContent {
  readonly v: 1;
  readonly video: VideoAddr;
  readonly endpoints: readonly Endpoint[];
  /** `t` values of endpoints this implementation skipped as unknown (NFX-03 §4). */
  readonly skipped: readonly string[];
  readonly chunks: Chunks;
  readonly priceHint: bigint;
  readonly acceptsMints: readonly string[];
  readonly free: boolean;
}

/** A beacon event that passed NFX-03 in full at time `now`. */
export interface Beacon {
  readonly seeder: string;
  readonly createdAt: number;
  readonly expiration: bigint;
  /** Author of the manifest this beacon serves (from the `a` tag). */
  readonly creator: string;
  readonly content: BeaconContent;
}

const bad = (reason: string): NfxResult<never> => fail('beacon', reason);

/** A beacon event as signed: its tags, checked in all that does not depend on the time. */
interface Head {
  readonly event: NostrEvent;
  readonly creator: string;
  readonly addr: VideoAddr;
  readonly expiration: bigint;
}

/** What has been read of one event: its head, and its content once somebody asked for it. */
interface Reading {
  readonly head: NfxResult<Head>;
  content?: NfxResult<BeaconContent>;
}

/**
 * By event object, for as long as somebody holds it. A play that waits for a seeder asks about
 * every beacon again with each new one; the signatures take milliseconds to check, and only the
 * dates have another answer the next time. (An event is not changed once it was received.)
 */
const readings = new WeakMap<object, Reading>();

function readingOf(raw: unknown): Reading {
  if (typeof raw !== 'object' || raw === null) return { head: readHead(raw) };
  let r = readings.get(raw);
  if (r === undefined) {
    r = { head: readHead(raw) };
    readings.set(raw, r);
  }
  return r;
}

/** Verify a kind-20464 event at time `now` (unix seconds). */
export function parseBeacon(raw: unknown, now: number): NfxResult<Verified<Beacon>> {
  if (!Number.isSafeInteger(now) || now < 0) return bad('`now` is not a unix time');
  const reading = readingOf(raw);
  if (!reading.head.ok) return reading.head;
  const { event, creator, addr, expiration } = reading.head.value;
  if (Math.abs(now - event.created_at) > MAX_CLOCK_SKEW) {
    return bad('`created_at` more than 15 min from now');
  }
  if (BigInt(now) >= expiration) return bad('expired');
  reading.content ??= readContent(event, addr);
  if (!reading.content.ok) return reading.content;
  const beacon: Beacon = {
    seeder: event.pubkey,
    createdAt: event.created_at,
    expiration,
    creator,
    content: reading.content.value,
  };
  return ok(beacon as Verified<Beacon>);
}

function readHead(raw: unknown): NfxResult<Head> {
  const verified = verifyEvent(raw);
  if (!verified.ok) return verified;
  const event = verified.value;
  if (event.kind !== KIND_BEACON) return bad('wrong kind');
  const n = tag(event, 'n');
  if (!n.ok) return n;
  const namespace = Namespace.parse(n.value);
  if (!namespace.ok) return namespace;
  const a = tag(event, 'a');
  if (!a.ok) return a;
  const target = parseATag(a.value);
  if (!target.ok) return target;
  if (!target.value.addr.namespace.equals(namespace.value)) {
    return bad('`a` names a different network than `n`');
  }
  const expirationTag = tag(event, 'expiration');
  if (!expirationTag.ok) return expirationTag;
  const expiration = parseU64Strict(expirationTag.value);
  if (expiration === undefined) return bad('bad `expiration`');
  const createdAt = BigInt(event.created_at);
  if (expiration < createdAt) return bad('`expiration` precedes `created_at`');
  const ttl = expiration - createdAt;
  if (ttl < BigInt(TTL_MIN) || ttl > BigInt(TTL_MAX)) return bad('TTL outside [60,120] s');
  return ok({ event, creator: target.value.creator, addr: target.value.addr, expiration });
}

function readContent(event: NostrEvent, addr: VideoAddr): NfxResult<BeaconContent> {
  const content = parseBeaconContent(event.content, event.pubkey);
  if (content.ok && !content.value.video.equals(addr)) {
    return bad("content `video` does not equal the `a` tag's d");
  }
  return content;
}

/**
 * Parse and check beacon content as `seeder` published it. Unknown endpoint types are
 * skipped, known ones must be well formed, and at least one endpoint of any type must be
 * present. Every `hyperdht` endpoint's `bind` must verify for `seeder` on the content's
 * network (NFX-12 §2), so content taken out of its beacon still names only agreed peer keys.
 */
export function parseBeaconContent(text: string, seeder: string): NfxResult<BeaconContent> {
  const json = parseJson(text);
  return json.ok ? beaconContentFrom(json.value, seeder) : bad('content is not JSON');
}

/** Compact JSON for the event `content` (the publisher side), in nfx-proto's field order. */
export function beaconContentText(content: BeaconContent): string {
  const members = [
    '"v":1',
    `"video":${JSON.stringify(content.video.toString())}`,
    `"endpoints":[${content.endpoints.map(endpointText).join(',')}]`,
    `"chunks":${content.chunks === 'all' ? '"all"' : content.chunks.toString()}`,
    `"price_hint":${content.priceHint.toString()}`,
  ];
  if (content.acceptsMints.length > 0) {
    members.push(`"accepts_mints":${JSON.stringify(content.acceptsMints)}`);
  }
  members.push(`"free":${String(content.free)}`);
  return `{${members.join(',')}}`;
}

/**
 * Whether this beacon announces `manifest` (same author and address). A client holding
 * beacons from a broad REQ must check this before using the endpoints.
 */
export function beaconServes(beacon: Beacon, manifest: Manifest): boolean {
  return beacon.creator === manifest.author && beacon.content.video.equals(manifest.addr);
}

/** The address of the video a beacon announces: its `a` tag, and the `id` of an `NfxVideo`. */
export function beaconAddress(beacon: Beacon): string {
  return `${String(KIND_MANIFEST)}:${beacon.creator}:${beacon.content.video.toString()}`;
}

/**
 * The free beacons of `events` that serve `video` (its author and address) at `now`: of each
 * seeder its newest valid one, and only that one, whatever it names (NFX-03 §2), so a seeder can
 * withdraw an endpoint. Seeders come in the order of `events` (`NfxBeaconWatch`'s: the newest
 * first), not sorted by `created_at`: the sender writes that, and may write a later time. Lazy: a
 * caller that has enough stops, and the signatures of the rest are not checked.
 */
export function* freeBeacons(
  video: Pick<NfxVideo, 'id' | 'author'>,
  events: readonly NostrEvent[],
  now: number,
): Generator<Verified<Beacon>, void, undefined> {
  const bySeeder = new Map<string, NostrEvent[]>();
  for (const ev of events) {
    const own = bySeeder.get(ev.pubkey);
    if (own === undefined) bySeeder.set(ev.pubkey, [ev]);
    else own.push(ev);
  }
  for (const own of bySeeder.values()) {
    for (const ev of own.sort((a, b) => b.created_at - a.created_at)) {
      const parsed = parseBeacon(ev, now);
      if (!parsed.ok) continue;
      const b = parsed.value;
      if (b.creator === video.author && beaconAddress(b) === video.id && b.content.free) yield b;
      break;
    }
  }
}

/**
 * The NFX-03 §1 tags for a beacon serving `manifestA` (a `manifestATag`), emitted at
 * `createdAt` with lifetime `ttl` seconds. The namespace is taken from the `a` tag, so the
 * `n`/`a` agreement rule holds by construction.
 */
export function beaconTags(
  manifestA: string,
  createdAt: number,
  ttl: number,
): NfxResult<string[][]> {
  const target = parseATag(manifestA);
  if (!target.ok) return target;
  if (!Number.isInteger(ttl) || ttl < TTL_MIN || ttl > TTL_MAX) {
    return bad('TTL outside [60,120] s');
  }
  if (!Number.isSafeInteger(createdAt) || createdAt < 0) return bad('bad `created_at`');
  const expiration = BigInt(createdAt) + BigInt(ttl);
  if (expiration > U64_MAX) return bad('`expiration` overflows');
  return ok([
    ['n', target.value.addr.namespace.toString()],
    ['a', manifestA],
    ['expiration', expiration.toString()],
  ]);
}

/**
 * `38504:<creator>:<namespace>:<video-id>` → (creator, address). Split at the first two colons
 * only: the rest is the `d` value, which has colons of its own (NFX-02 §2).
 */
export function parseATag(
  a: string,
): NfxResult<{ readonly creator: string; readonly addr: VideoAddr }> {
  const first = a.indexOf(':');
  const second = first < 0 ? -1 : a.indexOf(':', first + 1);
  if (second < 0) return bad('malformed `a` tag');
  if (a.slice(0, first) !== String(KIND_MANIFEST)) {
    return bad('`a` must address a kind-38504 manifest');
  }
  const creator = a.slice(first + 1, second);
  if (!isLowerHex(creator, 64)) return bad('`a` creator is not 64 lowercase hex');
  const addr = VideoAddr.parse(a.slice(second + 1));
  return addr.ok ? ok({ creator, addr: addr.value }) : addr;
}

/** The message a `hyperdht` endpoint's `bind` signs (NFX-12 §2), before UTF-8 encoding. */
export function hyperdhtBindMessage(seeder: string, namespace: string): string {
  return `nfx/hyperdht/1:${seeder}:${namespace}`;
}

/**
 * Whether `bind` (128 hex) is `peer`'s (64 hex) Ed25519 signature for `seeder` on `namespace`.
 *
 * `@noble/curves`' Ed25519 (ADR 0022: `@sovit/core/nfx` runs in a page without sodium), held to
 * the answers libsodium's `crypto_sign_verify_detached` gives, which the desktop app used before:
 *
 * - noble's strict mode (`zip215: false`) refuses what libsodium refuses before it hashes: an `S`
 *   of `L` or more, a public key that is not a canonical encoding of a point or is of small order;
 * - libsodium also refuses an `R` of small order, however it is encoded, so this does too;
 * - noble checks the cofactored equation (`[8]SB = [8]R + [8]hA`), libsodium the cofactorless one
 *   (`SB - hA` encodes to `R`). The two agree whenever `R` and `A` have no small-order part, so a
 *   key or an `R` with one is refused here. Ed25519 key generation never makes such a key.
 *
 * So this accepts exactly what libsodium accepts, except signatures by a public key with a
 * small-order part, which libsodium accepts about one time in eight and this never does
 * (`__tests__/crypto-parity.test.ts` checks both against sodium-native). Only library calls:
 * nothing here implements a curve operation (SECURITY.md, "No model writes crypto").
 */
export function verifyHyperdhtBind(
  peer: string,
  bind: string,
  seeder: string,
  namespace: string,
): boolean {
  if (!isLowerHex(peer, 64) || !isLowerHex(bind, 128)) return false;
  try {
    const sig = hexToBytes(bind);
    const key = hexToBytes(peer);
    const R = ed25519.Point.fromBytes(sig.subarray(0, 32), true);
    if (R.isSmallOrder() || !R.isTorsionFree()) return false;
    if (!ed25519.Point.fromBytes(key, false).isTorsionFree()) return false;
    return ed25519.verify(sig, utf8(hyperdhtBindMessage(seeder, namespace)), key, {
      zip215: false,
    });
  } catch {
    return false;
  }
}

function beaconContentFrom(value: JsonValue, seeder: string): NfxResult<BeaconContent> {
  if (!(value instanceof JsonObject)) return bad('content is not an object');
  if (asU64(value.get('v')) !== 1n) return bad('`v` must be 1');
  const videoText = stringField(value, 'video');
  if (!videoText.ok) return videoText;
  const video = VideoAddr.parse(videoText.value);
  if (!video.ok) return video;
  const rawEndpoints = value.get('endpoints');
  if (!isJsonArray(rawEndpoints)) return bad('`endpoints` must be an array');
  if (rawEndpoints.length === 0) return bad('`endpoints` must not be empty');
  const endpoints: Endpoint[] = [];
  const skipped: string[] = [];
  for (const raw of rawEndpoints) {
    const parsed = parseEndpoint(raw);
    if (!parsed.ok) return parsed;
    if (typeof parsed.value === 'string') skipped.push(parsed.value);
    else endpoints.push(parsed.value);
  }
  const rawChunks = value.get('chunks');
  let chunks: Chunks;
  if (rawChunks === 'all') {
    chunks = 'all';
  } else if (rawChunks instanceof JsonNumber) {
    const count = asU64(rawChunks);
    if (count === undefined) return bad('`chunks` is not a count');
    chunks = count;
  } else {
    return bad('`chunks` must be "all" or a count');
  }
  const priceHint = asU64(value.get('price_hint'));
  if (priceHint === undefined) return bad('`price_hint` must be a non-negative integer');
  const rawMints = value.get('accepts_mints');
  const acceptsMints =
    rawMints === undefined ? ok([]) : strings(rawMints, 'accepts_mints', isHttpsUrl);
  if (!acceptsMints.ok) return acceptsMints;
  const rawFree = value.get('free');
  if (rawFree !== undefined && typeof rawFree !== 'boolean') return bad('`free` must be a boolean');
  const free = rawFree ?? false;
  // NFX-03 §4: a paying seeder names its mints; there is no "any mint".
  if (!free && acceptsMints.value.length === 0) {
    return bad('`accepts_mints` is required and non-empty unless `free`');
  }
  const namespace = video.value.namespace.toString();
  // Each once: a beacon may name its peer again, with other renditions.
  const binds = new Map<string, Extract<Endpoint, { readonly t: 'hyperdht' }>>();
  for (const e of endpoints) if (e.t === 'hyperdht') binds.set(`${e.peer}:${e.bind}`, e);
  if (binds.size > MAX_HYPERDHT_BINDS) {
    return bad(`more than ${String(MAX_HYPERDHT_BINDS)} different \`hyperdht\` endpoints`);
  }
  for (const { peer, bind } of binds.values()) {
    if (!verifyHyperdhtBind(peer, bind, seeder, namespace)) {
      return bad('hyperdht `bind` does not verify for this seeder and network');
    }
  }
  return ok<BeaconContent>({
    v: 1,
    video: video.value,
    endpoints,
    skipped,
    chunks,
    priceHint,
    acceptsMints: acceptsMints.value,
    free,
  });
}

/** A known endpoint, or the `t` of an unknown one (skipped, NFX-03 §4). */
function parseEndpoint(raw: JsonValue): NfxResult<Endpoint | string> {
  if (!(raw instanceof JsonObject)) return bad('endpoint is not an object');
  const t = stringField(raw, 't');
  if (!t.ok) return t;
  switch (t.value) {
    case 'iroh': {
      const node = stringField(raw, 'node');
      if (!node.ok) return node;
      if (!isLowerHex(node.value, 64)) return bad('iroh `node` must be 64 lowercase hex');
      const rawTickets = raw.get('tickets');
      const tickets = new Map<string, string>();
      if (rawTickets instanceof JsonObject) {
        for (const key of [...rawTickets.entries.keys()].sort(compareCodePoints)) {
          const ticket = rawTickets.get(key);
          if (typeof ticket !== 'string' || utf8(ticket).length < 8) {
            return bad('iroh tickets must be strings of 8+ chars');
          }
          tickets.set(key, ticket);
        }
      } else if (rawTickets !== undefined) {
        return bad('iroh `tickets` must be an object');
      }
      const relay = raw.get('relay');
      const rawAddrs = raw.get('addrs');
      const addrs = rawAddrs === undefined ? ok([]) : strings(rawAddrs, 'addrs', () => true);
      if (!addrs.ok) return addrs;
      return ok<Endpoint>({
        t: 'iroh',
        node: node.value,
        relay: typeof relay === 'string' ? relay : '',
        addrs: addrs.value,
        tickets,
      });
    }
    case 'https': {
      const url = stringField(raw, 'url');
      if (!url.ok) return url;
      if (!isHttpsUrl(url.value)) return bad('https endpoint `url` must be an https URL');
      // Pear #97: the renditions an origin holds; absent = all.
      const renditions = heldRenditions(raw, 'https');
      if (!renditions.ok) return renditions;
      return ok<Endpoint>(
        renditions.value === undefined
          ? { t: 'https', url: url.value }
          : { t: 'https', url: url.value, renditions: renditions.value },
      );
    }
    case 'webrtc': {
      const rawTrackers = raw.get('tracker_urls');
      if (rawTrackers === undefined) return bad('webrtc endpoint needs `tracker_urls`');
      const trackerUrls = strings(
        rawTrackers,
        'tracker_urls',
        (u) => u.startsWith('wss://') || u.startsWith('ws://'),
      );
      if (!trackerUrls.ok) return trackerUrls;
      const rawRenditions = raw.get('renditions');
      const renditions =
        rawRenditions === undefined
          ? ok([])
          : strings(rawRenditions, 'renditions', (r) => r !== '' && r !== RESERVED_RENDITION_ID);
      if (!renditions.ok) return renditions;
      return ok<Endpoint>({
        t: 'webrtc',
        trackerUrls: trackerUrls.value,
        renditions: renditions.value,
      });
    }
    case 'hyper': {
      const drive = stringField(raw, 'drive');
      if (!drive.ok) return drive;
      if (!isLowerHex(drive.value, 64)) return bad('hyper `drive` must be 64 lowercase hex');
      return ok<Endpoint>({ t: 'hyper', drive: drive.value });
    }
    case 'hyperdht': {
      // Shapes here; the `bind` signature once the whole content (its network) is known.
      const peer = raw.get('peer');
      if (typeof peer !== 'string' || !isLowerHex(peer, 64)) {
        return bad('hyperdht `peer` must be 64 lowercase hex');
      }
      const bind = raw.get('bind');
      if (typeof bind !== 'string' || !isLowerHex(bind, 128)) {
        return bad('hyperdht `bind` must be 128 lowercase hex');
      }
      // NFX-12 §2 (2026-11-26): the renditions a partial seeder serves; absent = all.
      const renditions = heldRenditions(raw, 'hyperdht');
      if (!renditions.ok) return renditions;
      return ok<Endpoint>(
        renditions.value === undefined
          ? { t: 'hyperdht', peer, bind }
          : { t: 'hyperdht', peer, bind, renditions: renditions.value },
      );
    }
    case 'stun': {
      const rawAddrs = raw.get('addrs');
      if (rawAddrs === undefined) return bad('stun endpoint needs `addrs`');
      const addrs = strings(rawAddrs, 'addrs', isCanonicalSocketAddr);
      if (!addrs.ok) return addrs;
      if (addrs.value.length < 1 || addrs.value.length > MAX_STUN_ADDRS) {
        return bad('stun `addrs` must name 1 to 4 addresses');
      }
      if (new Set(addrs.value).size !== addrs.value.length) {
        return bad('stun `addrs` must not repeat an address');
      }
      return ok<Endpoint>({ t: 'stun', addrs: addrs.value });
    }
    default:
      return ok(t.value);
  }
}

function endpointText(e: Endpoint): string {
  const q = (s: string): string => JSON.stringify(s);
  switch (e.t) {
    case 'iroh': {
      // nfx-proto's `BTreeMap` order, whatever order the caller's Map was filled in.
      const tickets = [...e.tickets]
        .sort(([a], [b]) => compareCodePoints(a, b))
        .map(([k, v]) => `${q(k)}:${q(v)}`)
        .join(',');
      const members = [
        '"t":"iroh"',
        `"node":${q(e.node)}`,
        `"relay":${q(e.relay)}`,
        `"addrs":${JSON.stringify(e.addrs)}`,
        `"tickets":{${tickets}}`,
      ];
      return `{${members.join(',')}}`;
    }
    case 'https': {
      const renditions =
        e.renditions === undefined ? '' : `,"renditions":${JSON.stringify(e.renditions)}`;
      return `{"t":"https","url":${q(e.url)}${renditions}}`;
    }
    case 'webrtc': {
      const renditions =
        e.renditions.length > 0 ? `,"renditions":${JSON.stringify(e.renditions)}` : '';
      return `{"t":"webrtc","tracker_urls":${JSON.stringify(e.trackerUrls)}${renditions}}`;
    }
    case 'hyper':
      return `{"t":"hyper","drive":${q(e.drive)}}`;
    case 'hyperdht': {
      const renditions =
        e.renditions === undefined ? '' : `,"renditions":${JSON.stringify(e.renditions)}`;
      return `{"t":"hyperdht","peer":${q(e.peer)},"bind":${q(e.bind)}${renditions}}`;
    }
    case 'stun':
      return `{"t":"stun","addrs":${JSON.stringify(e.addrs)}}`;
  }
}

/** The single value of a required tag, as a beacon error. */
function tag(event: NostrEvent, name: string): NfxResult<string> {
  const found = singleTag(event, name);
  if (!found.ok) return bad(found.error.reason);
  return found.value === undefined ? bad(`missing \`${name}\` tag`) : ok(found.value[0]);
}

function stringField(obj: JsonObject, name: string): NfxResult<string> {
  const value = obj.get(name);
  return typeof value === 'string' ? ok(value) : bad(`\`${name}\` must be a string`);
}

/**
 * An endpoint's optional `renditions` (`https`, NFX-03 §4; `hyperdht`, NFX-12 §2): `undefined`
 * when absent (every rendition). Present, a non-empty list of distinct ids, none empty or `meta`;
 * anything else rejects the beacon whole (pear #104), as nfx-proto does and nfx's
 * `beacon-renditions.json` and `beacon-hyperdht.json` vectors require.
 */
function heldRenditions(
  raw: JsonObject,
  t: 'https' | 'hyperdht',
): NfxResult<readonly string[] | undefined> {
  const value = raw.get('renditions');
  if (value === undefined) return ok(undefined);
  const ids = strings(value, 'renditions', (r) => r !== '' && r !== RESERVED_RENDITION_ID);
  if (!ids.ok) return ids;
  if (ids.value.length === 0) return bad(`${t} \`renditions\` must name 1 or more renditions`);
  if (new Set(ids.value).size !== ids.value.length) {
    return bad(`${t} \`renditions\` must not repeat a rendition`);
  }
  return ok(ids.value);
}

function strings(
  value: JsonValue,
  name: string,
  accept: (s: string) => boolean,
): NfxResult<string[]> {
  if (!isJsonArray(value)) return bad(`\`${name}\` must be an array`);
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !accept(item)) return bad(`bad entry in \`${name}\``);
    out.push(item);
  }
  return ok(out);
}
