/**
 * NFX-18 §4 (pear #156): what the worker's plays and NFX-12 listener get from `NfxWatching.dht()`
 * is a view that tells no peer this machine's local addresses: `localConnection: false` on every
 * dial and `shareLocalAddress: false` on every listener, set last so no caller turns them back
 * on. A node bound to 127.0.0.1 (a loopback testnet) keeps hyperdht's defaults, which leak nothing.
 */
import type DHT from 'hyperdht';
import { describe, expect, it } from 'vitest';

import { NfxWatching, type NfxWatchingDeps } from '../nfx/watching.js';

const PK = new Uint8Array(32).fill(7);
const KP = { publicKey: PK, secretKey: new Uint8Array(64) };

function fakeNode(host: string | null): {
  node: DHT;
  dials: Record<string, unknown>[];
  servers: Record<string, unknown>[];
} {
  const dials: Record<string, unknown>[] = [];
  const servers: Record<string, unknown>[] = [];
  const node = {
    address: () => (host === null ? null : { host, port: 49737 }),
    bind: () => Promise.resolve(),
    connect: (_pk: Uint8Array, opts: Record<string, unknown> = {}) => {
      dials.push(opts);
      return {};
    },
    createServer: (opts: Record<string, unknown>) => {
      servers.push(opts);
      return { publicKey: PK, listen: () => Promise.resolve(), close: () => Promise.resolve() };
    },
  };
  return { node: node as unknown as DHT, dials, servers };
}

const watching = (node: DHT): NfxWatching =>
  new NfxWatching({ swarmDht: () => node, bootstrap: null } as unknown as NfxWatchingDeps);

describe('NfxWatching.dht(): no local addresses to peers (NFX-18 §4)', () => {
  it('hides them on a node bound to every interface, in dials and listeners, whatever the caller asks', async () => {
    const f = fakeNode('0.0.0.0');
    const w = watching(f.node);
    const view = await w.dht();
    view.connect(PK, { keyPair: KP, localConnection: true } as never);
    const server = view.createServer({ shareLocalAddress: true } as never, () => undefined);
    await server.listen(KP);
    expect(f.dials[0]?.['localConnection']).toBe(false);
    expect(f.servers[0]?.['shareLocalAddress']).toBe(false);
    // One view per node.
    expect(await w.dht()).toBe(view);
  });

  it('hides them before the node is bound (its address unknown)', async () => {
    const f = fakeNode(null);
    (await watching(f.node).dht()).connect(PK, { keyPair: KP });
    expect(f.dials[0]?.['localConnection']).toBe(false);
  });

  it('keeps the defaults on a node bound to 127.0.0.1', async () => {
    const f = fakeNode('127.0.0.1');
    const view = await watching(f.node).dht();
    view.connect(PK, { keyPair: KP });
    await view.createServer({}, () => undefined).listen(KP);
    expect(f.dials[0]?.['localConnection']).toBeUndefined();
    expect(f.servers[0]?.['shareLocalAddress']).toBeUndefined();
  });
});
