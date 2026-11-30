/**
 * Contracts v21 (ADR 0027): the host's NFX history. Signed out it is a file on the device; signed in
 * it is the user's private event, never written over a list nobody could read, and never emptied by
 * a relay that returned nothing after the list was read once.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { NfxAddress, NostrPubkey, UnixSeconds } from '@sovit/core';
import type { nostr } from '@sovit/core';
import { afterEach, describe, expect, it } from 'vitest';

import { silentLogger } from '../log.js';
import { NFX_HISTORY_FILE, NfxHistory } from '../nfx/history.js';

const author = 'ab'.repeat(32);
const addr = (id: string): NfxAddress => `38504:${author}:nfx:testnet:1:${id}` as NfxAddress;
const A = addr('video-aaaa');
const B = addr('video-bbbb');
const ME = 'cd'.repeat(32) as NostrPubkey;

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

function rig(o: { me?: NostrPubkey | null; dir?: string } = {}) {
  let clock = 1000;
  const relay: { read: nostr.NfxHistoryRead; published: (readonly nostr.NfxHistoryEntry[])[] } = {
    read: { state: 'none', entries: [] },
    published: [],
  };
  let me: NostrPubkey | null = o.me === undefined ? null : o.me;
  const h = new NfxHistory({
    ...(o.dir === undefined ? {} : { dir: o.dir }),
    me: () => Promise.resolve(me),
    read: () => Promise.resolve(relay.read),
    publish: (entries) => {
      relay.published.push(entries);
      relay.read = { state: 'ok', entries };
      return Promise.resolve();
    },
    now: () => (clock += 10) as UnixSeconds,
    log: silentLogger,
  });
  return {
    h,
    relay,
    signIn: (pk: NostrPubkey | null) => {
      me = pk;
    },
  };
}

describe('NfxHistory (ADR 0027)', () => {
  it('signed out: kept in a file on this device, one entry per video, newest first', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'nf-nfx-history-'));
    dirs.push(dir);
    const { h, relay } = rig({ dir });
    await h.markWatched(A);
    await h.markWatched(B);
    await h.record(A, 125.6);
    // A video that is not in the history gets no position (it was not watched for a minute).
    await h.record(addr('video-cccc'), 30);
    const list = await h.entries();
    expect(list.map((e) => [e.address, e.positionSec])).toEqual([
      [A, 126],
      [B, 0],
    ]);
    expect(relay.published).toEqual([]);
    const file = JSON.parse(await readFile(join(dir, NFX_HISTORY_FILE), 'utf8')) as {
      v: number;
      items: string[][];
    };
    expect(file.v).toBe(1);
    expect(file.items.map((t) => t[1])).toEqual([B, A]);
    expect(await h.forget(B)).toBe(true);
    expect(await h.forget(B)).toBe(false);
    expect((await h.entries()).map((e) => e.address)).toEqual([A]);
  });

  it('signed out with no directory: keeps nothing', async () => {
    const { h } = rig();
    await h.markWatched(A);
    expect(await h.entries()).toEqual([]);
  });

  it('signed in: the private event; a list it cannot read is never written over', async () => {
    const { h, relay } = rig({ me: ME });
    await h.markWatched(A);
    expect(relay.published).toHaveLength(1);
    expect(relay.published[0]?.map((e) => e.address)).toEqual([A]);
    relay.read = { state: 'unreadable', entries: [] };
    await h.markWatched(B);
    await h.record(A, 50);
    await h.forget(A);
    expect(relay.published).toHaveLength(1);
  });

  it('signed in: a relay that returns nothing after a read does not empty the history', async () => {
    const { h, relay } = rig({ me: ME });
    await h.markWatched(A);
    relay.read = { state: 'none', entries: [] };
    await h.markWatched(B);
    expect(relay.published.at(-1)?.map((e) => e.address)).toEqual([B, A]);
    // The cache is the user's own: another user starts from nothing.
    const other = rig({ me: ME });
    other.signIn('ef'.repeat(32) as NostrPubkey);
    await other.h.markWatched(B);
    expect(other.relay.published.at(-1)?.map((e) => e.address)).toEqual([B]);
  });

  it('one change at a time: concurrent marks all land', async () => {
    const { h, relay } = rig({ me: ME });
    await Promise.all([h.markWatched(A), h.markWatched(B), h.record(A, 10)]);
    expect(relay.read.entries.map((e) => [e.address, e.positionSec])).toEqual([
      [A, 10],
      [B, 0],
    ]);
  });

  it('a failed publish rejects that change and leaves the chain working', async () => {
    let fail = true;
    const published: (readonly nostr.NfxHistoryEntry[])[] = [];
    const h = new NfxHistory({
      me: () => Promise.resolve(ME),
      read: () => Promise.resolve({ state: 'none', entries: [] }),
      publish: (entries) => {
        if (fail) return Promise.reject(new Error('relay-down'));
        published.push(entries);
        return Promise.resolve();
      },
      now: () => 5 as UnixSeconds,
      log: silentLogger,
    });
    await expect(h.markWatched(A)).rejects.toThrow('relay-down');
    fail = false;
    await h.markWatched(B);
    expect(published.map((p) => p.map((e) => e.address))).toEqual([[B]]);
  });
});
