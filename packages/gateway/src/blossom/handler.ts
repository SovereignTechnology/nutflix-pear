/**
 * Blossom HTTP (build-plan §5.2): BUD-01 `GET/HEAD /<sha256>[.ext]` with ranges, BUD-02
 * `PUT /upload` + `GET /list/<pubkey>`, BUD-04 `PUT /mirror`, BUD-06 `HEAD /upload`, BUD-09
 * `PUT /report`. Served straight from the seeder's sha256 → blob index; an upload makes
 * the gateway the blob's first seeder (`seeder.putFile`).
 *
 * Every verb that needs authorization goes through the injected `BlossomAuth` interface
 * (`src/auth/index.ts`, LOCKED — the implementation is Stage 2's). This file never parses
 * a token, never checks a signature, and never echoes a header: rejections carry only the
 * fixed `reason` string from the interface. With no `BlossomAuth` wired (Stage 1 runtime)
 * the authenticated verbs answer 503 rather than degrading to "open".
 *
 * `hypercore-blob-server` was read (node_modules/hypercore-blob-server/index.js) and NOT
 * embedded: it owns its own listener, addresses blobs by `?key=&blob=&token=`, and its
 * range parser drops suffix ranges. Its range/416 semantics are reproduced in `range.ts`.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { unlink } from 'node:fs/promises';
import path from 'node:path';

import type { NostrPubkey, Sha256Hex } from '@sovit/core';
import type { CasEntry, Logger, Seeder } from '@sovit/seeder';

import type { BlossomAuth, BlossomVerb } from '../auth/index.js';
import type { BlossomConfig, HttpLimits } from '../config.js';
import { readTextBody, spoolIterableToFile, spoolToFile } from '../http/body.js';
import type { BodyFailure } from '../http/body.js';
import { resolveRange } from './range.js';
import type { OwnerIndex, ReportStore, StoredReport } from './store.js';

export const UPLOAD_SPOOL_DIR = 'upload-spool' as const;
/** F15: what a pubkey over `blossom.maxBytesPerPubkey` is told. */
export const QUOTA_REASON = 'upload quota exceeded for this pubkey';
const HEX64 = /^[0-9a-f]{64}$/;
const BLOB_PATH = /^\/([0-9a-fA-F]{64})(?:\.[A-Za-z0-9]{1,16})?$/;
const LIST_PATH = /^\/list\/([0-9a-fA-F]{64})$/;
const OCTET = 'application/octet-stream';

/** MIME → file extension for descriptor URLs (BUD-02 "MUST include a file extension"). */
const EXT_BY_MIME: Readonly<Record<string, string>> = {
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'audio/mpeg': 'mp3',
  'audio/ogg': 'ogg',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'image/svg+xml': 'svg',
  'application/pdf': 'pdf',
  'text/vtt': 'vtt',
  'text/plain': 'txt',
  'application/json': 'json',
  [OCTET]: 'bin',
};

export interface BlobDescriptor {
  readonly url: string;
  readonly sha256: Sha256Hex;
  readonly size: number;
  readonly type: string;
  readonly uploaded: number;
}

/** Outbound fetch for BUD-04 mirroring. Injected so tests never touch the network. */
export type MirrorFetch = (url: URL) => Promise<{
  readonly status: number;
  readonly contentType: string | null;
  readonly contentLength: number | null;
  readonly body: AsyncIterable<Uint8Array>;
} | null>;

export interface BlossomHandlerOptions {
  readonly seeder: Seeder;
  /** `null` = no authorization provider wired; authenticated verbs answer 503. */
  readonly auth: BlossomAuth | null;
  readonly config: BlossomConfig;
  readonly http: HttpLimits;
  readonly dataDir: string;
  readonly owners: OwnerIndex;
  readonly reports: ReportStore;
  readonly logger: Logger;
  /** Milliseconds since epoch. */
  readonly now?: () => number;
  readonly mirrorFetch?: MirrorFetch;
}

type Res = ServerResponse;

/**
 * Every Blossom response is CORS-open (BUD-01) — and, because anyone can make the gateway serve
 * bytes on its own origin, it is also never a live document there (security review F3): no MIME
 * sniffing, and a sandboxing CSP should a browser ever render one of these responses directly.
 * `<video>`, `<img>` and `fetch()` from other origins are unaffected by either header.
 */
function cors(res: Res): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
}

/**
 * Types a browser renders inertly (media, images without script, plain text, JSON). Anything else
 * a blob was stored as — `text/html`, `image/svg+xml`, `application/xhtml+xml`, PDF, scripts,
 * unknown types — is served as an `application/octet-stream` attachment, whatever the uploader
 * claimed (F3).
 */
const INLINE_SAFE_MIME: ReadonlySet<string> = new Set([
  'video/mp4',
  'video/webm',
  'video/quicktime',
  'audio/mpeg',
  'audio/ogg',
  'audio/mp4',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
  'text/vtt',
  'text/plain',
  'application/json',
  'application/octet-stream',
]);

/** What `GET /<sha256>` serves a stored MIME type as. */
export function servedAs(mime: string | undefined): {
  readonly contentType: string;
  readonly attachment: boolean;
} {
  const m = mime ?? OCTET;
  return INLINE_SAFE_MIME.has(m)
    ? { contentType: m, attachment: false }
    : { contentType: OCTET, attachment: true };
}

/**
 * Largest body `PUT /upload` spools BEFORE the token is checked, i.e. when the client sent no
 * `X-SHA-256` (the token then has to be checked against the hash of the body). Bigger bodies must
 * name their hash up front, so an unauthenticated client cannot make the gateway write gigabytes
 * to disk (F15). nostr-tools' Blossom client always sends the header.
 */
export const MAX_UNHASHED_UPLOAD_BYTES = 8 * 1024 * 1024;

/**
 * How long `PUT /upload` may take for the body it declared. The sender has to keep that pace all
 * along (about 100 KB/s for 2 GiB): the bytes it declared are held from the start, and nobody else
 * can have them meanwhile.
 */
export const MAX_UPLOAD_TIME_MS = 6 * 60 * 60 * 1000;

function fail(
  res: Res,
  status: number,
  reason: string,
  extra?: Readonly<Record<string, string>>,
): void {
  cors(res);
  res.statusCode = status;
  res.setHeader('X-Reason', reason);
  // An error may leave an unread request body behind (over-cap PUT): close rather than
  // let Node drain gigabytes into /dev/null to keep the connection alive.
  res.setHeader('Connection', 'close');
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  if (extra) for (const [k, v] of Object.entries(extra)) res.setHeader(k, v);
  res.end(reason);
}

function json(res: Res, status: number, body: unknown): void {
  cors(res);
  res.statusCode = status;
  const text = JSON.stringify(body);
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Length', String(Buffer.byteLength(text)));
  res.end(text);
}

function header(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

function bodyFailureStatus(f: BodyFailure): { status: number; reason: string } {
  switch (f) {
    case 'too-large':
      return { status: 413, reason: 'body exceeds size limit' };
    case 'idle-timeout':
      return { status: 408, reason: 'body idle timeout' };
    case 'aborted':
      return { status: 400, reason: 'request aborted' };
    case 'io':
      return { status: 500, reason: 'storage error' };
  }
}

/** BUD-03 rule: the sha256 is the LAST 64-hex segment of the URL path. */
export function sha256FromUrlPath(pathname: string): Sha256Hex | null {
  const all = pathname.match(/[0-9a-fA-F]{64}/g);
  if (!all) return null;
  const last = all[all.length - 1];
  return last === undefined ? null : (last.toLowerCase() as Sha256Hex);
}

function mimeOf(raw: string | undefined, allowed: readonly string[] | null): string | null {
  const m = (raw ?? OCTET).split(';')[0]?.trim().toLowerCase() ?? OCTET;
  const mime = m === '' ? OCTET : m;
  if (allowed !== null && !allowed.includes(mime)) return null;
  return mime;
}

export class BlossomHandler {
  private readonly seeder: Seeder;
  private readonly auth: BlossomAuth | null;
  private readonly cfg: BlossomConfig;
  private readonly limits: HttpLimits;
  private readonly spoolDir: string;
  private readonly owners: OwnerIndex;
  private readonly reports: ReportStore;
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly mirrorFetch: MirrorFetch | null;
  private spoolSeq = 0;

  constructor(o: BlossomHandlerOptions) {
    this.seeder = o.seeder;
    this.auth = o.auth;
    this.cfg = o.config;
    this.limits = o.http;
    this.spoolDir = path.join(o.dataDir, UPLOAD_SPOOL_DIR);
    this.owners = o.owners;
    this.reports = o.reports;
    this.log = o.logger.child({ component: 'blossom' });
    this.now = o.now ?? Date.now;
    this.mirrorFetch = o.mirrorFetch ?? null;
  }

  descriptor(e: CasEntry): BlobDescriptor {
    const type = e.mime ?? OCTET;
    const ext = EXT_BY_MIME[type] ?? 'bin';
    return {
      url: `${this.cfg.publicUrl}/${e.sha256}.${ext}`,
      sha256: e.sha256,
      size: e.size,
      type,
      uploaded: e.addedAt,
    };
  }

  /** Route one request. Resolves when the response has been started/ended. */
  async handle(req: IncomingMessage, res: Res): Promise<void> {
    const method = req.method ?? 'GET';
    const url = req.url ?? '/';
    const pathname = url.split('?')[0] ?? '/';

    if (method === 'OPTIONS') {
      cors(res);
      res.statusCode = 204;
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, *');
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, PUT, DELETE');
      res.setHeader('Access-Control-Max-Age', '86400');
      res.end();
      return;
    }

    const blob = BLOB_PATH.exec(pathname);
    if (blob) {
      const sha = (blob[1] ?? '').toLowerCase() as Sha256Hex;
      if (method === 'GET' || method === 'HEAD') {
        await this.getBlob(req, res, sha, method === 'HEAD');
        return;
      }
      if (method === 'DELETE') {
        fail(res, 405, 'delete not supported', { Allow: 'GET, HEAD' });
        return;
      }
      fail(res, 405, 'method not allowed', { Allow: 'GET, HEAD' });
      return;
    }

    if (pathname === '/upload') {
      if (method === 'PUT') {
        await this.putUpload(req, res);
        return;
      }
      if (method === 'HEAD') {
        await this.headUpload(req, res);
        return;
      }
      fail(res, 405, 'method not allowed', { Allow: 'PUT, HEAD' });
      return;
    }

    if (pathname === '/mirror') {
      if (method === 'PUT') {
        await this.putMirror(req, res);
        return;
      }
      fail(res, 405, 'method not allowed', { Allow: 'PUT' });
      return;
    }

    if (pathname === '/report') {
      if (method === 'PUT') {
        await this.putReport(req, res);
        return;
      }
      fail(res, 405, 'method not allowed', { Allow: 'PUT' });
      return;
    }

    const list = LIST_PATH.exec(pathname);
    if (list) {
      if (method !== 'GET') {
        fail(res, 405, 'method not allowed', { Allow: 'GET' });
        return;
      }
      const pk = (list[1] ?? '').toLowerCase() as NostrPubkey;
      const entries = this.owners
        .list(pk)
        .map((s) => this.seeder.blob(s))
        .filter((e): e is CasEntry => e !== undefined)
        .map((e) => this.descriptor(e));
      json(res, 200, entries);
      return;
    }

    if (pathname === '/') {
      fail(res, 404, 'blossom server: GET /<sha256>, PUT /upload, PUT /mirror, PUT /report');
      return;
    }
    fail(res, 404, 'not found');
  }

  // ------------------------------------------------------------------ BUD-01

  private async getBlob(
    req: IncomingMessage,
    res: Res,
    sha: Sha256Hex,
    head: boolean,
  ): Promise<void> {
    const entry = this.seeder.blob(sha);
    if (!entry) {
      fail(res, 404, 'blob not found');
      return;
    }
    cors(res);
    res.setHeader('Accept-Ranges', 'bytes');
    const served = servedAs(entry.mime);
    res.setHeader('Content-Type', served.contentType);
    if (served.attachment)
      res.setHeader('Content-Disposition', `attachment; filename="${entry.sha256}.bin"`);
    res.setHeader('ETag', `"${entry.sha256}"`);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');

    const range = resolveRange(header(req, 'range'), entry.size);
    let start = 0;
    let end = entry.size - 1;
    if (range.kind === 'unsatisfiable') {
      res.statusCode = 416;
      res.setHeader('Content-Range', `bytes */${entry.size}`);
      res.setHeader('X-Reason', 'range not satisfiable');
      res.end();
      return;
    }
    if (range.kind === 'partial') {
      start = range.start;
      end = range.end;
      res.statusCode = 206;
      res.setHeader('Content-Range', `bytes ${start}-${end}/${entry.size}`);
    } else {
      res.statusCode = 200;
    }
    const length = entry.size === 0 ? 0 : end - start + 1;
    res.setHeader('Content-Length', String(length));
    if (head || length === 0) {
      res.end();
      return;
    }

    const rs = this.seeder.createBlobReadStream(sha, { start, end, wait: true });
    if (rs === null) {
      // Index and store disagree (core not open). Nothing has been sent yet.
      res.removeHeader('Content-Length');
      res.statusCode = 503;
      res.setHeader('X-Reason', 'blob temporarily unavailable');
      res.end();
      return;
    }
    let sent = 0;
    const onClose = (): void => {
      if (!rs.destroyed) rs.destroy();
    };
    res.on('close', onClose);
    try {
      for await (const chunk of rs) {
        if (res.destroyed) break;
        sent += chunk.byteLength;
        if (!res.write(chunk))
          await new Promise<void>((resolve) => {
            res.once('drain', resolve);
            res.once('close', resolve);
          });
      }
      if (!res.destroyed) {
        if (sent === length) res.end();
        else res.destroy();
      }
    } catch (err) {
      this.log.warn('blob read failed mid-response', { sha256: sha, sent, error: err });
      res.destroy();
    } finally {
      res.off('close', onClose);
    }
  }

  // ------------------------------------------------------------------ auth boundary

  private async authorize(
    req: IncomingMessage,
    res: Res,
    verb: BlossomVerb,
    sha256: Sha256Hex | null,
    headerOverride?: string,
  ): Promise<NostrPubkey | null> {
    if (this.auth === null) {
      fail(res, 503, 'authorization provider unavailable');
      return null;
    }
    const h = headerOverride ?? header(req, 'authorization');
    if (h === undefined || h === '') {
      fail(res, 401, 'authorization required');
      return null;
    }
    const now = Math.floor(this.now() / 1000);
    const r = await this.auth.verify(
      sha256 === null ? { verb, header: h, now } : { verb, header: h, sha256, now },
    );
    if (!r.ok) {
      this.log.info('blossom auth rejected', { verb, reason: r.reason, status: r.status });
      fail(res, r.status, `unauthorized: ${r.reason}`);
      return null;
    }
    return r.pubkey;
  }

  // ------------------------------------------------------------------ BUD-02 / BUD-06

  /** F15: bytes of uploads in flight, per pubkey (two at once cannot both slip under the quota). */
  private readonly reserved = new Map<string, number>();

  /** Bytes `pubkey` owns now (blobs still stored) plus its uploads in flight. */
  private usage(pubkey: NostrPubkey): number {
    let n = this.reserved.get(pubkey) ?? 0;
    for (const sha of this.owners.list(pubkey)) n += this.seeder.blob(sha)?.size ?? 0;
    return n;
  }

  /**
   * Would `bytes` more (for `sha`, `null` = not known yet) take `pubkey` over its quota? A blob it
   * already owns costs nothing.
   */
  private overQuota(pubkey: NostrPubkey, sha: string | null, bytes: number): boolean {
    const quota = this.cfg.maxBytesPerPubkey;
    if (quota === null) return false;
    if (sha !== null && this.owners.owns(pubkey, sha)) return false;
    return this.usage(pubkey) + bytes > quota;
  }

  /**
   * Is there disk for `bytes` more, next to the uploads in flight? One that is being stored counts
   * twice, which it is: its spool file is still there.
   */
  private hasRoom(bytes: number): boolean {
    let inFlight = 0;
    for (const n of this.reserved.values()) inFlight += n;
    return this.seeder.diskCap.freeBytes - inFlight >= bytes;
  }

  /** Hold `bytes` of `pubkey`'s quota while an upload runs; the returned function frees them. */
  private reserve(pubkey: NostrPubkey, bytes: number): () => void {
    this.reserved.set(pubkey, (this.reserved.get(pubkey) ?? 0) + bytes);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const left = (this.reserved.get(pubkey) ?? 0) - bytes;
      if (left > 0) this.reserved.set(pubkey, left);
      else this.reserved.delete(pubkey);
    };
  }

  private spoolPath(): string {
    return path.join(this.spoolDir, `up-${String(this.now())}-${String(++this.spoolSeq)}.part`);
  }

  private async headUpload(req: IncomingMessage, res: Res): Promise<void> {
    if (!this.cfg.allowUpload) {
      fail(res, 403, 'uploads disabled');
      return;
    }
    const sha = header(req, 'x-sha-256');
    if (sha === undefined || !HEX64.test(sha)) {
      fail(res, 400, 'X-SHA-256 must be 64 lower-case hex chars');
      return;
    }
    const lenRaw = header(req, 'x-content-length');
    if (lenRaw === undefined) {
      fail(res, 411, 'X-Content-Length required');
      return;
    }
    const len = Number(lenRaw);
    if (!Number.isSafeInteger(len) || len < 0) {
      fail(res, 400, 'X-Content-Length must be a non-negative integer');
      return;
    }
    if (len > this.limits.maxUploadBytes) {
      fail(res, 413, `blob too large; max ${this.limits.maxUploadBytes} bytes`);
      return;
    }
    if (mimeOf(header(req, 'x-content-type'), this.cfg.allowedMimeTypes) === null) {
      fail(res, 415, 'blob type not accepted');
      return;
    }
    if (this.cfg.authHeadUpload) {
      const pk = await this.authorize(req, res, 'upload', sha as Sha256Hex);
      if (pk === null) return;
      if (this.overQuota(pk, sha, len)) {
        fail(res, 413, QUOTA_REASON);
        return;
      }
    }
    if (!this.seeder.hasBlob(sha) && !this.hasRoom(len)) {
      fail(res, 507, 'insufficient storage');
      return;
    }
    cors(res);
    res.statusCode = 200;
    res.end();
  }

  private async putUpload(req: IncomingMessage, res: Res): Promise<void> {
    if (!this.cfg.allowUpload) {
      fail(res, 403, 'uploads disabled');
      return;
    }
    const lenRaw = header(req, 'content-length');
    if (lenRaw === undefined) {
      fail(res, 411, 'Content-Length required');
      return;
    }
    const declared = Number(lenRaw);
    if (!Number.isSafeInteger(declared) || declared < 0) {
      fail(res, 400, 'Content-Length must be a non-negative integer');
      return;
    }
    if (declared > this.limits.maxUploadBytes) {
      fail(res, 413, `blob too large; max ${this.limits.maxUploadBytes} bytes`);
      return;
    }
    const claimed = header(req, 'x-sha-256');
    if (claimed !== undefined && !HEX64.test(claimed)) {
      fail(res, 400, 'X-SHA-256 must be 64 lower-case hex chars');
      return;
    }
    if (claimed === undefined && declared > MAX_UNHASHED_UPLOAD_BYTES) {
      fail(
        res,
        400,
        `X-SHA-256 is required for uploads over ${String(MAX_UNHASHED_UPLOAD_BYTES)} bytes`,
      );
      return;
    }
    const mime = mimeOf(header(req, 'content-type'), this.cfg.allowedMimeTypes);
    if (mime === null) {
      fail(res, 415, 'blob type not accepted');
      return;
    }
    // With a claimed hash the token is checked BEFORE any body byte is accepted.
    let pubkey: NostrPubkey | null = null;
    let release: () => void = () => undefined;
    if (claimed !== undefined) {
      pubkey = await this.authorize(req, res, 'upload', claimed as Sha256Hex);
      if (pubkey === null) return;
      // F15: the quota is checked, and the bytes held, before any body byte is accepted.
      if (this.overQuota(pubkey, claimed, declared)) {
        fail(res, 413, QUOTA_REASON);
        return;
      }
      const existing = this.seeder.blob(claimed);
      if (existing) {
        // The answer is known without the body, which Node reads and drops.
        if (existing.size !== declared) fail(res, 409, 'X-SHA-256 does not match body');
        else this.answerExisting(res, pubkey, existing);
        return;
      }
      if (!this.hasRoom(declared)) {
        fail(res, 507, 'insufficient storage');
        return;
      }
      release = this.reserve(pubkey, declared);
    }
    try {
      await this.storeUpload(req, res, { declared, claimed, mime, pubkey, release });
    } finally {
      release();
    }
  }

  /** 200 for a blob that is stored already; `pubkey` owns it too from now on. */
  private answerExisting(res: Res, pubkey: NostrPubkey, existing: CasEntry): void {
    this.owners.add(pubkey, existing.sha256);
    this.log.info('blob uploaded', {
      sha256: existing.sha256,
      size: existing.size,
      pubkey,
      deduplicated: true,
    });
    json(res, 200, this.descriptor(existing));
  }

  private async storeUpload(
    req: IncomingMessage,
    res: Res,
    o: {
      readonly declared: number;
      readonly claimed: string | undefined;
      readonly mime: string;
      readonly pubkey: NostrPubkey | null;
      readonly release: () => void;
    },
  ): Promise<void> {
    const { declared, claimed, mime } = o;
    let { pubkey, release } = o;
    const tmp = this.spoolPath();
    const spooled = await spoolToFile(req, tmp, {
      maxBytes: this.limits.maxUploadBytes,
      idleMs: this.limits.bodyIdleTimeoutMs,
      pace: { bytes: declared, withinMs: MAX_UPLOAD_TIME_MS },
    });
    if (!spooled.ok) {
      const { status, reason } = bodyFailureStatus(spooled.reason);
      if (spooled.reason !== 'aborted') fail(res, status, reason);
      else res.destroy();
      return;
    }
    try {
      if (spooled.size !== declared) {
        fail(res, 400, 'body length does not match Content-Length');
        return;
      }
      if (claimed !== undefined && claimed !== spooled.sha256) {
        fail(res, 409, 'X-SHA-256 does not match body');
        return;
      }
      const sha = spooled.sha256 as Sha256Hex;
      if (pubkey === null) {
        // A small upload without X-SHA-256: authorised (and its quota checked) now.
        pubkey = await this.authorize(req, res, 'upload', sha);
        if (pubkey === null) return;
        if (this.overQuota(pubkey, sha, spooled.size)) {
          fail(res, 413, QUOTA_REASON);
          return;
        }
      }

      // Dedupe / cap are decided HERE, before `putFile`: the seeder's `putStream` opens
      // its second read stream eagerly and never consumes it on those two early returns,
      // so the spool file must outlive an open it would otherwise race (docs/archive/lanes/L3.md).
      const existing = this.seeder.blob(sha);
      if (existing) {
        release();
        this.answerExisting(res, pubkey, existing);
        return;
      }
      // With a claimed hash it has been held from its start: that must not count against itself.
      const room =
        claimed === undefined
          ? this.hasRoom(spooled.size)
          : this.seeder.diskCap.freeBytes >= spooled.size;
      if (!room) {
        fail(res, 507, 'insufficient storage');
        return;
      }
      if (claimed === undefined) release = this.reserve(pubkey, spooled.size);
      const r = await this.seeder.putFile(tmp, { mime });
      if (!r.ok) {
        switch (r.error.code) {
          case 'disk-cap':
            fail(res, 507, 'insufficient storage');
            return;
          case 'size-mismatch':
          case 'not-a-file':
            fail(res, 400, 'upload could not be stored');
            return;
          case 'write-failed':
            fail(res, 500, 'storage error');
            return;
        }
      }
      if (r.entry.sha256 !== sha) {
        // Cannot happen (same bytes, same hash function) — refuse rather than mis-attribute.
        this.log.error('spool hash and seeder hash disagree', {
          sha256: sha,
          entry: r.entry.sha256,
        });
        fail(res, 500, 'storage error');
        return;
      }
      this.owners.add(pubkey, sha);
      // Counted as stored from here on. Freed before the answer: with it, the client may send its
      // next upload at once.
      release();
      this.log.info('blob uploaded', {
        sha256: sha,
        size: r.entry.size,
        pubkey,
        deduplicated: r.deduplicated,
      });
      json(res, r.deduplicated ? 200 : 201, this.descriptor(r.entry));
    } finally {
      release();
      await unlink(tmp).catch(() => undefined);
    }
  }

  // ------------------------------------------------------------------ BUD-04

  private async putMirror(req: IncomingMessage, res: Res): Promise<void> {
    if (!this.cfg.allowMirror || this.mirrorFetch === null) {
      fail(res, 403, 'mirroring disabled');
      return;
    }
    const body = await readTextBody(req, {
      maxBytes: this.limits.maxJsonBodyBytes,
      idleMs: this.limits.bodyIdleTimeoutMs,
    });
    if (!body.ok) {
      const { status, reason } = bodyFailureStatus(body.reason);
      fail(res, status, reason);
      return;
    }
    let target: URL;
    try {
      const parsed: unknown = JSON.parse(body.text);
      const u =
        typeof parsed === 'object' && parsed !== null
          ? (parsed as Record<string, unknown>)['url']
          : undefined;
      if (typeof u !== 'string') throw new Error('no url');
      target = new URL(u);
    } catch {
      fail(res, 400, 'body must be {"url": "<http(s) url>"}');
      return;
    }
    if (target.protocol !== 'https:' && target.protocol !== 'http:') {
      fail(res, 400, 'url must be http(s)');
      return;
    }
    if (!this.cfg.mirrorAllowedHosts.includes(target.host)) {
      fail(res, 403, 'origin host not allowed');
      return;
    }
    const sha = sha256FromUrlPath(target.pathname);
    if (sha === null) {
      fail(res, 400, 'url does not contain a sha256');
      return;
    }
    const pubkey = await this.authorize(req, res, 'mirror', sha);
    if (pubkey === null) return;

    const existing = this.seeder.blob(sha);
    if (existing) {
      if (this.overQuota(pubkey, sha, existing.size)) {
        fail(res, 413, QUOTA_REASON);
        return;
      }
      this.owners.add(pubkey, sha);
      json(res, 200, this.descriptor(existing));
      return;
    }

    let origin: Awaited<ReturnType<MirrorFetch>>;
    try {
      origin = await this.mirrorFetch(target);
    } catch {
      origin = null;
    }
    if (origin === null || origin.status < 200 || origin.status >= 300) {
      fail(res, 502, 'could not fetch blob from origin');
      return;
    }
    if (origin.contentLength !== null && origin.contentLength > this.limits.maxUploadBytes) {
      fail(res, 413, `blob too large; max ${this.limits.maxUploadBytes} bytes`);
      return;
    }
    const mime = mimeOf(origin.contentType ?? undefined, this.cfg.allowedMimeTypes);
    if (mime === null) {
      fail(res, 415, 'blob type not accepted');
      return;
    }
    // F15: a declared length is checked and held before fetching; an undeclared one after.
    const hold = origin.contentLength ?? 0;
    if (this.overQuota(pubkey, sha, hold)) {
      fail(res, 413, QUOTA_REASON);
      return;
    }
    if (!this.hasRoom(hold)) {
      fail(res, 507, 'insufficient storage');
      return;
    }
    const release = this.reserve(pubkey, hold);
    try {
      await this.storeMirror(res, { origin, sha, mime, pubkey, target, release });
    } finally {
      release();
    }
  }

  private async storeMirror(
    res: Res,
    o: {
      readonly origin: NonNullable<Awaited<ReturnType<MirrorFetch>>>;
      readonly sha: Sha256Hex;
      readonly mime: string;
      readonly pubkey: NostrPubkey;
      readonly target: URL;
      readonly release: () => void;
    },
  ): Promise<void> {
    const { origin, sha, mime, pubkey, target } = o;
    let { release } = o;
    const tmp = this.spoolPath();
    const spooled = await spoolIterableToFile(origin.body, tmp, this.limits.maxUploadBytes);
    if (!spooled.ok) {
      const { status, reason } = bodyFailureStatus(spooled.reason);
      fail(res, spooled.reason === 'too-large' ? 413 : status === 500 ? 502 : status, reason);
      return;
    }
    try {
      if (spooled.sha256 !== sha) {
        fail(res, 409, 'mirrored blob hash does not match url');
        return;
      }
      const undeclared = origin.contentLength === null;
      if (undeclared && this.overQuota(pubkey, sha, spooled.size)) {
        fail(res, 413, QUOTA_REASON);
        return;
      }
      // A declared length has been held from the start: that must not count against itself.
      const room = undeclared
        ? this.hasRoom(spooled.size)
        : this.seeder.diskCap.freeBytes >= spooled.size;
      if (!room) {
        fail(res, 507, 'insufficient storage');
        return;
      }
      if (undeclared) release = this.reserve(pubkey, spooled.size);
      const r = await this.seeder.putFile(tmp, { mime });
      if (!r.ok) {
        fail(res, r.error.code === 'disk-cap' ? 507 : 500, 'storage error');
        return;
      }
      this.owners.add(pubkey, sha);
      release();
      this.log.info('blob mirrored', {
        sha256: sha,
        size: r.entry.size,
        pubkey,
        host: target.host,
      });
      json(res, r.deduplicated ? 200 : 201, this.descriptor(r.entry));
    } finally {
      release();
      await unlink(tmp).catch(() => undefined);
    }
  }

  // ------------------------------------------------------------------ BUD-09

  private async putReport(req: IncomingMessage, res: Res): Promise<void> {
    if (!this.cfg.allowReport) {
      fail(res, 403, 'reports disabled');
      return;
    }
    const body = await readTextBody(req, {
      maxBytes: this.limits.maxJsonBodyBytes,
      idleMs: this.limits.bodyIdleTimeoutMs,
    });
    if (!body.ok) {
      const { status, reason } = bodyFailureStatus(body.reason);
      fail(res, status, reason);
      return;
    }
    let event: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(body.text);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error();
      event = parsed as Record<string, unknown>;
    } catch {
      fail(res, 400, 'body must be a kind 1984 event');
      return;
    }
    const tags = event['tags'];
    const hashes: Sha256Hex[] = [];
    if (Array.isArray(tags))
      for (const t of tags as unknown[])
        if (Array.isArray(t) && t[0] === 'x' && typeof t[1] === 'string' && HEX64.test(t[1]))
          hashes.push(t[1] as Sha256Hex);
    if (
      event['kind'] !== 1984 ||
      typeof event['pubkey'] !== 'string' ||
      !HEX64.test(event['pubkey']) ||
      typeof event['sig'] !== 'string' ||
      typeof event['id'] !== 'string' ||
      typeof event['content'] !== 'string' ||
      hashes.length === 0
    ) {
      fail(res, 400, 'body must be a signed kind 1984 event with at least one x tag');
      return;
    }
    // The signed report IS the credential: hand it to the auth boundary as a `report`
    // verb (`Nostr <base64 event>` is the only header shape the interface takes).
    const synthetic = `Nostr ${Buffer.from(body.text, 'utf8').toString('base64')}`;
    const reporter = await this.authorize(req, res, 'report', hashes[0] ?? null, synthetic);
    if (reporter === null) return;

    const stored: StoredReport = {
      at: Math.floor(this.now() / 1000) as StoredReport['at'],
      reporter,
      hashes,
      event,
      // `authorize(…, 'report', …)` verified the report's signature (ADR 0010 §8) — F20.
      signatureVerified: true,
    };
    if (!this.reports.append(stored)) {
      fail(res, 429, 'report store full');
      return;
    }
    this.log.info('blob reported', { reporter, hashes: hashes.length });
    cors(res);
    res.statusCode = 200;
    res.end();
  }
}
