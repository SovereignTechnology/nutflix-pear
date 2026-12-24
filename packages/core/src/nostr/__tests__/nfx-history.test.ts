/**
 * Contracts v21 (ADR 0027): the NFX history, a private NIP-78 event. One entry per address, newest
 * first, capped; only canonical NFX addresses; nothing readable on the relay but the `d` tag; and a
 * list that cannot be decrypted now reads as `unreadable`, so a writer never replaces it.
 */
import { describe, expect, it } from 'vitest';

import type { NfxAddress, UnixSeconds } from '../../contracts/index.js';
import { MAX_NFX_HISTORY, NostrKind } from '../../contracts/index.js';
import {
  MAX_NFX_HISTORY_POSITION_SEC,
  NFX_HISTORY_D,
  canonicalNfxAddress,
  fetchNfxHistory,
  nfxHistoryItems,
  parseNfxHistoryItems,
  publishNfxHistory,
  upsertNfxHistory,
  withoutNfxHistory,
  type NfxHistoryEntry,
} from '../nfx-history.js';
import { cutReads, rig } from './helpers.js';

const author = 'ab'.repeat(32);
const addr = (id: string): NfxAddress => `38504:${author}:nfx:testnet:1:${id}` as NfxAddress;
const A = addr('video-aaaa');
const B = addr('video-bbbb');
const C = addr('video-cccc');
const at = (n: number): UnixSeconds => n as UnixSeconds;
const entry = (address: NfxAddress, positionSec: number, t: number): NfxHistoryEntry => ({
  address,
  positionSec,
  at: at(t),
});

describe('NFX history (ADR 0027)', () => {
  it('takes only canonical NFX manifest addresses', () => {
    expect(canonicalNfxAddress(A)).toBe(A);
    expect(canonicalNfxAddress(`30023:${author}:nfx:testnet:1:video-aaaa`)).toBeNull();
    expect(canonicalNfxAddress(`38504:${'AB'.repeat(32)}:nfx:testnet:1:video-aaaa`)).toBeNull();
    expect(canonicalNfxAddress(`38504:${author}:nfx:testnet:01:video-aaaa`)).toBeNull();
    expect(canonicalNfxAddress(`38504:${author}:nfx:testnet:1:Video-aaaa`)).toBeNull();
    expect(canonicalNfxAddress(42)).toBeNull();
    expect(canonicalNfxAddress(`${A}${'x'.repeat(300)}`)).toBeNull();
  });

  it('parses items newest first, one per address, skipping anything else', () => {
    const got = parseNfxHistoryItems([
      ['nfx', A, '10', '100'],
      ['nfx', B, '20.4', '300'],
      ['nfx', A, '30', '200'],
      ['nfx', 'not-an-address', '1', '1'],
      ['nfx', C, '-1', '1'],
      ['nfx', C, '5', '1.5'],
      ['nfx', C, 'x', '1'],
      ['watched', 'ab'.repeat(32), '1', '1'],
      ['e', A],
      ['nfx', C, String(MAX_NFX_HISTORY_POSITION_SEC * 2), '50'],
    ]);
    expect(got).toEqual([
      entry(B, 20, 300),
      entry(A, 30, 200),
      entry(C, MAX_NFX_HISTORY_POSITION_SEC, 50),
    ]);
  });

  it('upserts, removes and caps at MAX_NFX_HISTORY', () => {
    let list = upsertNfxHistory([], entry(A, 1, 1));
    list = upsertNfxHistory(list, entry(B, 2, 2));
    list = upsertNfxHistory(list, entry(A, 3, 3));
    expect(list).toEqual([entry(A, 3, 3), entry(B, 2, 2)]);
    expect(withoutNfxHistory(list, A)).toEqual([entry(B, 2, 2)]);
    let many: NfxHistoryEntry[] = [];
    for (let i = 0; i < MAX_NFX_HISTORY + 5; i++)
      many = upsertNfxHistory(many, entry(addr(`video-${String(1000 + i)}`), i, i));
    expect(many).toHaveLength(MAX_NFX_HISTORY);
    expect(many[0]?.at).toBe(MAX_NFX_HISTORY + 4);
    // Stored oldest first, read back newest first.
    expect(nfxHistoryItems([entry(A, 3, 3), entry(B, 2, 2)])).toEqual([
      ['nfx', B, '2', '2'],
      ['nfx', A, '3', '3'],
    ]);
  });

  it('round-trips as a private kind-30078 event: nothing but `d` in the clear', async () => {
    const { pool, client, signer } = rig();
    expect(await fetchNfxHistory(client)).toEqual({ state: 'none', entries: [] });
    await publishNfxHistory(client, [entry(A, 3, 3), entry(B, 2, 2)]);
    expect(await fetchNfxHistory(client)).toEqual({
      state: 'ok',
      entries: [entry(A, 3, 3), entry(B, 2, 2)],
      at: expect.any(Number),
    });
    const evs = pool.events().filter((e) => e.kind === NostrKind.AppData);
    expect(evs).toHaveLength(1);
    expect(evs[0]?.tags).toEqual([['d', NFX_HISTORY_D]]);
    expect(evs[0]?.content.includes(author)).toBe(false);
    expect(
      signer.calls
        .filter((c) => c.method === 'nip44Encrypt')
        .every((c) => c.peer === signer.pubkey),
    ).toBe(true);
    // An empty history is an event with no content, read as `ok` and empty.
    await publishNfxHistory(client, []);
    expect(await fetchNfxHistory(client)).toEqual({
      state: 'ok',
      entries: [],
      at: expect.any(Number),
    });
  });

  it('a change is later than the list it replaces, even one dated ahead of this clock', async () => {
    const r = rig();
    // A list from a device whose clock runs ahead (or a change earlier in the same second).
    const ahead = (r.now() + 100) as UnixSeconds;
    await r.client.publish({
      kind: NostrKind.AppData,
      created_at: ahead,
      tags: [['d', NFX_HISTORY_D]],
      content: '',
    });
    const read = await fetchNfxHistory(r.client);
    expect(read).toEqual({ state: 'ok', entries: [], at: ahead });
    expect(await publishNfxHistory(r.client, [entry(A, 3, 3)], read.at)).toBe(ahead + 1);
    expect(await fetchNfxHistory(r.client)).toEqual({
      state: 'ok',
      entries: [entry(A, 3, 3)],
      at: ahead + 1,
    });
    // Nothing to be later than: now.
    const now = r.now();
    expect(await publishNfxHistory(rig({ now }).client, [])).toBe(now);
  });

  it('reads an event it cannot decrypt as `unreadable`, never as an empty list', async () => {
    const r = rig();
    await publishNfxHistory(r.client, [entry(A, 3, 3)]);
    // A newer revision, signed by the owner, whose content its signer cannot decrypt (encrypted
    // to another key, as a signer that changed or a corrupt write would leave it).
    await r.client.publish({
      kind: NostrKind.AppData,
      created_at: r.now(),
      tags: [['d', NFX_HISTORY_D]],
      content: `fake44:${'cd'.repeat(32)}:AAAA`,
    });
    expect(await fetchNfxHistory(r.client)).toEqual({
      state: 'unreadable',
      entries: [],
      at: expect.any(Number),
    });
    // Signed out: nothing to read.
    expect(await fetchNfxHistory(rig({ signer: null }).client)).toEqual({
      state: 'none',
      entries: [],
    });
  });

  it('no relay answered: `unreadable`, never `none`', async () => {
    const r = rig();
    await publishNfxHistory(r.client, [entry(A, 3, 3)]);
    const up = cutReads(r.pool);
    expect(await fetchNfxHistory(r.client)).toEqual({ state: 'unreadable', entries: [] });
    up();
    expect((await fetchNfxHistory(r.client)).state).toBe('ok');
  });
});
