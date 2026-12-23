/**
 * The room held for an upload is free again once its client has the answer, however long the spool
 * file takes to go (`unlink` waits here): the client may send its next upload at once.
 */
import { createHash } from 'node:crypto';
import type * as FsPromises from 'node:fs/promises';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FakeBlossomAuth } from './fake-blossom-auth.js';
import { BLOCK, cleanupRigs, fixtureBytes, pubkey, request, rig } from './helpers.js';
import type { HttpResult, Rig } from './helpers.js';

const spool = vi.hoisted(() => ({ mayGo: Promise.resolve() }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof FsPromises>();
  return {
    ...real,
    unlink: async (file: string): Promise<void> => {
      await spool.mayGo;
      await real.unlink(file);
    },
  };
});

const upload = (r: Rig, body: Uint8Array): Promise<HttpResult> =>
  request(`${r.url}/upload`, {
    method: 'PUT',
    headers: {
      Authorization: 'Nostr ZmFrZQ==',
      'Content-Type': 'video/mp4',
      'Content-Length': String(body.byteLength),
      'X-SHA-256': createHash('sha256').update(body).digest('hex'),
    },
    body: Buffer.from(body),
  });

describe('the room held for an upload', () => {
  let letGo: () => void = () => undefined;
  beforeEach(() => {
    spool.mayGo = new Promise((resolve) => {
      letGo = resolve;
    });
  });
  afterEach(async () => {
    letGo();
    await cleanupRigs();
  });

  it.each([
    ['disk', { diskCapBytes: 4 * BLOCK }],
    ['quota', { blossom: { publicUrl: 'http://gw.test', maxBytesPerPubkey: 4 * BLOCK } }],
  ])('of the %s is free once the client has the answer', async (_what, raw) => {
    const r = await rig({
      auth: new FakeBlossomAuth({ ok: true, pubkey: pubkey('uploader') }),
      raw,
    });
    expect((await upload(r, fixtureBytes(3, 1))).status).toBe(201);
    expect((await upload(r, fixtureBytes(1, 2))).status).toBe(201); // the last block of four
    expect((await upload(r, fixtureBytes(1, 3))).status).not.toBe(201);
  });
});
