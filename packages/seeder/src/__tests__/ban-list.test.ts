import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { UnixSeconds } from '@sovit/core';

import type { SeederFs } from '../adapters/fs.js';
import { BAN_FILE, BanList } from '../store/ban-list.js';
import { toHex } from '../util/hex.js';
import { adapters, loadedBanList, noiseKey, pubkey, tmpDir } from './helpers.js';

describe('BanList', () => {
  let dir: string;
  let cleanup: () => Promise<void>;
  beforeEach(async () => {
    const t = await tmpDir();
    dir = t.dir;
    cleanup = t.rm;
  });
  afterEach(() => cleanup());

  it('bans on both keys and answers on either', async () => {
    const b = await loadedBanList(dir);
    const pk = pubkey('viewer');
    const nk = noiseKey(1);
    b.ban({ pubkey: pk, noiseKey: nk, reason: 'window-exceeded' });
    expect(b.isPubkeyBanned(pk)).toBe(true);
    expect(b.isNoiseBanned(nk)).toBe(true);
    expect(b.isNoiseBanned(toHex(nk))).toBe(true);
    expect(b.firewall(nk)).toBe(true);
    expect(b.firewall(noiseKey(2))).toBe(false);
    expect(b.entries()).toHaveLength(1);
    expect(b.asBanEntries()[0]).toMatchObject({ pubkey: pk, reason: 'window-exceeded' });
    expect(b.asBanEntries()[0]?.noiseKey).toEqual(nk);
  });

  it('persists to disk and reloads on start, on BOTH keys', async () => {
    const b = await loadedBanList(dir);
    const pk = pubkey('viewer');
    const nk = noiseKey(7);
    b.ban({ pubkey: pk, noiseKey: nk, reason: 'double-spend' });
    b.ban({ noiseKey: noiseKey(8), reason: 'noise-only' });
    b.ban({ pubkey: pubkey('other'), reason: 'pubkey-only' });
    await b.flushed();

    const raw = JSON.parse(await readFile(path.join(dir, BAN_FILE), 'utf8')) as { bans: unknown[] };
    expect(raw.bans).toHaveLength(3);

    const b2 = await loadedBanList(dir);
    expect(b2.isPubkeyBanned(pk)).toBe(true);
    expect(b2.isNoiseBanned(nk)).toBe(true);
    expect(b2.isNoiseBanned(noiseKey(8))).toBe(true);
    expect(b2.isPubkeyBanned(pubkey('other'))).toBe(true);
    expect(b2.isNoiseBanned(noiseKey(9))).toBe(false);
    expect(b2.corruptOnLoad).toBe(false);
  });

  it('unban removes the whole entry via either key and persists', async () => {
    const b = await loadedBanList(dir);
    const pk = pubkey('v');
    const nk = noiseKey(3);
    b.ban({ pubkey: pk, noiseKey: nk, reason: 'x' });
    expect(b.unban({ noiseKey: nk })).toBe(true);
    expect(b.isPubkeyBanned(pk)).toBe(false);
    expect(b.isNoiseBanned(nk)).toBe(false);
    expect(b.unban({ pubkey: pk })).toBe(false);
    await b.flushed();
    const b2 = await loadedBanList(dir);
    expect(b2.entries()).toHaveLength(0);
  });

  it.each([
    ['the account', { pubkey: pubkey('two devices') }],
    ['its first device', { noiseKey: noiseKey(3) }],
    ['its second device', { noiseKey: noiseKey(4) }],
  ])(
    'unban by %s lifts every ban of an account banned on two devices, on disk too',
    async (_what, key) => {
      const b = await loadedBanList(dir);
      const pk = pubkey('two devices');
      for (const n of [3, 4]) b.ban({ pubkey: pk, noiseKey: noiseKey(n), reason: 'x' });
      b.ban({ noiseKey: noiseKey(4), reason: 'the device alone' });
      b.ban({ pubkey: pubkey('other'), noiseKey: noiseKey(5), reason: 'x' });
      expect(b.unban(key)).toBe(true);
      await b.flushed();
      for (const list of [b, await loadedBanList(dir)]) {
        expect(list.isPubkeyBanned(pk)).toBe(false);
        expect([3, 4, 5].map((n) => list.isNoiseBanned(noiseKey(n)))).toEqual([false, false, true]);
        expect(list.entries()).toHaveLength(1);
      }
      expect(b.unban({ pubkey: pk })).toBe(false);
    },
  );

  it('unban frees a device two accounts were banned on; the other account stays banned', async () => {
    const b = await loadedBanList(dir);
    for (const who of ['one', 'two'])
      b.ban({ pubkey: pubkey(who), noiseKey: noiseKey(6), reason: 'x' });
    expect(b.unban({ pubkey: pubkey('one') })).toBe(true);
    await b.flushed();
    for (const list of [b, await loadedBanList(dir)]) {
      expect(list.isPubkeyBanned(pubkey('one'))).toBe(false);
      expect(list.isNoiseBanned(noiseKey(6))).toBe(false);
      expect(list.isPubkeyBanned(pubkey('two'))).toBe(true);
    }
  });

  it('asBanEntries() has one entry for an account banned on two devices: the newest', async () => {
    const b = await loadedBanList(dir);
    b.ban({ pubkey: pubkey('v'), noiseKey: noiseKey(3), reason: 'first' });
    b.ban({ pubkey: pubkey('v'), noiseKey: noiseKey(4), reason: 'second' });
    b.ban({ noiseKey: noiseKey(5), reason: 'no account' });
    expect(b.entries()).toHaveLength(3);
    expect(b.asBanEntries().map((e) => [e.pubkey, e.reason])).toEqual([[pubkey('v'), 'second']]);
  });

  it('unban also finds a device that was banned again since, with another account or alone', async () => {
    const b = await loadedBanList(dir);
    const v = pubkey('v');
    for (const n of [3, 4]) b.ban({ pubkey: v, noiseKey: noiseKey(n), reason: 'x' });
    b.ban({ pubkey: pubkey('other'), noiseKey: noiseKey(3), reason: 'x' });
    b.ban({ noiseKey: noiseKey(3), reason: 'the device alone' });
    await b.flushed();
    const reloaded = await loadedBanList(dir);
    for (const list of [b, reloaded]) {
      expect(list.unban({ pubkey: v })).toBe(true);
      expect([3, 4].map((n) => list.isNoiseBanned(noiseKey(n)))).toEqual([false, false]);
      expect([v, pubkey('other')].map((who) => list.isPubkeyBanned(who))).toEqual([false, true]);
    }
  });

  it.each<[string, readonly (readonly [who: string, device: number])[]]>([
    [
      'two devices',
      [
        ['v', 3],
        ['v', 4],
        ['other', 5],
      ],
    ],
    [
      'two devices and the first again',
      [
        ['v', 3],
        ['v', 4],
        ['v', 3],
        ['other', 5],
      ],
    ],
    [
      'one device, and again after another account',
      [
        ['v', 3],
        ['other', 5],
        ['v', 3],
      ],
    ],
  ])(
    'bans of one second keep their order, also after a restart and an unban: %s',
    async (_what, bans) => {
      const now = (): UnixSeconds => 1_700_000_000 as UnixSeconds;
      const loaded = async (): Promise<BanList> => {
        const list = new BanList({ ...adapters, dataDir: dir, now });
        await list.load();
        return list;
      };
      const b = await loaded();
      bans.forEach(([who, n], i) =>
        b.ban({ pubkey: pubkey(who), noiseKey: noiseKey(n), reason: `ban ${i}` }),
      );
      const last = bans.findLastIndex(([who]) => who === 'v');
      const newest = { reason: `ban ${last}`, noiseKey: noiseKey(bans[last]?.[1] ?? 0) };
      const devices = new Set(bans.map(([, n]) => n));
      expect(b.entries()).toHaveLength(devices.size); // a ban that is repeated replaces the first
      const accounts = b.asBanEntries();
      expect(accounts.find((e) => e.pubkey === pubkey('v'))).toMatchObject(newest);
      await b.flushed();
      const reloaded = await loaded();
      expect(reloaded.entries()).toEqual(b.entries());
      expect(reloaded.asBanEntries()).toEqual(accounts);
      expect(b.unban({ pubkey: pubkey('other') })).toBe(true);
      await b.flushed();
      for (const list of [b, await loaded()]) {
        expect(list.asBanEntries()).toHaveLength(1);
        expect(list.asBanEntries()[0]).toMatchObject(newest);
        for (const n of devices) expect(list.isNoiseBanned(noiseKey(n))).toBe(n !== 5);
      }
    },
  );

  it('close() waits for what was banned before it, and later bans are not written', async () => {
    const b = await loadedBanList(dir);
    b.ban({ pubkey: pubkey('before'), reason: 'x' });
    await b.close();
    expect((await loadedBanList(dir)).entries()).toEqual(b.entries());
    b.ban({ pubkey: pubkey('after'), reason: 'x' });
    await b.flushed();
    expect(b.isPubkeyBanned(pubkey('after'))).toBe(true);
    expect((await loadedBanList(dir)).isPubkeyBanned(pubkey('after'))).toBe(false);
  });

  it('close() also waits for what is banned while it waits', async () => {
    const b = await loadedBanList(dir);
    b.ban({ pubkey: pubkey('before'), reason: 'x' });
    const closing = b.close();
    b.ban({ pubkey: pubkey('meanwhile'), reason: 'x' });
    await closing;
    expect((await loadedBanList(dir)).isPubkeyBanned(pubkey('meanwhile'))).toBe(true);
  });

  it('a write that fails is reported (lastPersistError), and the next one clears it', async () => {
    let fail = true;
    const fs: SeederFs = {
      ...adapters.fs,
      writeFile: (p, data) =>
        fail ? Promise.reject(new Error('disk full')) : adapters.fs.writeFile(p, data),
    };
    const b = new BanList({ ...adapters, fs, dataDir: dir });
    await b.load();
    b.ban({ pubkey: pubkey('first'), reason: 'x' });
    await b.flushed();
    expect(b.lastPersistError?.message).toBe('disk full');
    fail = false;
    b.ban({ pubkey: pubkey('second'), reason: 'x' });
    await b.flushed();
    expect(b.lastPersistError).toBeNull();
    expect((await loadedBanList(dir)).entries()).toEqual(b.entries());
  });

  it('ignores a corrupt file (flagging it) and refuses to mutate before load', async () => {
    await writeFile(path.join(dir, BAN_FILE), '{not json');
    const b = await loadedBanList(dir);
    expect(b.corruptOnLoad).toBe(true);
    expect(b.entries()).toHaveLength(0);

    const fresh = new BanList({ ...adapters, dataDir: dir });
    expect(() => fresh.ban({ pubkey: pubkey('x'), reason: 'r' })).toThrow(/load\(\)/);
  });

  it('rejects entries with malformed keys on load', async () => {
    await writeFile(
      path.join(dir, BAN_FILE),
      JSON.stringify({ version: 1, bans: [{ pubkey: 'zz', noiseKey: null, reason: 'r', at: 1 }] }),
    );
    const b = await loadedBanList(dir);
    expect(b.corruptOnLoad).toBe(true);
  });

  it('requires at least one key', async () => {
    const b = await loadedBanList(dir);
    expect(() => b.ban({ reason: 'r' })).toThrow();
  });
});
