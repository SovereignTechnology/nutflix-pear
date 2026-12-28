/**
 * Parse a NIP-71 event into a `VideoManifest`. Accepts a superset of what `build`
 * emits and ignores unknown tags/imeta keys. Does NOT check the signature — that is
 * `verifyVideoEvent`'s job; `parseVideoEvent` must only be handed events that already
 * passed `verifyIncoming` (the type system cannot enforce that, the call sites do).
 */
import type {
  CashuP2pkPubkey,
  ManifestError,
  MintUrl,
  NostrEvent,
  NostrTag,
  PricePolicy,
  Rendition,
  Result,
  Sats,
  Sha256Hex,
  UnixSeconds,
  VideoManifest,
} from '../contracts/index.js';
import {
  DEFAULT_BLOCK_SIZE,
  MAX_IMAGE_BYTES,
  MAX_MIN_PAY_SATS,
  NostrKind,
} from '../contracts/index.js';
import { isHttpsUrl } from '../nfx/util.js';
import { normalizeMintUrl } from '../nostr/nutzap-info.js';
import { decodeHyperUrl } from './hyper-url.js';
import { imetaAll, imetaFirst, parseImetaTag } from './imeta.js';

const HEX64 = /^[0-9a-f]{64}$/;
const P2PK = /^0[23][0-9a-f]{64}$/;
/** Storyboard bounds: tiles per side of a sprite, and seconds per tile. */
const MAX_STORYBOARD_SIDE = 1000;
const MAX_STORYBOARD_INTERVAL_SEC = 1e6;

const fail = (error: ManifestError): Result<never, ManifestError> => ({ ok: false, error });

function first(tags: readonly NostrTag[], name: string): NostrTag | undefined {
  return tags.find((t) => t[0] === name);
}
function values(tags: readonly NostrTag[], name: string): string[] {
  const out: string[] = [];
  for (const t of tags) if (t[0] === name && t[1] !== undefined) out.push(t[1]);
  return out;
}

export function parseVideoEvent(ev: NostrEvent): Result<VideoManifest, ManifestError> {
  if (ev.kind !== NostrKind.Video && ev.kind !== NostrKind.ShortVideo) {
    return fail({ code: 'wrong-kind', kind: ev.kind });
  }
  const tags = ev.tags;

  const title = first(tags, 'title')?.[1];
  if (title === undefined || title === '') return fail({ code: 'missing-tag', tag: 'title' });

  const publishedRaw = first(tags, 'published_at')?.[1];
  const published = publishedRaw === undefined ? undefined : parseUintStr(publishedRaw);
  const publishedAt = (published ?? ev.created_at) as UnixSeconds;

  // ---- price policy --------------------------------------------------------------
  const mints = [...new Set(values(tags, 'mint').flatMap(payableMint))];
  if (mints.length === 0) return fail({ code: 'missing-tag', tag: 'mint' });

  const priceTag = first(tags, 'price');
  if (!priceTag) return fail({ code: 'missing-tag', tag: 'price' });
  const satsPerBlock = parseUintStr(priceTag[1]);
  if (satsPerBlock === undefined)
    return fail({ code: 'bad-price', reason: 'not a non-negative integer' });
  if (priceTag[2] !== undefined && priceTag[2] !== 'sat') {
    return fail({ code: 'bad-price', reason: `unit must be sat, got ${priceTag[2]}` });
  }
  const blockSizeRaw = first(tags, 'block_size')?.[1];
  const blockSize = blockSizeRaw === undefined ? DEFAULT_BLOCK_SIZE : parseUintStr(blockSizeRaw);
  if (blockSize === undefined || blockSize === 0)
    return fail({ code: 'bad-price', reason: 'bad block_size' });

  // v5: the batching target a creator may raise (the window it implies is capped downstream).
  const minpayTag = first(tags, 'minpay');
  let minPay: number | undefined;
  if (minpayTag) {
    minPay = parseUintStr(minpayTag[1]);
    if (minPay === undefined || minPay < 1 || minPay > MAX_MIN_PAY_SATS)
      return fail({ code: 'bad-price', reason: `minpay must be 1…${String(MAX_MIN_PAY_SATS)}` });
    if (minpayTag[2] !== undefined && minpayTag[2] !== 'sat')
      return fail({ code: 'bad-price', reason: `minpay unit must be sat, got ${minpayTag[2]}` });
  }

  const splitTag = first(tags, 'split');
  const split = splitTag
    ? parseSplit(splitTag)
    : { ok: true as const, value: { seeder: 50, creator: 50 } };
  if (!split.ok) return fail({ code: 'bad-split', reason: split.reason });

  const p2pk = first(tags, 'p2pk')?.[1];
  if (p2pk === undefined) return fail({ code: 'missing-tag', tag: 'p2pk' });
  if (!P2PK.test(p2pk))
    return fail({ code: 'bad-price', reason: 'p2pk is not a 33-byte compressed pubkey' });

  const price: PricePolicy = {
    satsPerBlock: satsPerBlock as Sats,
    blockSize,
    mints,
    split: split.value,
    ...(minPay === undefined ? {} : { minPaySats: minPay as Sats }),
    creatorP2pk: p2pk as CashuP2pkPubkey,
  };

  // ---- renditions ----------------------------------------------------------------
  const imetas = tags.filter((t) => t[0] === 'imeta');
  if (imetas.length === 0) return fail({ code: 'missing-tag', tag: 'imeta' });
  const renditions: Rendition[] = [];
  for (const [index, tag] of imetas.entries()) {
    const r = parseRendition(tag, index);
    if (!r.ok) return r;
    renditions.push(r.value);
  }

  const durationRaw = first(tags, 'duration')?.[1];
  const durationSec = durationRaw === undefined ? undefined : parseNonNegNumber(durationRaw);

  const manifest: VideoManifest = {
    id: ev.id,
    kind: ev.kind,
    author: ev.pubkey,
    title,
    description: ev.content,
    publishedAt,
    ...(durationSec === undefined ? {} : { durationSec }),
    tags: values(tags, 't'),
    renditions,
    price,
    blossomServers: values(tags, 'blossom').filter(isHttpsLink),
    event: ev,
  };
  return { ok: true, value: manifest };
}

function parseRendition(tag: NostrTag, index: number): Result<Rendition, ManifestError> {
  const bad = (reason: string): Result<never, ManifestError> =>
    fail({ code: 'bad-imeta', index, reason });
  const entries = parseImetaTag(tag);
  if (!entries) return bad('imeta entries must be "key value"');
  // One reader takes the first of two, another the last: they would not play the same file.
  for (const key of ['url', 'm', 'x', 'size'])
    if (imetaAll(entries, key).length > 1) return bad(`${key} is given more than once`);
  const url = imetaFirst(entries, 'url');
  if (url === undefined) return bad('missing url');
  const x = imetaFirst(entries, 'x');
  if (x === undefined) return bad('missing x (sha256)');
  if (!HEX64.test(x)) return bad('x is not a sha256 hex');
  const mime = imetaFirst(entries, 'm');
  if (mime === undefined) return bad('missing m (mime type)');
  const sizeRaw = imetaFirst(entries, 'size');
  const size = sizeRaw === undefined ? undefined : parseUintStr(sizeRaw);
  if (size === undefined) return bad('missing or invalid size');
  const hyper = decodeHyperUrl(url, size);
  if (!hyper) return bad('url is not a well-formed hyper:// reference');

  let width: number | undefined;
  let height: number | undefined;
  const dim = imetaFirst(entries, 'dim');
  if (dim !== undefined) {
    const m = /^(\d{1,6})x(\d{1,6})$/.exec(dim);
    if (!m) return bad('dim must be <w>x<h>');
    width = Number(m[1]);
    height = Number(m[2]);
  }

  // Links to other hosts are https or left out: an `http:` or `file:` link would be asked for on
  // the reader's own machine or network. A video still plays without a picture or captions.
  const imageEntry = imetaFirst(entries, 'image');
  const imageUrl =
    imageEntry !== undefined && (imageEntry.startsWith('hyper://') || isHttpsLink(imageEntry))
      ? imageEntry
      : undefined;
  const imageX = imetaFirst(entries, 'image-x');
  if (imageX !== undefined && !HEX64.test(imageX)) return bad('image-x is not a sha256 hex');
  const imageSizeRaw = imetaFirst(entries, 'image-size');
  const imageSize = imageSizeRaw === undefined ? undefined : parseUintStr(imageSizeRaw);
  if (
    imageSizeRaw !== undefined &&
    (imageSize === undefined || imageSize < 1 || imageSize > MAX_IMAGE_BYTES)
  )
    return bad('image-size is not a byte count within the image cap');
  // ADR 0015: a thumbnail in the creator's profile core must name its hash and size, and its
  // hyper:// reference must agree with that size.
  if (imageUrl?.startsWith('hyper://') === true) {
    if (imageX === undefined || imageSize === undefined)
      return bad('a hyper:// image needs image-x and image-size');
    if (!decodeHyperUrl(imageUrl, imageSize))
      return bad('image is not a well-formed hyper:// reference');
  }

  const label =
    imetaFirst(entries, 'label') ?? (height !== undefined ? `${height}p` : `variant-${index + 1}`);
  const bitrateRaw = imetaFirst(entries, 'bitrate');
  const bitrateBps = bitrateRaw === undefined ? undefined : parseNonNegNumber(bitrateRaw);
  const placeholder = imetaFirst(entries, 'placeholder');

  const captions: { lang: string; url: string; sha256?: Sha256Hex }[] = [];
  for (const c of imetaAll(entries, 'caption')) {
    const parts = c.split(' ');
    const [lang, curl, sha] = parts;
    if (parts.length < 2 || parts.length > 3 || !lang || !curl)
      return bad('caption must be <lang> <url> [sha256]');
    if (sha !== undefined && !HEX64.test(sha)) return bad('caption sha256 is not hex');
    if (!isHttpsLink(curl)) continue;
    captions.push({ lang, url: curl, ...(sha === undefined ? {} : { sha256: sha as Sha256Hex }) });
  }

  let storyboard: Rendition['storyboard'];
  const sb = imetaFirst(entries, 'storyboard');
  if (sb !== undefined) {
    const parts = sb.split(' ');
    const [surl, cols, rows, interval, sha] = parts;
    if (parts.length < 4 || parts.length > 5 || !surl)
      return bad('storyboard must be <url> <cols> <rows> <intervalSec> [sha256]');
    const c = parseUintStr(cols);
    const r = parseUintStr(rows);
    const i = parseNonNegNumber(interval ?? '');
    if (c === undefined || r === undefined || i === undefined)
      return bad('storyboard numbers are invalid');
    if (sha !== undefined && !HEX64.test(sha)) return bad('storyboard sha256 is not hex');
    // One that no player can cut into tiles is left out too.
    if (isHttpsLink(surl) && isSide(c) && isSide(r) && i <= MAX_STORYBOARD_INTERVAL_SEC)
      storyboard = {
        url: surl,
        cols: c,
        rows: r,
        intervalSec: i,
        ...(sha === undefined ? {} : { sha256: sha as Sha256Hex }),
      };
  }

  const rendition: Rendition = {
    label,
    mime,
    sha256: x as Sha256Hex,
    size,
    ...(width === undefined ? {} : { width }),
    ...(height === undefined ? {} : { height }),
    ...(bitrateBps === undefined ? {} : { bitrateKbps: bitrateBps / 1000 }),
    hyper,
    hyperUrl: url,
    fallbacks: imetaAll(entries, 'fallback').filter(isHttpsLink),
    ...(imageUrl === undefined
      ? {}
      : {
          image: {
            url: imageUrl,
            ...(imageX === undefined ? {} : { sha256: imageX as Sha256Hex }),
            ...(imageSize === undefined ? {} : { size: imageSize }),
          },
        }),
    ...(placeholder === undefined ? {} : { placeholder }),
    ...(captions.length === 0 ? {} : { captions }),
    ...(storyboard === undefined ? {} : { storyboard }),
  };
  return { ok: true, value: rendition };
}

function parseSplit(
  tag: NostrTag,
): { ok: true; value: { seeder: number; creator: number } } | { ok: false; reason: string } {
  let seeder: number | undefined;
  let creator: number | undefined;
  for (const part of tag.slice(1)) {
    const m = /^(seeder|creator):(\d{1,3})$/.exec(part);
    if (!m) return { ok: false, reason: `unrecognised split entry "${part}"` };
    if (m[1] === 'seeder') seeder = Number(m[2]);
    else creator = Number(m[2]);
  }
  if (seeder === undefined || creator === undefined)
    return { ok: false, reason: 'split needs both seeder and creator' };
  if (seeder + creator !== 100)
    return { ok: false, reason: `split sums to ${seeder + creator}, not 100` };
  return { ok: true, value: { seeder, creator } };
}

/**
 * A mint to pay at: https, no user-info or query, in the one spelling wallets keep (host in lower
 * case, no slash at the end). Whoever pays or is paid compares these strings.
 */
function payableMint(raw: string): MintUrl[] {
  const url = normalizeMintUrl(raw);
  return url !== null && isHttpsUrl(url) && !url.includes('?') ? [url] : [];
}

/** As `isHttpsUrl`, with the scheme in any case: `HTTPS://` leads to the same place. */
function isHttpsLink(s: string): boolean {
  return isHttpsUrl(s.replace(/^https:/i, 'https:'));
}

/** A number of storyboard columns or rows. */
function isSide(n: number): boolean {
  return n >= 1 && n <= MAX_STORYBOARD_SIDE;
}

function parseUintStr(s: string | undefined): number | undefined {
  if (s === undefined || !/^\d{1,15}$/.test(s)) return undefined;
  return Number(s);
}

function parseNonNegNumber(s: string): number | undefined {
  if (!/^\d{1,12}(\.\d{1,6})?$/.test(s)) return undefined;
  return Number(s);
}
