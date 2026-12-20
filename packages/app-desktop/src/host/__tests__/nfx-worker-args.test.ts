/**
 * #89 (contracts v17, v18): what the host tells the worker about WebRTC. `rtc` only while the
 * worker has a helper, NFX and WebRTC are on, and there is a STUN server and a signaling relay;
 * never otherwise.
 */
import type { IrohRelayUrl, NfxSettings, RelayUrl, Settings, StunServer } from '@sovit/core';
import { describe, expect, it } from 'vitest';

import { nfxEndpoints } from '../../ipc/nfx-endpoints.js';
import { nfxMeshRelays, nfxSeeds, nfxWorkerArgs } from '../adapter.js';
import { DEFAULT_NFX_MESH_RELAYS, DEFAULT_SETTINGS } from '../settings/settings.js';

const NFX = { enabled: true, network: 'nfx:testnet:1', scopedRelays: [] } as const;
const with_ = (nfx: NfxSettings): Settings => ({ ...DEFAULT_SETTINGS, nfx });

/** The default list: the network's own server, then two public ones. */
const STUN = ['relay.nutflix.xyz:3478', 'stun.cloudflare.com:3478', 'stun.l.google.com:19302'];

describe('nfxWorkerArgs (#89)', () => {
  it('runs no WebRTC side in a worker without a helper', () => {
    expect(nfxWorkerArgs(DEFAULT_SETTINGS, false)).toEqual({
      enabled: true,
      seed: true,
      irohRelays: ['https://iroh.nutflix.xyz/'],
      rtc: null,
    });
  });

  it('with a helper: on by default at the network’s STUN; off by switch, NFX, no STUN or no signaling relay', () => {
    expect(nfxWorkerArgs(DEFAULT_SETTINGS, true).rtc).toEqual({ stun: STUN });
    // A stored v16 value: absent WebRTC is on, absent STUN and relays are the defaults.
    expect(nfxWorkerArgs(with_(NFX), true)).toEqual({
      enabled: true,
      seed: true,
      irohRelays: [],
      rtc: { stun: STUN },
    });
    const stunServers = ['stun.test:3478', '[2001:db8::1]:19302'] as StunServer[];
    expect(nfxWorkerArgs(with_({ ...NFX, stunServers }), true).rtc).toEqual({
      stun: stunServers,
    });
    expect(nfxWorkerArgs(with_({ ...NFX, webrtc: false }), true).rtc).toBeNull();
    expect(nfxWorkerArgs(with_({ ...NFX, stunServers: [] }), true).rtc).toBeNull();
    // Without a relay to signal on nobody could reach it: no helper process, no STUN asked.
    expect(nfxWorkerArgs(with_({ ...NFX, meshRelays: [] }), true).rtc).toBeNull();
    expect(nfxWorkerArgs(with_({ ...NFX, enabled: false }), true).rtc).toBeNull();
    const { nfx: _gone, ...noNfx } = DEFAULT_SETTINGS;
    expect(nfxWorkerArgs(noNfx as Settings, true)).toEqual({
      enabled: false,
      seed: false,
      irohRelays: [],
      rtc: null,
    });
    const irohRelays = ['https://iroh.test/' as IrohRelayUrl];
    expect(nfxWorkerArgs(with_({ ...NFX, irohRelays }), true).irohRelays).toEqual(irohRelays);
  });

  it('signals on the default list unless the user lists relays', () => {
    expect(DEFAULT_NFX_MESH_RELAYS).toHaveLength(3);
    expect(nfxMeshRelays(with_(NFX))).toEqual(DEFAULT_NFX_MESH_RELAYS);
    expect(nfxMeshRelays(DEFAULT_SETTINGS)).toEqual(DEFAULT_NFX_MESH_RELAYS);
    const meshRelays = ['wss://signal.test' as RelayUrl];
    expect(nfxMeshRelays(with_({ ...NFX, meshRelays }))).toEqual(meshRelays);
    expect(nfxMeshRelays(with_({ ...NFX, meshRelays: [] }))).toEqual([]);
  });

  it('seeds free videos while NFX is on and `seed` is not off, whatever the paid switch (v21)', () => {
    const paidOff = {
      ...DEFAULT_SETTINGS,
      seeding: { ...DEFAULT_SETTINGS.seeding, enabled: false },
    };
    expect(nfxSeeds(paidOff)).toBe(true);
    expect(nfxWorkerArgs(paidOff, false).seed).toBe(true);
    expect(nfxSeeds(with_({ ...NFX, seed: false }))).toBe(false);
    expect(nfxWorkerArgs(with_({ ...NFX, seed: false }), true).seed).toBe(false);
    expect(nfxSeeds(with_({ ...NFX, enabled: false }))).toBe(false);
    expect(nfxSeeds(with_({ ...NFX, seed: true }))).toBe(true);
  });

  it('round 4 (pear #196): main’s consent question reads the servers from the same rules', () => {
    const configs: NfxSettings[] = [
      NFX,
      { ...NFX, enabled: false },
      { ...NFX, webrtc: false },
      { ...NFX, meshRelays: [] },
      { ...NFX, stunServers: [] },
      { ...NFX, meshRelays: ['wss://signal.test' as RelayUrl] },
      {
        ...NFX,
        irohRelays: ['https://iroh.test/' as IrohRelayUrl],
        stunServers: ['stun.test:3478' as StunServer],
      },
      DEFAULT_SETTINGS.nfx!,
    ];
    for (const nfx of configs)
      for (const helper of [true, false]) {
        const args = nfxWorkerArgs(with_(nfx), helper);
        const reach = nfxEndpoints(nfx, helper);
        expect(reach.stunServers).toEqual(args.rtc?.stun ?? []);
        expect(reach.meshRelays).toEqual(args.rtc === null ? [] : nfxMeshRelays(with_(nfx)));
        expect(reach.irohRelays).toEqual(args.enabled ? args.irohRelays : []);
        expect(reach.scopedRelays).toEqual(args.enabled ? nfx.scopedRelays : []);
      }
  });
});
