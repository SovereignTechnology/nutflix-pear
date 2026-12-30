/**
 * Blossom HTTP against a real listener with `node:http` clients: BUD-01 GET/HEAD + ranges,
 * BUD-02 PUT /upload + /list, BUD-06 HEAD /upload, BUD-04 PUT /mirror (injected fetch),
 * BUD-09 PUT /report, CORS, and the auth boundary via the scripted `FakeBlossomAuth`.
 */
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readdirSync, statSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, rmdir } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import type { Readable } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Sha256Hex } from '@sovit/core';
import { CAS_INDEX_FILE, nodeAdapters } from '@sovit/seeder';

import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';

import { BlossomAuthImpl } from '../auth/blossom-auth.js';
import {
  MAX_UNHASHED_UPLOAD_BYTES,
  QUOTA_REASON,
  UPLOAD_SPOOL_DIR,
  servedAs,
  sha256FromUrlPath,
} from '../blossom/handler.js';
import { OWNERS_FILE, REPORTS_FILE } from '../blossom/store.js';
import { FakeBlossomAuth } from './fake-blossom-auth.js';
import {
  BLOCK,
  cleanupRigs,
  fixtureBytes,
  pubkey,
  request,
  rig,
  settle,
  until,
} from './helpers.js';
import type { HttpResult, Rig } from './helpers.js';

afterEach(cleanupRigs);

const sha = (b: Uint8Array): Sha256Hex => createHash('sha256').update(b).digest('hex') as Sha256Hex;
const UPLOADER = pubkey('uploader');
async function* iter(...chunks: Uint8Array[]): AsyncIterable<Uint8Array> {
  for (const c of chunks) yield await Promise.resolve(c);
}

async function putFixture(r: Rig, blocks: number, mime = 'video/mp4') {
  const data = fixtureBytes(blocks);
  const res = await r.gateway.seeder.putBytes(data, { mime });
  if (!res.ok) throw new Error(res.error.code);
  return { data, entry: res.entry, sha: res.entry.sha256 };
}

/**
 * Adds `/stall`, which answers with more than a connection holds: a client that does not read keeps
 * it going. Returns those answers.
 */
function withStall(r: Rig): readonly http.ServerResponse[] {
  const { blossom } = r.gateway;
  const handle = blossom.handle.bind(blossom);
  const stalled: http.ServerResponse[] = [];
  vi.spyOn(blossom, 'handle').mockImplementation((req, res) => {
    if (req.url !== '/stall') return handle(req, res);
    stalled.push(res);
    res.write(Buffer.alloc(64 * 1024 * 1024));
    return Promise.resolve();
  });
  return stalled;
}

/**
 * One connection of its own; `get` and `put` send requests without waiting for their answers, and
 * `statuses` lists the answers so far. `put` sends its headers in one piece with the body, of which
 * it may send only the beginning, and `options` declares a body of which nothing is sent.
 */
function connection(r: Rig): {
  readonly socket: net.Socket;
  readonly get: (...paths: string[]) => void;
  readonly put: (body: Uint8Array, send?: number) => void;
  readonly options: (contentLength: number) => void;
  readonly statuses: () => readonly number[];
} {
  const socket = net.connect(r.port, '127.0.0.1');
  socket.on('error', () => undefined);
  let received = '';
  socket.on('data', (chunk: Buffer) => {
    received += chunk.toString('latin1');
  });
  const line = (p: string): string => `GET ${p} HTTP/1.1\r\nHost: gw.test\r\n\r\n`;
  return {
    socket,
    get: (...paths) => socket.write(paths.map(line).join('')),
    put: (body, send = body.byteLength) => {
      const headers = Object.entries(uploadHeaders(body, { 'X-SHA-256': sha(body) }));
      const lines = ['PUT /upload HTTP/1.1', 'Host: gw.test', ...headers.map((h) => h.join(': '))];
      const head = Buffer.from(`${lines.join('\r\n')}\r\n\r\n`);
      socket.write(Buffer.concat([head, body.subarray(0, send)]));
    },
    options: (length) =>
      socket.write(`OPTIONS / HTTP/1.1\r\nHost: gw.test\r\nContent-Length: ${length}\r\n\r\n`),
    statuses: () => [...received.matchAll(/HTTP\/1\.1 (\d{3}) /g)].map((m) => Number(m[1])),
  };
}

describe('BUD-01 GET/HEAD /<sha256>', () => {
  it('200 full blob with Content-Type from the CAS entry, Accept-Ranges, Content-Length; optional extension', async () => {
    const r = await rig();
    const { data, sha: s } = await putFixture(r, 3, 'video/webm');
    const res = await request(`${r.url}/${s}`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('video/webm');
    expect(res.headers['accept-ranges']).toBe('bytes');
    expect(res.headers['content-length']).toBe(String(3 * BLOCK));
    expect(res.headers['access-control-allow-origin']).toBe('*');
    expect(res.headers.etag).toBe(`"${s}"`);
    expect(Buffer.from(data).equals(res.body)).toBe(true);
    const ext = await request(`${r.url}/${s}.webm`);
    expect(ext.status).toBe(200);
    expect(ext.body.byteLength).toBe(3 * BLOCK);
    const upper = await request(`${r.url}/${s.toUpperCase()}.MP4`);
    expect(upper.status).toBe(200);
  });

  it('HEAD carries the same headers and no body; unknown mime → application/octet-stream', async () => {
    const r = await rig();
    const data = fixtureBytes(2);
    const put = await r.gateway.seeder.putBytes(data);
    if (!put.ok) throw new Error('put');
    const res = await request(`${r.url}/${put.entry.sha256}`, { method: 'HEAD' });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/octet-stream');
    expect(res.headers['content-length']).toBe(String(2 * BLOCK));
    expect(res.headers['accept-ranges']).toBe('bytes');
    expect(res.body.byteLength).toBe(0);
  });

  it('404 on unknown, 404 on non-blob paths, 405 on other methods, OPTIONS preflight', async () => {
    const r = await rig();
    expect((await request(`${r.url}/${'ab'.repeat(32)}`)).status).toBe(404);
    expect((await request(`${r.url}/${'ab'.repeat(32)}`, { method: 'HEAD' })).status).toBe(404);
    expect((await request(`${r.url}/short`)).status).toBe(404);
    expect((await request(`${r.url}/`)).status).toBe(404);
    const { sha: s } = await putFixture(r, 1);
    const del = await request(`${r.url}/${s}`, { method: 'DELETE' });
    expect(del.status).toBe(405);
    expect(del.headers.allow).toBe('GET, HEAD');
    const opt = await request(`${r.url}/${s}`, { method: 'OPTIONS' });
    expect(opt.status).toBe(204);
    expect(opt.headers['access-control-allow-origin']).toBe('*');
    expect(opt.headers['access-control-allow-headers']).toBe('Authorization, *');
    expect(opt.headers['access-control-allow-methods']).toBe('GET, HEAD, PUT, DELETE');
    expect(opt.headers['access-control-max-age']).toBe('86400');
  });

  it('206 partial content across block boundaries with Content-Range; suffix + open-ended ranges', async () => {
    const r = await rig();
    const { data, sha: s } = await putFixture(r, 4);
    const size = 4 * BLOCK;
    const cases: [string, number, number][] = [
      ['bytes=0-99', 0, 99],
      ['bytes=1000-2100', 1000, 2100], // crosses two block boundaries
      ['bytes=4000-', 4000, size - 1],
      ['bytes=-500', size - 500, size - 1],
      [`bytes=${size - 1}-${size - 1}`, size - 1, size - 1],
      ['bytes=0-999999', 0, size - 1], // clamped
    ];
    for (const [hdr, start, end] of cases) {
      const res = await request(`${r.url}/${s}`, { headers: { Range: hdr } });
      expect(res.status, hdr).toBe(206);
      expect(res.headers['content-range'], hdr).toBe(`bytes ${start}-${end}/${size}`);
      expect(res.headers['content-length'], hdr).toBe(String(end - start + 1));
      expect(res.headers['accept-ranges']).toBe('bytes');
      expect(Buffer.from(data.subarray(start, end + 1)).equals(res.body), hdr).toBe(true);
    }
    // HEAD with Range: same status/headers, no body.
    const head = await request(`${r.url}/${s}`, {
      method: 'HEAD',
      headers: { Range: 'bytes=10-19' },
    });
    expect(head.status).toBe(206);
    expect(head.headers['content-range']).toBe(`bytes 10-19/${size}`);
    expect(head.headers['content-length']).toBe('10');
    expect(head.body.byteLength).toBe(0);
  });

  it('416 with Content-Range: bytes */size on unsatisfiable ranges; unsupported Range syntax → 200 full', async () => {
    const r = await rig();
    const { sha: s } = await putFixture(r, 2);
    const size = 2 * BLOCK;
    for (const hdr of [`bytes=${size}-`, 'bytes=999999-9999999', 'bytes=10-5', 'bytes=-0']) {
      const res = await request(`${r.url}/${s}`, { headers: { Range: hdr } });
      expect(res.status, hdr).toBe(416);
      expect(res.headers['content-range'], hdr).toBe(`bytes */${size}`);
      expect(res.body.byteLength).toBe(0);
    }
    for (const hdr of ['bytes=0-1,5-6', 'items=0-1', 'bytes=x-y']) {
      const res = await request(`${r.url}/${s}`, { headers: { Range: hdr } });
      expect(res.status, hdr).toBe(200);
      expect(res.body.byteLength).toBe(size);
    }
  });

  it('a reader that stalls at every block leaves no listeners behind on the response', async () => {
    const r = await rig();
    const { data, sha: s } = await putFixture(r, 20);
    const { blossom } = r.gateway;
    const handle = blossom.handle.bind(blossom);
    const listeners: number[] = [];
    vi.spyOn(blossom, 'handle').mockImplementation((req, res) => {
      const write = res.write.bind(res) as (chunk: Uint8Array) => boolean;
      res.write = (chunk: Uint8Array) => {
        listeners.push(res.listenerCount('close'));
        write(chunk);
        setImmediate(() => res.emit('drain'));
        return false;
      };
      return handle(req, res);
    });
    const res = await request(`${r.url}/${s}`);
    expect(Buffer.from(data).equals(res.body)).toBe(true);
    expect(listeners).toHaveLength(20);
    expect(new Set(listeners).size).toBe(1);
  });
});

function uploadHeaders(
  body: Uint8Array,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    'Content-Length': String(body.byteLength),
    'Content-Type': 'video/mp4',
    Authorization: 'Nostr ZmFrZQ==',
    ...extra,
  };
}

const put = (r: Rig, body: Uint8Array, hashed = true): Promise<HttpResult> =>
  request(`${r.url}/upload`, {
    method: 'PUT',
    headers: uploadHeaders(body, hashed ? { 'X-SHA-256': sha(body) } : {}),
    body: Buffer.from(body),
  });

/** Whether an upload of `bytes` would be taken now: 200, or 507 without room for it. */
const preflight = async (r: Rig, bytes: number): Promise<number> => {
  const headers = { 'X-SHA-256': 'cd'.repeat(32), 'X-Content-Length': String(bytes) };
  return (await request(`${r.url}/upload`, { method: 'HEAD', headers })).status;
};

/** The size of every spool file: what has arrived of the uploads under way. */
const spooled = (r: Rig): number[] => {
  const dir = path.join(r.config.dataDir, UPLOAD_SPOOL_DIR);
  return readdirSync(dir).map(
    (file) => statSync(path.join(dir, file), { throwIfNoEntry: false })?.size ?? 0,
  );
};

/**
 * A `PUT /upload` that has sent only the beginning of its body; `send` sends more of it, `finish`
 * the rest, and `hangUp` ends it.
 */
function startUpload(
  r: Rig,
  begin: Uint8Array,
  headers: Record<string, string>,
): {
  readonly answer: Promise<HttpResult>;
  readonly send: (more: Uint8Array) => void;
  readonly finish: (rest: Uint8Array) => void;
  readonly hangUp: () => void;
} {
  const req = http.request(`${r.url}/upload`, {
    method: 'PUT',
    headers: uploadHeaders(begin, headers),
  });
  const answer = new Promise<HttpResult>((resolve, reject) => {
    req.on('error', reject);
    req.on('response', (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) });
        req.destroy();
      });
    });
  });
  answer.catch(() => undefined); // not every test waits for it
  req.write(Buffer.from(begin));
  return {
    answer,
    send: (more) => req.write(Buffer.from(more)),
    finish: (rest) => req.end(Buffer.from(rest)),
    hangUp: () => req.destroy(),
  };
}

describe('F15: a per-pubkey upload quota', () => {
  const QUOTA = 6 * BLOCK;
  const quotaRig = (auth: FakeBlossomAuth) =>
    rig({
      auth,
      raw: { blossom: { publicUrl: 'http://gw.test', maxBytesPerPubkey: QUOTA } },
    });

  it('refuses the upload that would pass the quota, BEFORE its body is spooled; owned blobs cost nothing again', async () => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
    const r = await quotaRig(auth);
    const a = fixtureBytes(4, 1);
    expect((await put(r, a)).status).toBe(201);
    expect((await put(r, a)).status).toBe(200); // already owned: no charge
    const b = fixtureBytes(3, 2); // 4 + 3 > 6 blocks
    const refused = await put(r, b);
    expect(refused.status).toBe(413);
    expect(refused.headers['x-reason']).toBe(QUOTA_REASON);
    expect(r.gateway.seeder.hasBlob(sha(b))).toBe(false);
    expect(await readdir(path.join(r.config.dataDir, UPLOAD_SPOOL_DIR))).toEqual([]);
    expect((await put(r, fixtureBytes(2, 3))).status).toBe(201); // 4 + 2 = 6: fits
  });

  it('counts per pubkey, and also stops small uploads that skip X-SHA-256', async () => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
    const r = await quotaRig(auth);
    expect((await put(r, fixtureBytes(6, 4))).status).toBe(201);
    expect((await put(r, fixtureBytes(1, 5), false)).status).toBe(413);
    auth.defaultResult = { ok: true, pubkey: pubkey('someone-else') };
    expect((await put(r, fixtureBytes(1, 5), false)).status).toBe(201);
  });

  it('claiming an existing blob by uploading it counts toward the quota', async () => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: pubkey('first') });
    const r = await quotaRig(auth);
    const big = fixtureBytes(5, 6);
    expect((await put(r, big)).status).toBe(201);
    auth.defaultResult = { ok: true, pubkey: UPLOADER };
    expect((await put(r, fixtureBytes(2, 7))).status).toBe(201);
    expect((await put(r, big)).status).toBe(413); // 2 + 5 > 6 for UPLOADER
  });

  it('an existing blob does not become that of a sender who is gone before it is looked up', async () => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: pubkey('first') });
    const r = await quotaRig(auth);
    const big = fixtureBytes(5, 14);
    expect((await put(r, big)).status).toBe(201);
    auth.defaultResult = { ok: true, pubkey: UPLOADER };
    const { blossom, seeder } = r.gateway;
    const handle = blossom.handle.bind(blossom);
    const storedBlob = seeder.storedBlob.bind(seeder);
    const { socket, put: upload } = connection(r);
    const handled = new Promise<void>((resolve) => {
      vi.spyOn(blossom, 'handle').mockImplementationOnce(async (req, res) => {
        vi.spyOn(seeder, 'storedBlob').mockImplementationOnce(async (hash) => {
          socket.destroy();
          await until(() => req.destroyed);
          return storedBlob(hash);
        });
        await handle(req, res);
        resolve();
      });
    });
    upload(big, BLOCK);
    await handled;
    expect((await put(r, fixtureBytes(2, 15))).status).toBe(201); // with the 5 blocks it would not fit
  });

  it('two uploads at once cannot both slip under the quota (in-flight bytes are held)', async () => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
    const r = await quotaRig(auth);
    const [a, b] = await Promise.all([put(r, fixtureBytes(4, 8)), put(r, fixtureBytes(4, 9))]);
    expect([a.status, b.status].sort()).toEqual([201, 413]);
  });

  it.each([false, true])(
    'two uploads of stored blobs that are authorised at once cannot both slip under the quota (X-SHA-256 sent: %s)',
    async (hashed) => {
      const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
      const r = await quotaRig(auth);
      const bodies = [fixtureBytes(4, 12), fixtureBytes(4, 13)];
      for (const body of bodies) expect((await r.gateway.seeder.putBytes(body)).ok).toBe(true);
      const verify = auth.verify.bind(auth);
      let goOn: () => void = () => undefined;
      const both = new Promise<void>((resolve) => {
        goOn = resolve;
      });
      auth.verify = async (req) => {
        const result = await verify(req);
        if (auth.calls.length === 2) goOn();
        await both;
        return result;
      };
      const answers = await Promise.all(bodies.map((body) => put(r, body, hashed)));
      expect(answers.map((a) => a.status).sort()).toEqual([200, 413]);
    },
  );

  it.each([false, true])(
    'a blob that its owner uploads again holds no quota while that runs (X-SHA-256 sent: %s)',
    async (hashed) => {
      const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
      const r = await quotaRig(auth);
      const { seeder } = r.gateway;
      const a = fixtureBytes(4, 16);
      expect((await put(r, a)).status).toBe(201);
      // The second upload waits at its first look for the stored blob. With its hash sent it is answered
      // from there; without, its quota is decided by then.
      const stored = seeder.storedBlob.bind(seeder);
      let looks = 0;
      let waiting = false;
      let goOn: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        goOn = resolve;
      });
      seeder.storedBlob = async (hash) => {
        if (hash === sha(a) && ++looks === 1) {
          waiting = true;
          await held;
        }
        return stored(hash);
      };
      const again = put(r, a, hashed);
      await vi.waitFor(() => {
        expect(waiting).toBe(true);
      });
      expect((await put(r, fixtureBytes(2, 17))).status).toBe(201); // 4 + 2 = 6: fits
      goOn();
      expect((await again).status).toBe(200);
    },
  );

  // With X-SHA-256 sent it is answered from the stored blob, before its body.
  it('a blob that is removed while its owner uploads it again takes the quota of that upload', async () => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
    const r = await quotaRig(auth);
    const { seeder } = r.gateway;
    const a = fixtureBytes(4, 20);
    expect((await put(r, a)).status).toBe(201);
    const stored = seeder.storedBlob.bind(seeder);
    let looks = 0;
    let waiting = false;
    let goOn: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      goOn = resolve;
    });
    // The last look for the stored blob, right before the bytes would be written.
    seeder.storedBlob = async (hash) => {
      if (hash === sha(a) && ++looks === 1) {
        waiting = true;
        await held;
      }
      return stored(hash);
    };
    const again = put(r, a, false);
    await vi.waitFor(() => {
      expect(waiting).toBe(true);
    });
    expect(await seeder.removeBlob(sha(a))).toBe(true);
    expect((await put(r, fixtureBytes(6, 21))).status).toBe(413); // 4 on their way, 6 more
    expect((await put(r, fixtureBytes(2, 22))).status).toBe(201); // 4 + 2 = 6: fits
    goOn();
    expect((await again).status).toBe(201);
  });

  it('a blob whose failed removal could not be written down is charged once', async () => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
    const r = await rig({
      auth,
      raw: {
        blossom: { publicUrl: 'http://gw.test', maxBytesPerPubkey: QUOTA, authHeadUpload: true },
      },
    });
    const { seeder } = r.gateway;
    const a = fixtureBytes(4, 23);
    expect((await put(r, a)).status).toBe(201);
    const { blobs } = await seeder.openCore();
    const clear = blobs.clear.bind(blobs);
    const index = path.join(r.config.dataDir, CAS_INDEX_FILE);
    // The file without the blob is written; then neither its blocks go, nor can it be named again.
    blobs.clear = async () => {
      await rename(index, `${index}.old`);
      await mkdir(index);
      throw new Error('no space');
    };
    await expect(seeder.removeBlob(sha(a))).rejects.toThrow('no space');
    expect(await seeder.storedBlob(sha(a))).toBeUndefined();
    await rmdir(index);
    blobs.clear = clear;
    const preflight = await request(`${r.url}/upload`, {
      method: 'HEAD',
      headers: {
        Authorization: 'Nostr x',
        'X-SHA-256': sha(a),
        'X-Content-Length': String(a.byteLength),
        'X-Content-Type': 'video/mp4',
      },
    });
    expect(preflight.status).toBe(200);
    expect((await put(r, a, false)).status).toBe(200);
    expect(seeder.hasBlob(sha(a))).toBe(true);
    expect((await put(r, fixtureBytes(3, 24))).status).toBe(413); // 4 + 3 > 6
  });

  it('a blob that is gone costs its former owner the quota again', async () => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
    const r = await quotaRig(auth);
    const gone = fixtureBytes(4, 18);
    // As after a stop before the gateway heard of a removal: the owner index still names the blob.
    r.gateway.owners.add(UPLOADER, sha(gone));
    expect((await put(r, fixtureBytes(3, 19))).status).toBe(201);
    expect((await put(r, gone)).status).toBe(413); // 3 + 4 > 6
    expect((await put(r, gone, false)).status).toBe(413);
    expect(r.gateway.seeder.hasBlob(sha(gone))).toBe(false);
  });

  it('a blob counts toward the quota until its removal is done', async () => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
    const r = await quotaRig(auth);
    const { seeder } = r.gateway;
    const a = fixtureBytes(4, 14);
    expect((await put(r, a)).status).toBe(201);
    const { blobs } = await seeder.openCore();
    const clear = blobs.clear.bind(blobs);
    let clearing = false;
    let fail: () => void = () => undefined;
    blobs.clear = () =>
      new Promise((_, reject) => {
        clearing = true;
        fail = () => {
          reject(new Error('no space'));
        };
      });
    const removal = seeder.removeBlob(sha(a));
    await vi.waitFor(() => {
      expect(clearing).toBe(true);
    });
    expect((await put(r, fixtureBytes(4, 15))).status).toBe(413); // 4 + 4 > 6
    fail();
    await expect(removal).rejects.toThrow('no space');
    blobs.clear = clear;
    expect(await seeder.removeBlob(sha(a))).toBe(true);
    expect((await put(r, fixtureBytes(4, 15))).status).toBe(201);
  });

  it('`null` lifts the quota; the default is 2 GiB', async () => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
    const off = await rig({
      auth,
      raw: { blossom: { publicUrl: 'http://gw.test', maxBytesPerPubkey: null } },
    });
    expect(off.config.blossom.maxBytesPerPubkey).toBeNull();
    const dflt = await rig({ auth });
    expect(dflt.config.blossom.maxBytesPerPubkey).toBe(2 * 1024 ** 3);
  });
});

describe('F15: a body whose size is known only at its end', () => {
  const late = fixtureBytes(3, 12);
  const blossom = {
    publicUrl: 'http://gw.test',
    allowMirror: true,
    mirrorAllowedHosts: ['cdn.example'],
  };
  const mirrorFetch = () =>
    Promise.resolve({
      status: 200,
      contentType: 'video/mp4',
      contentLength: null,
      body: iter(late),
    });
  const ways: [string, (r: Rig) => Promise<HttpResult>][] = [
    [
      'an upload without X-SHA-256',
      (r) =>
        request(`${r.url}/upload`, {
          method: 'PUT',
          headers: uploadHeaders(late),
          body: Buffer.from(late),
        }),
    ],
    [
      'a mirror of undeclared length',
      (r) =>
        request(`${r.url}/mirror`, {
          method: 'PUT',
          headers: { Authorization: 'Nostr x' },
          body: JSON.stringify({ url: `https://cdn.example/${sha(late)}.mp4` }),
        }),
    ],
  ];

  it.each(ways)('%s counts toward the quota while it is being stored', async (_what, send) => {
    let letGo: () => void = () => undefined;
    const mayRead = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    let reads = 0;
    const r = await rig({
      auth: new FakeBlossomAuth({ ok: true, pubkey: UPLOADER }),
      deps: {
        mirrorFetch,
        fs: {
          ...nodeAdapters.fs,
          // The first body is here, but is not stored before `letGo`.
          async *readStream(file) {
            if (++reads === 1) await mayRead;
            yield* nodeAdapters.fs.readStream(file);
          },
        },
      },
      raw: { blossom: { ...blossom, maxBytesPerPubkey: 5 * BLOCK } },
    });
    const first = send(r);
    await until(() => reads === 1);
    const other = fixtureBytes(3, 13); // 3 + 3 > 5 blocks
    const second = await request(`${r.url}/upload`, {
      method: 'PUT',
      headers: uploadHeaders(other, { 'X-SHA-256': sha(other) }),
      body: Buffer.from(other),
    });
    letGo();
    expect([(await first).status, second.status]).toEqual([201, 413]);
  });

  it.each(ways)('%s takes room that another upload has only declared', async (_what, send) => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
    const r = await rig({ auth, deps: { mirrorFetch }, raw: { diskCapBytes: 4 * BLOCK, blossom } });
    const first = fixtureBytes(3, 14);
    const underWay = startUpload(r, first.subarray(0, BLOCK), {
      'Content-Length': String(first.byteLength),
      'X-SHA-256': sha(first),
    });
    await until(() => spooled(r).includes(BLOCK));
    const second = await send(r);
    // The two do not fit together, and the rest of the first comes last.
    underWay.finish(first.subarray(BLOCK));
    expect([(await underWay.answer).status, second.status]).toEqual([507, 201]);
    await until(() => spooled(r).length === 0);
    expect([await preflight(r, BLOCK), await preflight(r, BLOCK + 1)]).toEqual([200, 507]);
  });
});

describe('BUD-02 PUT /upload through the BlossomAuth boundary', () => {
  it('201 + descriptor when the injected auth accepts; the gateway becomes the first seeder; /list sees it', async () => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
    const r = await rig({ auth });
    const body = fixtureBytes(5, 3);
    const s = sha(body);
    const res = await request(`${r.url}/upload`, {
      method: 'PUT',
      headers: uploadHeaders(body, { 'X-SHA-256': s }),
      body: Buffer.from(body),
    });
    expect(res.status).toBe(201);
    const desc = JSON.parse(res.body.toString()) as Record<string, unknown>;
    expect(desc).toMatchObject({
      url: `http://gw.test/${s}.mp4`,
      sha256: s,
      size: 5 * BLOCK,
      type: 'video/mp4',
    });
    expect(typeof desc['uploaded']).toBe('number');
    // Auth was consulted with the claimed hash BEFORE the body landed, verb `upload`.
    expect(auth.calls).toHaveLength(1);
    expect(auth.calls[0]).toMatchObject({ verb: 'upload', sha256: s, header: 'Nostr ZmFrZQ==' });
    // Seeded now: readable back with ranges, present in the CAS index, blocks in the core.
    expect(r.gateway.seeder.hasBlob(s)).toBe(true);
    const back = await request(`${r.url}/${s}`, { headers: { Range: 'bytes=1024-2047' } });
    expect(back.status).toBe(206);
    expect(Buffer.from(body.subarray(1024, 2048)).equals(back.body)).toBe(true);
    const core = r.gateway.seeder.blobs.coreByKey(r.gateway.seeder.blob(s)!.coreKey)!.core;
    expect(core.length).toBe(5);
    // Owner index (BUD-02 list), persisted.
    const list = await request(`${r.url}/list/${UPLOADER}`);
    expect(list.status).toBe(200);
    expect(JSON.parse(list.body.toString())).toEqual([expect.objectContaining({ sha256: s })]);
    await r.gateway.owners.flushed();
    expect(await readFile(path.join(r.config.dataDir, OWNERS_FILE), 'utf8')).toContain(s);
    expect(JSON.parse((await request(`${r.url}/list/${'11'.repeat(32)}`)).body.toString())).toEqual(
      [],
    );
    // Spool file cleaned up.
    expect(await readdir(path.join(r.config.dataDir, UPLOAD_SPOOL_DIR))).toEqual([]);
  });

  it('200 (not 201) when the blob already exists; without X-SHA-256 the auth is asked before the body, and again with its hash', async () => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
    const r = await rig({ auth });
    const body = fixtureBytes(2, 9);
    const s = sha(body);
    const first = await request(`${r.url}/upload`, {
      method: 'PUT',
      headers: uploadHeaders(body),
      body: Buffer.from(body),
    });
    expect(first.status).toBe(201);
    expect(auth.calls).toMatchObject([
      { verb: 'upload', hashPending: true },
      { verb: 'upload', sha256: s },
    ]);
    const again = await request(`${r.url}/upload`, {
      method: 'PUT',
      headers: uploadHeaders(body),
      body: Buffer.from(body),
    });
    expect(again.status).toBe(200);
    expect((JSON.parse(again.body.toString()) as { sha256: string }).sha256).toBe(s);
  });

  it('a blob it already holds is answered without its body: nothing is spooled, also on a full disk', async () => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
    const r = await rig({ auth, raw: { diskCapBytes: 4 * BLOCK } });
    const held = fixtureBytes(4, 1);
    expect((await r.gateway.seeder.putBytes(held, { mime: 'video/mp4' })).ok).toBe(true);
    expect(r.gateway.seeder.diskCap.freeBytes).toBe(0);
    // Everything but the last block of the body: the answer does not wait for it.
    const claim = (length: number): Promise<HttpResult> =>
      startUpload(r, held.subarray(0, 3 * BLOCK), {
        'Content-Length': String(length),
        'X-SHA-256': sha(held),
      }).answer;
    const ok = await claim(held.byteLength);
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body.toString())).toMatchObject({ sha256: sha(held), size: 4 * BLOCK });
    expect(r.gateway.owners.owns(UPLOADER, sha(held))).toBe(true);
    // A body of another length cannot have that hash.
    expect((await claim(100 * BLOCK)).status).toBe(409);
    expect(await readdir(path.join(r.config.dataDir, UPLOAD_SPOOL_DIR))).toEqual([]);
  });

  it('the body of a blob it already holds has the limits of an upload, and its request a slot until then', async () => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
    const http = { maxConcurrentPerClient: 1, bodyIdleTimeoutMs: 1000 };
    const r = await rig({ auth, raw: { http } });
    const { data } = await putFixture(r, 4);
    const { socket, put: upload, statuses } = connection(r);
    upload(data, 3 * BLOCK);
    await until(() => statuses().length === 1);
    expect(statuses()).toEqual([200]);
    const other = async (): Promise<number> =>
      (await request(`${r.url}/nothing`, { headers: { Connection: 'close' } })).status;
    expect(await other()).toBe(429);
    // The rest never comes.
    await until(() => socket.closed);
    expect(await other()).toBe(404);
  });

  it('a request that comes right behind the body of an answered one finds its slot free', async () => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
    const r = await rig({ auth, raw: { http: { maxConcurrentPerClient: 1 } } });
    const { data } = await putFixture(r, 4);
    const { socket, put: upload, statuses } = connection(r);
    upload(data, 3 * BLOCK);
    await until(() => statuses().length === 1);
    const next = Buffer.from('GET /nothing HTTP/1.1\r\nHost: gw.test\r\n\r\n');
    socket.write(Buffer.concat([data.subarray(3 * BLOCK), next]));
    await until(() => statuses().length === 2);
    expect(statuses()).toEqual([200, 404]);
    socket.destroy();
  });

  it('the body of a blob it already holds may take its time, also when much of it came before the answer', async () => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
    const r = await rig({ auth, raw: { http: { bodyIdleTimeoutMs: 1000 } } });
    const { data } = await putFixture(r, 256);
    const { seeder } = r.gateway;
    const storedBlob = seeder.storedBlob.bind(seeder);
    // Its first put is not quite done.
    vi.spyOn(seeder, 'storedBlob').mockImplementationOnce(async (...args) => {
      await settle(100);
      return storedBlob(...args);
    });
    const { socket, put: upload, get, statuses } = connection(r);
    upload(data, 200 * BLOCK);
    await until(() => statuses().length === 1);
    for (let sent = 200; sent < 256; sent += 3) {
      await settle(100);
      socket.write(data.subarray(sent * BLOCK, (sent + 3) * BLOCK));
    }
    get('/nothing');
    await until(() => statuses().length === 2 || socket.closed);
    expect(statuses()).toEqual([200, 404]);
    socket.destroy();
  });

  it('a client that reads its answer only after the whole body gets it, and keeps its connection', async () => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
    // 3 MiB: more than Linux takes from a sender whose peer does not read (about 2.5 MiB here).
    const r = await rig({ auth, raw: { http: {} } });
    const { data } = await putFixture(r, 3072);
    const { socket, put: upload, get, statuses } = connection(r);
    socket.pause();
    upload(data);
    await until(() => auth.calls.length === 1);
    await settle();
    get('/nothing');
    socket.resume();
    await until(() => statuses().length === 2 || socket.closed);
    expect(statuses()).toEqual([200, 404]);
    socket.destroy();
  });

  it('a blob is not answered as stored while its first upload can still fail', async () => {
    let fail: () => void = () => undefined;
    const diskFull = new Promise<never>((_resolve, reject) => {
      fail = () => {
        reject(new Error('disk full'));
      };
    });
    let saves = 0;
    const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
    const r = await rig({
      auth,
      deps: {
        fs: {
          ...nodeAdapters.fs,
          // The first save of the index waits for `fail`; the later ones work.
          writeFile: (file, data) =>
            file.includes(CAS_INDEX_FILE) && ++saves === 1
              ? diskFull
              : nodeAdapters.fs.writeFile(file, data),
        },
      },
    });
    const body = fixtureBytes(2, 15);
    const upload = (): Promise<HttpResult> =>
      request(`${r.url}/upload`, {
        method: 'PUT',
        headers: uploadHeaders(body, { 'X-SHA-256': sha(body) }),
        body: Buffer.from(body),
      });
    const first = upload();
    await until(() => saves === 1);
    const second = upload();
    await until(() => auth.calls.length === 2);
    fail();
    expect((await first).status).toBe(500);
    // Not 200, for a blob that is gone: the second upload has stored it.
    expect((await second).status).toBe(201);
    expect(r.gateway.seeder.hasBlob(sha(body))).toBe(true);
  });

  it('507 when the uploads under way have taken what is left of the disk', async () => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
    const r = await rig({ auth, raw: { diskCapBytes: 4 * BLOCK } });
    const first = fixtureBytes(3, 1);
    const sent = first.byteLength - 1;
    const underWay = startUpload(r, first.subarray(0, sent), {
      'Content-Length': String(first.byteLength),
      'X-SHA-256': sha(first),
    });
    await until(() => spooled(r).includes(sent));
    auth.defaultResult = { ok: true, pubkey: pubkey('someone-else') };
    const second = fixtureBytes(2, 2);
    expect((await put(r, second)).status).toBe(507);
    expect(await preflight(r, second.byteLength)).toBe(507);

    underWay.finish(first.subarray(sent));
    expect((await underWay.answer).status).toBe(201);
    // One block is left, and nothing is held any more.
    expect((await put(r, fixtureBytes(1, 3))).status).toBe(201);
  });

  it('bytes that were only declared do not hold the disk: there is room for everybody else', async () => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
    const r = await rig({ auth, raw: { diskCapBytes: 6 * BLOCK } });
    // Between them they have declared the whole disk, and sent a byte each.
    for (let i = 0; i < 3; i++)
      startUpload(r, new Uint8Array(1), {
        'Content-Length': String(2 * BLOCK),
        'X-SHA-256': 'ab'.repeat(32),
      });
    await until(() => spooled(r).filter((size) => size === 1).length === 3);
    auth.defaultResult = { ok: true, pubkey: pubkey('someone-else') };
    const asked = await preflight(r, BLOCK);
    expect([asked, (await put(r, fixtureBytes(1, 16))).status]).toEqual([200, 201]);
  });

  it('507 at once for a body that does not fit, also without X-SHA-256', async () => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
    const r = await rig({ auth, raw: { diskCapBytes: 4 * BLOCK } });
    const { answer } = startUpload(r, new Uint8Array(1), { 'Content-Length': String(5 * BLOCK) });
    expect((await answer).status).toBe(507);
  });

  it('an upload under way goes on while another one is being stored; a new one has to wait', async () => {
    let letGo: () => void = () => undefined;
    const mayStore = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    let reads = 0;
    const r = await rig({
      auth: new FakeBlossomAuth({ ok: true, pubkey: UPLOADER }),
      deps: {
        fs: {
          ...nodeAdapters.fs,
          // A body is read twice: to hash it, and to store it, which waits for `letGo`.
          async *readStream(file) {
            if (++reads === 2) await mayStore;
            yield* nodeAdapters.fs.readStream(file);
          },
        },
      },
      raw: { diskCapBytes: 5 * BLOCK },
    });
    const small = fixtureBytes(1, 17);
    const underWay = startUpload(r, small.subarray(0, 1), {
      'Content-Length': String(small.byteLength),
      'X-SHA-256': sha(small),
    });
    await until(() => spooled(r).includes(1));
    const large = put(r, fixtureBytes(3, 18));
    await until(() => reads === 2);
    // Now the large one is there twice, and that is more than the disk has. The two fit all the same.
    underWay.send(small.subarray(1, BLOCK - 1));
    await until(() => spooled(r).includes(BLOCK - 1));
    const asked = await preflight(r, BLOCK);
    letGo();
    underWay.finish(small.subarray(BLOCK - 1));
    expect([(await large).status, (await underWay.answer).status, asked]).toEqual([201, 201, 507]);
    expect([await preflight(r, BLOCK), await preflight(r, BLOCK + 1)]).toEqual([200, 507]);
  });

  it('of two uploads that do not fit together one is stored, also when both find the disk full at once', async () => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
    const r = await rig({ auth, raw: { diskCapBytes: 4 * BLOCK } });
    const uploads = [fixtureBytes(3, 21), fixtureBytes(3, 22)].map((body) => ({
      body,
      ...startUpload(r, body.subarray(0, 1), {
        'Content-Length': String(body.byteLength),
        'X-SHA-256': sha(body),
      }),
    }));
    const bothHaveSent = (bytes: number): Promise<void> =>
      until(() => spooled(r).filter((size) => size === bytes).length === 2);
    await bothHaveSent(1);
    for (const u of uploads) u.send(u.body.subarray(1, 2 * BLOCK));
    await bothHaveSent(2 * BLOCK);
    for (const u of uploads) u.finish(u.body.subarray(2 * BLOCK));
    const answers = await Promise.all(uploads.map((u) => u.answer));
    expect(answers.map((a) => a.status).sort()).toEqual([201, 507]);
  });

  it('an upload that fails gives back what it held of the disk, once, and its spool file goes', async () => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
    const r = await rig({ auth, raw: { diskCapBytes: 4 * BLOCK } });
    const body = fixtureBytes(3, 19);
    const allFree = async (after: string): Promise<void> => {
      await until(() => spooled(r).length === 0);
      const asked = [await preflight(r, 4 * BLOCK), await preflight(r, 4 * BLOCK + 1)];
      expect(asked, after).toEqual([200, 507]);
    };
    const claim = { 'Content-Length': String(body.byteLength), 'X-SHA-256': 'ab'.repeat(32) };
    const other = startUpload(r, body, claim);
    expect((await other.answer).status).toBe(409);
    await allFree('another hash');
    auth.queue.push(auth.defaultResult, { ok: false, status: 401, reason: 'wrong-hash' });
    expect((await put(r, body, false)).status).toBe(401);
    await allFree('a token for another blob');
    const gone = startUpload(r, body.subarray(0, BLOCK), claim);
    await until(() => spooled(r).includes(BLOCK));
    gone.hangUp();
    await allFree('a client that hung up');
  });

  it('an upload that falls far behind what it declared is ended, and its quota is free again', async () => {
    const size = 2 * 1024 ** 3; // the whole quota
    const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
    const r = await rig({ auth, raw: { diskCapBytes: size, http: { bodyIdleTimeoutMs: 500 } } });
    const byte = new Uint8Array(1);
    const { answer, send } = startUpload(r, byte, {
      'Content-Length': String(size),
      'X-SHA-256': 'ab'.repeat(32),
    });
    await until(() => auth.calls.length === 1);
    expect((await put(r, fixtureBytes(1))).status).toBe(413);
    // Never idle, but this body would take years.
    const drip = setInterval(() => {
      send(byte);
    }, 50);
    const ended = await Promise.race([
      answer.then((a) => a.status),
      settle(5000).then(() => 'still under way'),
    ]);
    clearInterval(drip);
    expect(ended).toBe(408);
    expect((await put(r, fixtureBytes(1))).status).toBe(201);
  });

  it('401 and 403 from the test double are passed through with the reason only — never the token', async () => {
    const auth = new FakeBlossomAuth();
    const r = await rig({ auth });
    const body = fixtureBytes(1);
    const token = 'Nostr c2VjcmV0LXRva2VuLWJ5dGVz';
    auth.queue.push({ ok: false, status: 401, reason: 'expired' });
    const unauthorized = await request(`${r.url}/upload`, {
      method: 'PUT',
      headers: uploadHeaders(body, { Authorization: token, 'X-SHA-256': sha(body) }),
      body: Buffer.from(body),
    });
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers['x-reason']).toBe('unauthorized: expired');
    expect(unauthorized.body.toString()).not.toContain('c2VjcmV0');
    auth.queue.push({ ok: false, status: 403, reason: 'denied' });
    const forbidden = await request(`${r.url}/upload`, {
      method: 'PUT',
      headers: uploadHeaders(body, { Authorization: token }),
      body: Buffer.from(body),
    });
    expect(forbidden.status).toBe(403);
    expect(forbidden.headers['x-reason']).toBe('unauthorized: denied');
    // Missing header: 401 before any auth call.
    const calls = auth.calls.length;
    const { Authorization: _a, ...noAuth } = uploadHeaders(body);
    const missing = await request(`${r.url}/upload`, {
      method: 'PUT',
      headers: noAuth,
      body: Buffer.from(body),
    });
    expect(missing.status).toBe(401);
    expect(auth.calls.length).toBe(calls);
    // Nothing stored, nothing leaked into the logs.
    expect(r.gateway.seeder.listBlobs()).toHaveLength(0);
    expect(r.log.lines.join('\n')).not.toContain('c2VjcmV0');
  });

  it('409 on X-SHA-256 mismatch, 413 over the cap (header and body), 411 without Content-Length, 415 on disallowed type, 400 on bad hash', async () => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
    const r = await rig({
      auth,
      raw: { blossom: { publicUrl: 'http://gw.test', allowedMimeTypes: ['video/mp4'] } },
    });
    const body = fixtureBytes(2, 5);
    const wrong = sha(fixtureBytes(2, 6));
    const mismatch = await request(`${r.url}/upload`, {
      method: 'PUT',
      headers: uploadHeaders(body, { 'X-SHA-256': wrong }),
      body: Buffer.from(body),
    });
    expect(mismatch.status).toBe(409);
    expect(r.gateway.seeder.hasBlob(sha(body))).toBe(false);

    const big = new Uint8Array(r.config.http.maxUploadBytes + 1);
    const tooBig = await request(`${r.url}/upload`, {
      method: 'PUT',
      headers: uploadHeaders(big),
      body: Buffer.from(big),
    });
    expect(tooBig.status).toBe(413);
    // Lying Content-Length: the body cap still fires while streaming.
    const lying = await request(`${r.url}/upload`, {
      method: 'PUT',
      headers: { ...uploadHeaders(big), 'Content-Length': '10' },
      body: Buffer.from(big.subarray(0, 10)),
    });
    expect([201, 200]).toContain(lying.status); // 10 honest bytes is a fine upload

    const bad = await request(`${r.url}/upload`, {
      method: 'PUT',
      headers: uploadHeaders(body, { 'X-SHA-256': 'nothex' }),
      body: Buffer.from(body),
    });
    expect(bad.status).toBe(400);
    const wrongType = await request(`${r.url}/upload`, {
      method: 'PUT',
      headers: uploadHeaders(body, { 'Content-Type': 'application/x-msdownload' }),
      body: Buffer.from(body),
    });
    expect(wrongType.status).toBe(415);
    const chunked = await request(`${r.url}/upload`, {
      method: 'PUT',
      headers: {
        'Transfer-Encoding': 'chunked',
        'Content-Type': 'video/mp4',
        Authorization: 'Nostr x',
      },
      body: Buffer.from(body),
    });
    expect(chunked.status).toBe(411);
    expect(await readdir(path.join(r.config.dataDir, UPLOAD_SPOOL_DIR))).toEqual([]);
  });

  it('body length that does not match Content-Length is a 400 and stores nothing', async () => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
    const r = await rig({ auth });
    const body = fixtureBytes(1);
    const short = await request(`${r.url}/upload`, {
      method: 'PUT',
      headers: uploadHeaders(body, { 'Content-Length': '2048' }),
      body: Buffer.from(body),
    }).catch(() => null);
    // Node's client waits for the missing bytes; the body idle timeout (2 s in tests) ends it as 408.
    if (short !== null) expect([400, 408]).toContain(short.status);
    expect(r.gateway.seeder.listBlobs()).toHaveLength(0);
  }, 15_000);

  it('503 when no BlossomAuth is wired (Stage 1 runtime), while GET/HEAD keep working; 403 when uploads are disabled', async () => {
    const r = await rig({ auth: null });
    const { sha: s } = await putFixture(r, 1);
    expect((await request(`${r.url}/${s}`)).status).toBe(200);
    const body = fixtureBytes(1);
    const res = await request(`${r.url}/upload`, {
      method: 'PUT',
      headers: uploadHeaders(body, { 'X-SHA-256': sha(body) }),
      body: Buffer.from(body),
    });
    expect(res.status).toBe(503);
    const off = await rig({
      raw: { blossom: { publicUrl: 'http://gw.test', allowUpload: false } },
    });
    expect(
      (
        await request(`${off.url}/upload`, {
          method: 'PUT',
          headers: uploadHeaders(body),
          body: Buffer.from(body),
        })
      ).status,
    ).toBe(403);
  });

  it('config allow/deny pubkey defaults are handed to the auth at start', async () => {
    const auth = new FakeBlossomAuth();
    const good = pubkey('good');
    const bad = pubkey('bad');
    await rig({
      auth,
      raw: { blossom: { publicUrl: 'http://gw.test', allowPubkeys: [good], denyPubkeys: [bad] } },
    });
    expect(auth.allowed).toEqual([good]);
    expect(auth.denied).toEqual([bad]);
  });
});

describe('BUD-06 HEAD /upload', () => {
  it('200 when the upload would be accepted; 400/411/413/415 per header', async () => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
    const r = await rig({
      auth,
      raw: { blossom: { publicUrl: 'http://gw.test', allowedMimeTypes: ['video/mp4'] } },
    });
    const s = sha(fixtureBytes(1));
    const ok = await request(`${r.url}/upload`, {
      method: 'HEAD',
      headers: { 'X-SHA-256': s, 'X-Content-Length': '1024', 'X-Content-Type': 'video/mp4' },
    });
    expect(ok.status).toBe(200);
    expect(auth.calls).toHaveLength(0); // tokens are single-use; HEAD does not burn one by default
    expect(
      (
        await request(`${r.url}/upload`, {
          method: 'HEAD',
          headers: { 'X-SHA-256': 'zz', 'X-Content-Length': '1' },
        })
      ).status,
    ).toBe(400);
    expect(
      (await request(`${r.url}/upload`, { method: 'HEAD', headers: { 'X-SHA-256': s } })).status,
    ).toBe(411);
    const big = await request(`${r.url}/upload`, {
      method: 'HEAD',
      headers: { 'X-SHA-256': s, 'X-Content-Length': String(r.config.http.maxUploadBytes + 1) },
    });
    expect(big.status).toBe(413);
    expect(big.headers['x-reason']).toContain('too large');
    expect(
      (
        await request(`${r.url}/upload`, {
          method: 'HEAD',
          headers: { 'X-SHA-256': s, 'X-Content-Length': '1', 'X-Content-Type': 'text/html' },
        })
      ).status,
    ).toBe(415);
    // Over the disk cap → 507.
    const huge = await request(`${r.url}/upload`, {
      method: 'HEAD',
      headers: { 'X-SHA-256': s, 'X-Content-Length': String(r.config.diskCapBytes + 1) },
    });
    expect(huge.status).toBe(413); // http cap fires first
    const r2 = await rig({ auth, raw: { diskCapBytes: 100, http: { maxUploadBytes: 10_000 } } });
    expect(
      (
        await request(`${r2.url}/upload`, {
          method: 'HEAD',
          headers: { 'X-SHA-256': s, 'X-Content-Length': '5000' },
        })
      ).status,
    ).toBe(507);
  });

  it('authHeadUpload=true routes HEAD /upload through the auth boundary', async () => {
    const auth = new FakeBlossomAuth();
    const r = await rig({
      auth,
      raw: { blossom: { publicUrl: 'http://gw.test', authHeadUpload: true } },
    });
    auth.queue.push({ ok: false, status: 403, reason: 'denied' });
    const res = await request(`${r.url}/upload`, {
      method: 'HEAD',
      headers: {
        'X-SHA-256': sha(fixtureBytes(1)),
        'X-Content-Length': '1',
        Authorization: 'Nostr x',
      },
    });
    expect(res.status).toBe(403);
    expect(auth.calls[0]?.verb).toBe('upload');
  });
});

describe('BUD-04 PUT /mirror', () => {
  const blob = fixtureBytes(3, 11);
  const blobSha = sha(blob);

  it('F15: a mirror counts toward the quota — declared lengths before the fetch', async () => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
    let fetched = 0;
    const r = await rig({
      auth,
      deps: {
        mirrorFetch: (url: URL) => {
          fetched++;
          return fetchOk(url);
        },
      },
      raw: {
        blossom: {
          publicUrl: 'http://gw.test',
          allowMirror: true,
          mirrorAllowedHosts: ['cdn.example'],
          maxBytesPerPubkey: 2 * BLOCK,
        },
      },
    });
    const res = await request(`${r.url}/mirror`, {
      method: 'PUT',
      headers: { Authorization: 'Nostr x' },
      body: JSON.stringify({ url: `https://cdn.example/${blobSha}.mp4` }),
    });
    expect(res.status).toBe(413);
    expect(res.headers['x-reason']).toBe(QUOTA_REASON);
    expect(fetched).toBe(1); // the origin answered its length; nothing was spooled or stored
    expect(r.gateway.seeder.hasBlob(blobSha)).toBe(false);
  });

  it('507 before the body is fetched when the disk has no room for it', async () => {
    let read = false;
    const r = await rig({
      auth: new FakeBlossomAuth({ ok: true, pubkey: UPLOADER }),
      deps: {
        mirrorFetch: () =>
          Promise.resolve({
            status: 200,
            contentType: 'video/mp4',
            contentLength: blob.byteLength,
            body: (async function* () {
              read = true;
              yield await Promise.resolve(blob);
            })(),
          }),
      },
      raw: {
        diskCapBytes: 2 * BLOCK,
        blossom: {
          publicUrl: 'http://gw.test',
          allowMirror: true,
          mirrorAllowedHosts: ['cdn.example'],
        },
      },
    });
    const res = await request(`${r.url}/mirror`, {
      method: 'PUT',
      headers: { Authorization: 'Nostr x' },
      body: JSON.stringify({ url: `https://cdn.example/${blobSha}.mp4` }),
    });
    expect(res.status).toBe(507);
    expect(read).toBe(false);
  });

  it('507 as soon as a body of undeclared length does not fit: the rest of it is not fetched', async () => {
    const long = fixtureBytes(8, 20);
    let fetched = 0;
    const r = await rig({
      auth: new FakeBlossomAuth({ ok: true, pubkey: UPLOADER }),
      deps: {
        mirrorFetch: () =>
          Promise.resolve({
            status: 200,
            contentType: 'video/mp4',
            contentLength: null,
            body: (async function* () {
              for (let from = 0; from < long.byteLength; from += BLOCK) {
                fetched++;
                yield await Promise.resolve(long.subarray(from, from + BLOCK));
              }
            })(),
          }),
      },
      raw: {
        diskCapBytes: 4 * BLOCK,
        blossom: {
          publicUrl: 'http://gw.test',
          allowMirror: true,
          mirrorAllowedHosts: ['cdn.example'],
        },
      },
    });
    const res = await request(`${r.url}/mirror`, {
      method: 'PUT',
      headers: { Authorization: 'Nostr x' },
      body: JSON.stringify({ url: `https://cdn.example/${sha(long)}.mp4` }),
    });
    expect([res.status, fetched]).toEqual([507, 5]);
    await until(() => spooled(r).length === 0);
    expect([await preflight(r, 4 * BLOCK), await preflight(r, 4 * BLOCK + 1)]).toEqual([200, 507]);
  });

  const fetchOk = (url: URL) =>
    Promise.resolve(
      url.pathname.includes(blobSha)
        ? {
            status: 200,
            contentType: 'video/mp4',
            contentLength: blob.byteLength,
            body: iter(blob),
          }
        : {
            status: 404,
            contentType: null,
            contentLength: null,
            body: iter(new Uint8Array(0)),
          },
    );

  it('F15: a mirror that is longer than its origin declared counts with what came', async () => {
    const r = await rig({
      auth: new FakeBlossomAuth({ ok: true, pubkey: UPLOADER }),
      deps: {
        mirrorFetch: () =>
          Promise.resolve({
            status: 200,
            contentType: 'video/mp4',
            contentLength: 1,
            body: iter(blob),
          }),
      },
      raw: {
        blossom: {
          publicUrl: 'http://gw.test',
          allowMirror: true,
          mirrorAllowedHosts: ['cdn.example'],
          maxBytesPerPubkey: 2 * BLOCK,
        },
      },
    });
    const res = await request(`${r.url}/mirror`, {
      method: 'PUT',
      headers: { Authorization: 'Nostr x' },
      body: JSON.stringify({ url: `https://cdn.example/${blobSha}.mp4` }),
    });
    expect([res.status, res.headers['x-reason']]).toEqual([413, QUOTA_REASON]);
    expect(r.gateway.seeder.hasBlob(blobSha)).toBe(false);
    await until(() => spooled(r).length === 0);
  });

  it('F15: a mirror that is shorter than declared takes no more of the quota than what came', async () => {
    const blobs = new Map<string, Uint8Array>(
      [41, 42].map((seed) => fixtureBytes(1, seed)).map((b) => [sha(b), b]),
    );
    const r = await rig({
      auth: new FakeBlossomAuth({ ok: true, pubkey: UPLOADER }),
      deps: {
        mirrorFetch: (url: URL) =>
          Promise.resolve({
            status: 200,
            contentType: 'video/mp4',
            contentLength: 2 * BLOCK,
            body: iter(blobs.get(path.basename(url.pathname, '.mp4')) ?? new Uint8Array(0)),
          }),
      },
      raw: {
        blossom: {
          publicUrl: 'http://gw.test',
          allowMirror: true,
          mirrorAllowedHosts: ['cdn.example'],
          maxBytesPerPubkey: 3 * BLOCK,
        },
      },
    });
    const mirrorAll = async (): Promise<number[]> => {
      const got: number[] = [];
      for (const hash of blobs.keys()) {
        const res = await request(`${r.url}/mirror`, {
          method: 'PUT',
          headers: { Authorization: 'Nostr x' },
          body: JSON.stringify({ url: `https://cdn.example/${hash}.mp4` }),
        });
        got.push(res.status);
      }
      return got;
    };
    expect(await mirrorAll()).toEqual([201, 201]);
    // Nothing of what was declared is still held: a stored blob would hide that until it is gone.
    for (const hash of blobs.keys()) await r.gateway.seeder.removeBlob(hash);
    expect(await mirrorAll()).toEqual([201, 201]);
  });

  it.each([
    ['unknown', null],
    ['wrongly declared', 1],
  ])(
    'F15: two mirrors at once of %s length cannot both slip under the quota',
    async (_what, contentLength) => {
      const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
      const blobs = new Map<string, Uint8Array>(
        [31, 32].map((seed) => fixtureBytes(3, seed)).map((b) => [sha(b), b]),
      );
      const r = await rig({
        auth,
        deps: {
          mirrorFetch: (url: URL) =>
            Promise.resolve({
              status: 200,
              contentType: 'video/mp4',
              contentLength,
              body: iter(blobs.get(path.basename(url.pathname, '.mp4')) ?? new Uint8Array(0)),
            }),
        },
        raw: {
          blossom: {
            publicUrl: 'http://gw.test',
            allowMirror: true,
            mirrorAllowedHosts: ['cdn.example'],
            maxBytesPerPubkey: 5 * BLOCK,
          },
        },
      });
      const { seeder } = r.gateway;
      const putFile = seeder.putFile.bind(seeder);
      let puts = 0;
      let goOn: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        goOn = resolve;
      });
      seeder.putFile = async (file, opts) => {
        puts++;
        await held;
        return putFile(file, opts);
      };
      const mirror = (hash: string) =>
        request(`${r.url}/mirror`, {
          method: 'PUT',
          headers: { Authorization: 'Nostr x' },
          body: JSON.stringify({ url: `https://cdn.example/${hash}.mp4` }),
        });
      const [a, b] = [...blobs.keys()] as [string, string];
      const first = mirror(a);
      await vi.waitFor(() => {
        expect(puts).toBe(1);
      });
      let answered = false;
      const second = mirror(b).finally(() => {
        answered = true;
      });
      await vi.waitFor(() => {
        expect(answered || puts === 2).toBe(true);
      });
      goOn();
      expect([(await first).status, (await second).status]).toEqual([201, 413]); // 3 + 3 > 5
    },
  );

  it('an upload or a mirror of bytes that a failed put left behind is not answered as stored', async () => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
    const r = await rig({
      auth,
      deps: { mirrorFetch: fetchOk },
      raw: {
        diskCapBytes: blob.byteLength,
        blossom: {
          publicUrl: 'http://gw.test',
          allowMirror: true,
          mirrorAllowedHosts: ['cdn.example'],
        },
      },
    });
    const { seeder } = r.gateway;
    const { blobs } = await seeder.openCore();
    const clear = blobs.clear.bind(blobs);
    // The index cannot be saved, and the blocks cannot be cleared: the entry stays in memory only.
    blobs.clear = () => Promise.reject(new Error('no space'));
    const inTheWay = path.join(r.config.dataDir, CAS_INDEX_FILE);
    await mkdir(inTheWay);
    expect((await seeder.putBytes(blob)).ok).toBe(false);
    expect(seeder.listBlobs().map((e) => e.sha256)).toEqual([blobSha]);
    expect(seeder.hasBlob(blobSha)).toBe(false);
    const head = () => request(`${r.url}/${blobSha}`, { method: 'HEAD' });
    expect((await head()).status).toBe(404);
    const upload = () =>
      request(`${r.url}/upload`, {
        method: 'PUT',
        headers: uploadHeaders(blob, { 'X-SHA-256': blobSha }),
        body: Buffer.from(blob),
      });
    const mirror = () =>
      request(`${r.url}/mirror`, {
        method: 'PUT',
        headers: { Authorization: 'Nostr x' },
        body: JSON.stringify({ url: `https://cdn.example/${blobSha}.mp4` }),
      });
    expect([(await upload()).status, (await mirror()).status]).toEqual([507, 507]);
    // Once the index can be saved again, so are they: that takes no more room.
    await rmdir(inTheWay);
    blobs.clear = clear;
    const preflight = await request(`${r.url}/upload`, {
      method: 'HEAD',
      headers: {
        Authorization: 'Nostr x',
        'X-SHA-256': blobSha,
        'X-Content-Length': String(blob.byteLength),
        'X-Content-Type': 'video/mp4',
      },
    });
    expect(preflight.status).toBe(200);
    expect([(await mirror()).status, (await upload()).status]).toEqual([200, 200]);
    expect((await head()).status).toBe(200);
  });

  it('disabled by default (403); enabled + allowed host + accepted auth → 201 with the hash verified', async () => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
    const off = await rig({ auth, deps: { mirrorFetch: fetchOk } });
    expect(
      (
        await request(`${off.url}/mirror`, {
          method: 'PUT',
          headers: { Authorization: 'Nostr x' },
          body: JSON.stringify({ url: `https://cdn.example/${blobSha}.mp4` }),
        })
      ).status,
    ).toBe(403);

    const r = await rig({
      auth,
      deps: { mirrorFetch: fetchOk },
      raw: {
        blossom: {
          publicUrl: 'http://gw.test',
          allowMirror: true,
          mirrorAllowedHosts: ['cdn.example'],
        },
      },
    });
    const res = await request(`${r.url}/mirror`, {
      method: 'PUT',
      headers: { Authorization: 'Nostr x' },
      body: JSON.stringify({ url: `https://cdn.example/${blobSha}.mp4` }),
    });
    expect(res.status).toBe(201);
    expect(JSON.parse(res.body.toString())).toMatchObject({
      sha256: blobSha,
      size: blob.byteLength,
      type: 'video/mp4',
    });
    expect(auth.calls[0]).toMatchObject({ verb: 'mirror', sha256: blobSha });
    expect(r.gateway.seeder.hasBlob(blobSha)).toBe(true);
    // Again → 200 without fetching.
    expect(
      (
        await request(`${r.url}/mirror`, {
          method: 'PUT',
          headers: { Authorization: 'Nostr x' },
          body: JSON.stringify({ url: `https://cdn.example/${blobSha}.mp4` }),
        })
      ).status,
    ).toBe(200);
    // Not an allowed host → 403; no sha in url → 400; bad body → 400; origin 404 → 502; hash mismatch → 409.
    expect(
      (
        await request(`${r.url}/mirror`, {
          method: 'PUT',
          headers: { Authorization: 'Nostr x' },
          body: JSON.stringify({ url: `https://evil.example/${blobSha}` }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(`${r.url}/mirror`, {
          method: 'PUT',
          headers: { Authorization: 'Nostr x' },
          body: JSON.stringify({ url: 'https://cdn.example/file.mp4' }),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(`${r.url}/mirror`, {
          method: 'PUT',
          headers: { Authorization: 'Nostr x' },
          body: 'nope',
        })
      ).status,
    ).toBe(400);
    const other = sha(fixtureBytes(1, 99));
    expect(
      (
        await request(`${r.url}/mirror`, {
          method: 'PUT',
          headers: { Authorization: 'Nostr x' },
          body: JSON.stringify({ url: `https://cdn.example/${other}` }),
        })
      ).status,
    ).toBe(502);
    const lying = await rig({
      auth,
      deps: {
        mirrorFetch: () =>
          Promise.resolve({
            status: 200,
            contentType: 'video/mp4',
            contentLength: null,
            body: iter(fixtureBytes(1, 42)),
          }),
      },
      raw: {
        blossom: {
          publicUrl: 'http://gw.test',
          allowMirror: true,
          mirrorAllowedHosts: ['cdn.example'],
        },
      },
    });
    expect(
      (
        await request(`${lying.url}/mirror`, {
          method: 'PUT',
          headers: { Authorization: 'Nostr x' },
          body: JSON.stringify({ url: `https://cdn.example/${blobSha}` }),
        })
      ).status,
    ).toBe(409);
    expect(lying.gateway.seeder.listBlobs()).toHaveLength(0);
  });

  it('sha256FromUrlPath takes the LAST 64-hex segment (BUD-03)', () => {
    const h = 'b1674191a88ec5cdd733e4240a81803105dc412d6c6708d53ab94fc248f4f553';
    const other = 'ec4425ff5e9446080d2f70440188e3ca5d6da8713db7bdeef73d0ed54d9093f0';
    expect(sha256FromUrlPath(`/${h}.pdf`)).toBe(h);
    expect(sha256FromUrlPath(`/user/${other}/media/${h}.pdf`)).toBe(h);
    expect(sha256FromUrlPath(`/media/b1/67/${h.toUpperCase()}`)).toBe(h);
    expect(sha256FromUrlPath('/nothing.pdf')).toBeNull();
  });
});

describe('BUD-09 PUT /report', () => {
  const report = (x: string[], extra: Record<string, unknown> = {}) => ({
    kind: 1984,
    pubkey: pubkey('reporter'),
    id: 'ee'.repeat(32),
    sig: 'ff'.repeat(64),
    created_at: 1,
    content: 'spam',
    tags: x.map((h) => ['x', h, 'spam']),
    ...extra,
  });

  it('a structurally valid signed report goes through the auth boundary as verb `report` and is stored (signature verified there — F20)', async () => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: pubkey('reporter') });
    const r = await rig({ auth });
    const h = sha(fixtureBytes(1));
    const res = await request(`${r.url}/report`, {
      method: 'PUT',
      body: JSON.stringify(report([h])),
    });
    expect(res.status).toBe(200);
    expect(auth.calls[0]).toMatchObject({ verb: 'report', sha256: h });
    expect(auth.calls[0]?.header.startsWith('Nostr ')).toBe(true);
    await r.gateway.reports.flushed();
    const stored = JSON.parse(
      (await readFile(path.join(r.config.dataDir, REPORTS_FILE), 'utf8')).trim(),
    ) as Record<string, unknown>;
    // `signatureVerified` records the BlossomAuth contract's verdict (the fake stands in for it).
    expect(stored).toMatchObject({
      reporter: pubkey('reporter'),
      hashes: [h],
      signatureVerified: true,
    });
  });

  // Security review F20: with the REAL BlossomAuth a genuine signed report is stored as verified
  // and a forged one never reaches the store.
  it('with the real BlossomAuthImpl: a signed NIP-56 report is stored verified, a forged one is 401', async () => {
    // The rig types `auth` as the fake (other tests read its call log); this one never does.
    const r = await rig({ auth: new BlossomAuthImpl() as unknown as FakeBlossomAuth });
    const h = sha(fixtureBytes(1));
    const sk = generateSecretKey();
    const ev = finalizeEvent(
      {
        kind: 1984,
        created_at: Math.floor(Date.now() / 1000) - 5,
        tags: [['x', h, 'spam']],
        content: 'spam',
      },
      sk,
    );
    const forged = await request(`${r.url}/report`, {
      method: 'PUT',
      body: JSON.stringify({ ...ev, content: 'edited after signing' }),
    });
    expect(forged.status).toBe(401);
    const ok = await request(`${r.url}/report`, { method: 'PUT', body: JSON.stringify(ev) });
    expect(ok.status).toBe(200);
    await r.gateway.reports.flushed();
    const lines = (await readFile(path.join(r.config.dataDir, REPORTS_FILE), 'utf8'))
      .trim()
      .split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      reporter: getPublicKey(sk),
      hashes: [h],
      signatureVerified: true,
    });
  });

  it('400 on malformed bodies, auth rejection passes through, 403 when disabled', async () => {
    const auth = new FakeBlossomAuth();
    const r = await rig({ auth });
    for (const body of [
      'x',
      '[]',
      JSON.stringify({ kind: 1 }),
      JSON.stringify(report([])),
      JSON.stringify(report(['zz'])),
    ])
      expect((await request(`${r.url}/report`, { method: 'PUT', body })).status, body).toBe(400);
    auth.queue.push({ ok: false, status: 401, reason: 'bad-signature' });
    const rej = await request(`${r.url}/report`, {
      method: 'PUT',
      body: JSON.stringify(report([sha(fixtureBytes(1))])),
    });
    expect(rej.status).toBe(401);
    expect(rej.headers['x-reason']).toBe('unauthorized: bad-signature');
    const off = await rig({
      raw: { blossom: { publicUrl: 'http://gw.test', allowReport: false } },
    });
    expect((await request(`${off.url}/report`, { method: 'PUT', body: '{}' })).status).toBe(403);
  });
});

describe('T11 HTTP limits', () => {
  it('429 with Retry-After once a client exceeds requestsPerWindow', async () => {
    const r = await rig({ raw: { http: { requestsPerWindow: 3, windowMs: 60_000 } } });
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++)
      statuses.push((await request(`${r.url}/${'ab'.repeat(32)}`)).status);
    expect(statuses).toEqual([404, 404, 404, 429, 429]);
    const last = await request(`${r.url}/${'ab'.repeat(32)}`);
    expect(last.headers['retry-after']).toBe('60');
  });

  it('a connection that closes gives back the slots of all its requests, also of those still queued on it', async () => {
    const r = await rig({ raw: { http: { maxConcurrentPerClient: 2 } } });
    const { sha: s } = await putFixture(r, 200);
    const stalled = withStall(r);
    const reads = vi.spyOn(r.gateway.seeder, 'createBlobReadStream');
    const status = async (): Promise<number> =>
      (await request(`${r.url}/nothing`, { headers: { Connection: 'close' } })).status;

    const first = connection(r);
    first.socket.pause();
    first.get('/stall', `/${s}`);
    await until(() => reads.mock.results.length === 1);
    expect(await status()).toBe(429);
    first.socket.destroy();

    // The blob that waited for its turn is not read any more, and a client may use both slots again.
    const blob = reads.mock.results[0]?.value as Readable;
    await until(() => blob.destroyed);
    const second = connection(r);
    second.socket.pause();
    second.get('/stall');
    await until(() => stalled.length === 2);
    expect(await status()).toBe(404);
    second.socket.destroy();
  });

  it('a request that is answered before its body has come keeps its slot until it has', async () => {
    const r = await rig({ raw: { http: { maxConcurrentPerClient: 1 } } });
    const first = connection(r);
    first.options(2);
    await until(() => first.statuses().length === 1);
    const second = connection(r);
    second.get('/nothing');
    await until(() => second.statuses().length === 1);
    first.socket.write('{}');
    await until(() => r.gateway.stats().httpActive === 0);
    first.get('/nothing');
    await until(() => first.statuses().length === 2);
    expect([first.statuses(), second.statuses()]).toEqual([[204, 404], [429]]);
    // Or until its connection is gone. (The first one closed after its 404.)
    const third = connection(r);
    third.options(2);
    await until(() => third.statuses().length === 1);
    expect(r.gateway.stats().httpActive).toBe(1);
    third.socket.destroy();
    await until(() => r.gateway.stats().httpActive === 0);
    second.get('/nothing');
    await until(() => second.statuses().length === 2);
    expect(second.statuses()).toEqual([429, 404]);
  });

  it('an upgrade that comes right behind the body of an answered request finds its slot free', async () => {
    const r = await rig({ raw: { http: { maxConcurrentPerClient: 1 } } });
    const { socket, options, statuses } = connection(r);
    options(2);
    await until(() => statuses().length === 1);
    const upgrade = [
      `GET ${r.gateway.config.ws.path} HTTP/1.1`,
      'Host: gw.test',
      'Connection: Upgrade',
      'Upgrade: websocket',
      'Sec-WebSocket-Version: 13',
      `Sec-WebSocket-Key: ${Buffer.alloc(16).toString('base64')}`,
    ];
    socket.write(`{}${upgrade.join('\r\n')}\r\n\r\n`);
    await until(() => statuses().length === 2);
    expect(statuses()).toEqual([204, 101]);
    socket.destroy();
  });

  it('a request with an `Expect` that nobody knows takes a slot like any other', async () => {
    const r = await rig({ raw: { http: { maxConcurrentPerClient: 1 } } });
    const first = connection(r);
    first.options(2);
    await until(() => first.statuses().length === 1);
    const second = connection(r);
    second.socket.write(
      'PUT /upload HTTP/1.1\r\nHost: gw.test\r\nExpect: more\r\nContent-Length: 2\r\n\r\n',
    );
    await until(() => second.statuses().length === 1);
    expect(second.statuses()).toEqual([429]);
    first.socket.destroy();
  });

  it('nobody takes the body of a request that is refused for its number', async () => {
    const r = await rig({ raw: { http: { maxConcurrentPerClient: 1 } } });
    const first = connection(r);
    first.options(2);
    await until(() => first.statuses().length === 1);
    const second = connection(r);
    second.options(2);
    await until(() => second.socket.closed);
    expect(second.statuses()).toEqual([429]);
    first.socket.destroy();
  });

  it('a reader that stalls is cut off after the idle time, on a later request of its connection too', async () => {
    const r = await rig({ raw: { http: { socketIdleTimeoutMs: 300 } } });
    const stalled = withStall(r);
    for (const before of [0, 1]) {
      const { socket, get } = connection(r);
      if (before > 0) {
        // An answer that leaves the connection open; a refusal would close it.
        socket.write('OPTIONS / HTTP/1.1\r\nHost: gw.test\r\n\r\n');
        await once(socket, 'data');
      }
      socket.pause();
      get('/stall');
      await until(() => stalled.length === before + 1);
      await until(() => stalled[before]?.destroyed === true);
      socket.destroy();
    }
  });

  it('an upload that takes longer to store than a connection may be idle still gets its answer', async () => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
    const r = await rig({ auth, raw: { http: { socketIdleTimeoutMs: 300 } } });
    const { seeder } = r.gateway;
    const putFile = seeder.putFile.bind(seeder);
    vi.spyOn(seeder, 'putFile').mockImplementation(async (...args) => {
      await settle(1500);
      return putFile(...args);
    });
    expect((await put(r, fixtureBytes(1, 23))).status).toBe(201);
  });

  it('so does one that first waits as long for another put of the same bytes', async () => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
    const r = await rig({ auth, raw: { http: { socketIdleTimeoutMs: 300 } } });
    const { seeder } = r.gateway;
    const storedBlob = seeder.storedBlob.bind(seeder);
    vi.spyOn(seeder, 'storedBlob').mockImplementationOnce(async (hash) => {
      await settle(1500);
      return storedBlob(hash);
    });
    expect((await put(r, fixtureBytes(1, 27))).status).toBe(201);
  });

  it('of two uploads on one connection, the end of the first leaves the second its time', async () => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
    const r = await rig({ auth, raw: { http: { socketIdleTimeoutMs: 300 } } });
    const { seeder } = r.gateway;
    const putFile = seeder.putFile.bind(seeder);
    const store = vi.spyOn(seeder, 'putFile');
    for (const ms of [500, 2000])
      store.mockImplementationOnce(async (...args) => {
        await settle(ms);
        return putFile(...args);
      });
    const { socket, put: upload, statuses } = connection(r);
    upload(fixtureBytes(1, 24));
    upload(fixtureBytes(1, 25));
    await until(() => statuses().length === 2 || socket.closed);
    expect(statuses()).toEqual([201, 201]);
    socket.destroy();
  });

  it('once an upload is stored, the idle limit holds again for the request behind it', async () => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
    const r = await rig({ auth, raw: { http: { socketIdleTimeoutMs: 300 } } });
    const stalled = withStall(r);
    const { socket, put: upload, get } = connection(r);
    socket.pause();
    upload(fixtureBytes(1, 26));
    get('/stall');
    await until(() => stalled[0]?.destroyed === true);
    socket.destroy();
  });

  it('JSON bodies over maxJsonBodyBytes are 413', async () => {
    const r = await rig({ raw: { http: { maxJsonBodyBytes: 100 } } });
    const res = await request(`${r.url}/report`, { method: 'PUT', body: 'x'.repeat(200) });
    expect(res.status).toBe(413);
  });
});

// ---------------------------------------------------------------------------------------------
// Security review (docs/security-review.md) — the gateway's web-facing responses.

describe('security review F3: bytes on the gateway origin are never a live document', () => {
  it('servedAs: inert types inline, everything else (HTML, SVG, XHTML, PDF, scripts, unknown) as an octet-stream attachment', () => {
    for (const m of [
      'video/mp4',
      'video/webm',
      'image/png',
      'text/vtt',
      'text/plain',
      'application/json',
    ])
      expect(servedAs(m), m).toEqual({ contentType: m, attachment: false });
    for (const m of [
      'text/html',
      'image/svg+xml',
      'application/xhtml+xml',
      'application/pdf',
      'text/javascript',
      'application/x-anything',
    ])
      expect(servedAs(m), m).toEqual({ contentType: 'application/octet-stream', attachment: true });
    expect(servedAs(undefined)).toEqual({
      contentType: 'application/octet-stream',
      attachment: false,
    });
  });

  it('a blob stored as text/html or image/svg+xml is served as a download; every response carries nosniff + a sandboxing CSP', async () => {
    const r = await rig();
    // Distinct bytes per type: the CAS dedups by hash and keeps the first MIME it saw.
    for (const [blocks, mime] of [
      [1, 'text/html'],
      [3, 'image/svg+xml'],
    ] as const) {
      const { sha: s } = await putFixture(r, blocks, mime);
      const res = await request(`${r.url}/${s}`);
      expect(res.status, mime).toBe(200);
      expect(res.headers['content-type']).toBe('application/octet-stream');
      expect(res.headers['content-disposition']).toBe(`attachment; filename="${s}.bin"`);
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['content-security-policy']).toBe("sandbox; default-src 'none'");
    }
    const { sha: v } = await putFixture(r, 2, 'video/webm');
    const video = await request(`${r.url}/${v}`);
    expect(video.headers['content-type']).toBe('video/webm');
    expect(video.headers['content-disposition']).toBeUndefined();
    expect(video.headers['x-content-type-options']).toBe('nosniff');
    // Errors and JSON too.
    const missing = await request(`${r.url}/${'ab'.repeat(32)}`);
    expect(missing.headers['x-content-type-options']).toBe('nosniff');
    expect(missing.headers['content-security-policy']).toBe("sandbox; default-src 'none'");
  });

  it('the default upload allowlist refuses text/html (415) before any body byte is stored', async () => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
    const r = await rig({ auth });
    const body = fixtureBytes(1);
    const res = await request(`${r.url}/upload`, {
      method: 'PUT',
      headers: uploadHeaders(body, { 'Content-Type': 'text/html' }),
      body: Buffer.from(body),
    });
    expect(res.status).toBe(415);
    expect(await readdir(path.join(r.config.dataDir, UPLOAD_SPOOL_DIR))).toEqual([]);
    expect(auth.calls).toHaveLength(0);
  });
});

describe('security review F15: no unauthenticated spooling', () => {
  it('without X-SHA-256 too, a token that is no good is refused before any of the body is taken', async () => {
    const auth = new FakeBlossomAuth({ ok: false, status: 401, reason: 'expired' });
    const r = await rig({ auth });
    const { answer } = startUpload(r, new Uint8Array(1), { 'Content-Length': String(BLOCK) });
    expect((await answer).status).toBe(401);
    expect(auth.calls).toMatchObject([{ verb: 'upload', hashPending: true }]);
    expect(spooled(r)).toEqual([]);
  });

  it(`an upload over ${String(MAX_UNHASHED_UPLOAD_BYTES)} bytes without X-SHA-256 is refused before the body is read or the token checked`, async () => {
    const auth = new FakeBlossomAuth({ ok: true, pubkey: UPLOADER });
    const r = await rig({ auth, raw: { http: { maxUploadBytes: 64 * 1024 * 1024 } } });
    const res = await request(`${r.url}/upload`, {
      method: 'PUT',
      headers: {
        'Content-Length': String(MAX_UNHASHED_UPLOAD_BYTES + 1),
        'Content-Type': 'video/mp4',
        Authorization: 'Nostr x',
      },
    }).catch(() => null);
    expect(res?.status).toBe(400);
    expect(res?.headers['x-reason']).toMatch(/X-SHA-256 is required/);
    expect(auth.calls).toHaveLength(0);
    expect(await readdir(path.join(r.config.dataDir, UPLOAD_SPOOL_DIR))).toEqual([]);
  });
});

describe('security review F14: X-Forwarded-For is read from the right', () => {
  it('with trustProxy, a client cannot pick its rate-limit bucket by prepending addresses', async () => {
    const r = await rig({
      raw: { http: { requestsPerWindow: 2, windowMs: 60_000, trustProxy: true } },
    });
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++)
      statuses.push(
        (
          await request(`${r.url}/${'ab'.repeat(32)}`, {
            headers: { 'X-Forwarded-For': `10.0.0.${String(i)}, 203.0.113.7` },
          })
        ).status,
      );
    expect(statuses).toEqual([404, 404, 429, 429]);
  });
});
