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
/** Every queued promise step runs first (a held read is reached). */
const settle = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

function rig(o: { me?: NostrPubkey | null; dir?: string } = {}) {
  let clock = 1000;
  const relay: {
    read: nostr.NfxHistoryRead;
    published: (readonly nostr.NfxHistoryEntry[])[];
    /** Whose each publish was. */
    by: NostrPubkey[];
    /** Set: the next read waits for `release()`, then answers what `read` is at that moment. */
    hold: boolean;
    release: () => void;
  } = {
    read: { state: 'none', entries: [] },
    published: [],
    by: [],
    hold: false,
    release: () => undefined,
  };
  let me: NostrPubkey | null = o.me === undefined ? null : o.me;
  const h = new NfxHistory({
    ...(o.dir === undefined ? {} : { dir: o.dir }),
    me: () => Promise.resolve(me),
    read: () => {
      if (!relay.hold) return Promise.resolve(relay.read);
      relay.hold = false;
      return new Promise((resolve) => {
        relay.release = () => {
          resolve(relay.read);
        };
      });
    },
    publish: (user, entries) => {
      relay.published.push(entries);
      relay.by.push(user);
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
  });

  it("signed in: the cache is the user's own; another key on the same history starts from nothing", async () => {
    const { h, relay, signIn } = rig({ me: ME });
    await h.markWatched(A);
    await h.markWatched(B);
    expect(relay.published.at(-1)?.map((e) => e.address)).toEqual([B, A]);
    const OTHER = 'ef'.repeat(32) as NostrPubkey;
    signIn(OTHER);
    relay.read = { state: 'none', entries: [] };
    await h.markWatched(B);
    expect(relay.published.at(-1)?.map((e) => e.address)).toEqual([B]);
    expect(relay.by.at(-1)).toBe(OTHER);
  });

  it('a list read for one key is never published under another (sign-in changed mid-read)', async () => {
    const { h, relay, signIn } = rig({ me: ME });
    await h.markWatched(A);
    relay.hold = true;
    const pending = h.markWatched(B);
    await settle();
    signIn('ef'.repeat(32) as NostrPubkey);
    relay.release();
    await expect(pending).rejects.toThrow(/signed-in user changed/);
    expect(relay.by).toEqual([ME]);
    signIn(null);
    await expect(h.markWatched(B)).resolves.toBeUndefined();
    expect(relay.published).toHaveLength(1);
  });

  it("each user's last list is their own base: another key's read never empties it", async () => {
    const { h, relay, signIn } = rig({ me: ME });
    await h.markWatched(A);
    const OTHER = 'ef'.repeat(32) as NostrPubkey;
    signIn(OTHER);
    relay.read = { state: 'ok', entries: [{ address: B, positionSec: 0, at: 1 as UnixSeconds }] };
    await h.entries();
    signIn(ME);
    relay.read = { state: 'none', entries: [] };
    await h.markWatched(addr('video-cccc'));
    expect(relay.published.at(-1)?.map((e) => e.address)).toEqual([addr('video-cccc'), A]);
    expect(relay.by.at(-1)).toBe(ME);
  });

  it('a change waiting its turn is for the user signed in when it was asked for', async () => {
    const { h, relay, signIn } = rig({ me: ME });
    await h.markWatched(A);
    relay.hold = true;
    const first = h.markWatched(B);
    await settle();
    // Asked for as ME; its turn comes after the account changed.
    const second = h.record(A, 30);
    signIn('ef'.repeat(32) as NostrPubkey);
    relay.release();
    await expect(first).rejects.toThrow(/signed-in user changed/);
    await expect(second).rejects.toThrow(/signed-in user changed/);
    expect(relay.by).toEqual([ME]);
  });

  it('a change asked for while signed out goes to this device, whoever signs in before its turn', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'nf-nfx-history-'));
    dirs.push(dir);
    const { h, relay, signIn } = rig({ me: ME, dir });
    relay.hold = true;
    const first = h.markWatched(A);
    await settle();
    signIn(null);
    const second = h.markWatched(B);
    signIn(ME);
    relay.release();
    await first;
    await second;
    expect(relay.published.map((p) => p.map((e) => e.address))).toEqual([[A]]);
    const file = JSON.parse(await readFile(join(dir, NFX_HISTORY_FILE), 'utf8')) as {
      items: string[][];
    };
    expect(file.items.map((t) => t[1])).toEqual([B]);
  });

  it('a list read before a change finished does not replace what that change wrote', async () => {
    const { h, relay } = rig({ me: ME });
    await h.markWatched(A);
    // entries() reads [A] and is held; meanwhile a change publishes [B, A].
    relay.hold = true;
    const stale = h.entries();
    await settle();
    const before = relay.read;
    await h.markWatched(B);
    relay.read = before;
    relay.release();
    expect((await stale).map((e) => e.address)).toEqual([A]);
    // The relays answer nothing now: the base is what this run wrote last, B included.
    relay.read = { state: 'none', entries: [] };
    await h.markWatched(addr('video-cccc'));
    expect(relay.published.at(-1)?.map((e) => e.address)).toEqual([addr('video-cccc'), B, A]);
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
      publish: (_user, entries) => {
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

  it('a failed publish keeps the list it read as the base for the next change', async () => {
    let fail = true;
    let read: nostr.NfxHistoryRead = {
      state: 'ok',
      entries: [{ address: A, positionSec: 0, at: 1 as UnixSeconds }],
    };
    const published: (readonly nostr.NfxHistoryEntry[])[] = [];
    const h = new NfxHistory({
      me: () => Promise.resolve(ME),
      read: () => Promise.resolve(read),
      publish: (_user, entries) => {
        if (fail) return Promise.reject(new Error('relay-down'));
        published.push(entries);
        return Promise.resolve();
      },
      now: () => 5 as UnixSeconds,
      log: silentLogger,
    });
    await expect(h.markWatched(B)).rejects.toThrow('relay-down');
    // The relays then answer nothing: A, read before the failed publish, must not be lost.
    fail = false;
    read = { state: 'none', entries: [] };
    await h.markWatched(B);
    expect(published.map((p) => p.map((e) => e.address))).toEqual([[B, A]]);
  });
});
