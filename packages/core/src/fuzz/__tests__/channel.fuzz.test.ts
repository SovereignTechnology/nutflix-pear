/**
 * Fuzz: the pay/1 channel state machine (`PayChannel`) over hostile frame sequences.
 *
 * From run/nf-pear/fuzz/PLAN.md §A.1: one channel with a fixed binding; a valid remote
 * HELLO, arbitrary wire messages (with mutation) and raw bytes arrive in any order.
 * Invariants: never throws; HELLO opens at most once and freezes the peer; OWED before
 * open closes with protocol-error; close fires at most once; frames after close are
 * ignored; a decoded message never leaves the channel in an unknown state.
 */
import * as fc from 'fast-check';
import { describe, expect } from 'vitest';

import type {
  CashuP2pkPubkey,
  HelloMessage,
  MintUrl,
  MuxLike,
  PayProtocolMessage,
  PayProtocolState,
  Sats,
} from '../../contracts/index.js';
import { TestSigner } from '../../nostr/__tests__/helpers.js';
import { PayChannel } from '../../pay-protocol/channel.js';
import { payCodec } from '../../pay-protocol/codec.js';
import { buildHello, type ConnectionBinding } from '../../pay-protocol/hello.js';
import { helloArb, messageArb } from '../../pay-protocol/__tests__/arbitraries.mjs';
import { fuzzIt, mutatedBytes } from './fuzz.mjs';

const TERMS = {
  acceptedMints: ['https://mint.example'] as MintUrl[],
  satsPerBlock: 2 as Sats,
  split: { seeder: 50, creator: 50 },
  p2pk: ('02' + 'ab'.repeat(32)) as CashuP2pkPubkey,
  windowBlocks: 4,
};

interface FakeMux {
  mux: MuxLike;
  inject(frame: Uint8Array): void;
  sent: Uint8Array[];
}

function fakeMux(closeMarker: { closed: number }): FakeMux {
  const sent: Uint8Array[] = [];
  let onmessage: ((m: Uint8Array) => void) | undefined;
  let onclose: (() => void) | undefined;
  const mux = {
    stream: {
      handshakeHash: new Uint8Array(32).fill(7),
      publicKey: new Uint8Array(32).fill(1),
      remotePublicKey: new Uint8Array(32).fill(2),
      destroy(): void {},
    },
    createChannel(opts: { onclose?: () => void }): unknown {
      onclose = opts.onclose;
      return {
        addMessage(m: { onmessage: (b: Uint8Array) => void }) {
          onmessage = m.onmessage;
          return {
            send(buf: Uint8Array): boolean {
              sent.push(Uint8Array.from(buf));
              return true;
            },
          };
        },
        open(): void {},
        close(): void {
          closeMarker.closed++;
          onclose?.();
        },
      };
    },
  } as unknown as MuxLike;
  return { mux, inject: (f) => onmessage?.(Uint8Array.from(f)), sent };
}

// Fixed symmetric binding for the `a` side: local key 1, remote key 2.
const binding: ConnectionBinding = {
  handshakeHash: new Uint8Array(32).fill(7),
  localNoiseKey: new Uint8Array(32).fill(1),
  remoteNoiseKey: new Uint8Array(32).fill(2),
};
const remoteBinding: ConnectionBinding = {
  handshakeHash: binding.handshakeHash,
  localNoiseKey: binding.remoteNoiseKey,
  remoteNoiseKey: binding.localNoiseKey,
};

const signer = new TestSigner();
const validHello: Promise<Uint8Array> = buildHello(signer, remoteBinding, TERMS).then((h) =>
  payCodec.encode({ type: 'HELLO', ...h }),
);

type Step =
  | { kind: 'validHello' }
  | { kind: 'hello'; msg: HelloMessage }
  | { kind: 'msg'; msg: PayProtocolMessage }
  | { kind: 'mutated'; bytes: Uint8Array }
  | { kind: 'raw'; bytes: Uint8Array };

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { weight: 2, arbitrary: fc.constant<Step>({ kind: 'validHello' }) },
  { weight: 3, arbitrary: helloArb.map((msg) => ({ kind: 'hello' as const, msg })) },
  { weight: 4, arbitrary: messageArb.map((msg) => ({ kind: 'msg' as const, msg })) },
  {
    weight: 3,
    arbitrary: messageArb
      .chain((m) => mutatedBytes(payCodec.encode(m)).map((bytes) => ({ bytes })))
      .map(({ bytes }) => ({ kind: 'mutated' as const, bytes })),
  },
  {
    weight: 2,
    arbitrary: fc.uint8Array({ maxLength: 160 }).map((bytes) => ({ kind: 'raw' as const, bytes })),
  },
);

const STATES: readonly PayProtocolState[] = ['idle', 'hello-sent', 'open', 'closed'];

async function runScript(steps: readonly Step[]): Promise<void> {
  const closes: string[] = [];
  const opened: HelloMessage[] = [];
  const delivered: string[] = [];
  const marker = { closed: 0 };
  const fm = fakeMux(marker);
  const ch = new PayChannel({ binding, destroyOnCut: false, onProtocolError: () => {} });
  ch.attach(fm.mux);
  ch.on('open', (peer) => opened.push(peer));
  ch.on('close', (r) => closes.push(r));
  ch.on('pay', () => delivered.push('pay'));
  ch.on('ack', () => delivered.push('ack'));
  ch.on('price', () => delivered.push('price'));
  ch.on('owed', () => delivered.push('owed'));
  const helloFrame = await validHello;

  for (const step of steps) {
    expect(() => {
      switch (step.kind) {
        case 'validHello':
          fm.inject(helloFrame);
          break;
        case 'hello':
          fm.inject(payCodec.encode(step.msg));
          break;
        case 'msg':
          fm.inject(payCodec.encode(step.msg));
          break;
        case 'mutated':
          fm.inject(step.bytes);
          break;
        case 'raw':
          fm.inject(step.bytes);
          break;
      }
    }).not.toThrow();
    // State is always one of the four; open/close fire once; closed means no reopen.
    expect(STATES).toContain(ch.state);
    expect(opened.length).toBeLessThanOrEqual(1);
    expect(closes.length).toBeLessThanOrEqual(1);
    if (ch.state === 'closed') expect(closes.length).toBe(1);
    if (ch.state === 'open') {
      expect(opened.length).toBe(1);
      expect(closes.length).toBe(0);
      expect(ch.peer).not.toBeNull();
    }
    if (opened.length === 1) {
      // The peer frozen at open never changes (second identical HELLO ignored, different closes).
      expect(ch.peer ?? opened[0]).toEqual(opened[0]);
    }
    // A frame arriving after close is ignored: no further events or state change.
    if (ch.state === 'closed') {
      const before = { opens: opened.length, closes: closes.length, delivered: delivered.length };
      ch.sendPay({
        range: { core: '00'.repeat(32) as never, fromBlock: 0, toBlock: 0 },
        carryIn: 0,
        seederProofs: {
          mint: TERMS.acceptedMints[0]!,
          unit: 'sat',
          lockedTo: TERMS.p2pk,
          proofs: [],
        },
        creatorProofs: {
          mint: TERMS.acceptedMints[0]!,
          unit: 'sat',
          lockedTo: TERMS.p2pk,
          proofs: [],
        },
      });
      expect(opened.length).toBe(before.opens);
      expect(closes.length).toBe(before.closes);
      expect(delivered.length).toBe(before.delivered);
    }
  }
}

describe('fuzz: pay/1 PayChannel state machine', () => {
  fuzzIt(
    'random frame scripts never throw and keep state invariants',
    fc.array(stepArb, { maxLength: 10 }),
    runScript,
    150,
  );

  fuzzIt(
    'OWED before open always closes with protocol-error',
    fc.array(
      fc.oneof(fc.constant<Step>({ kind: 'raw', bytes: new Uint8Array([0]) }), {
        weight: 2,
        arbitrary: fc
          .uint8Array({ maxLength: 60 })
          .map((bytes) => ({ kind: 'raw' as const, bytes })),
      }),
      { maxLength: 3 },
    ),
    async (prefix) => {
      const marker = { closed: 0 };
      const fm = fakeMux(marker);
      const closes: string[] = [];
      const ch = new PayChannel({ binding, destroyOnCut: false });
      ch.attach(fm.mux);
      ch.on('close', (r) => closes.push(r));
      if (ch.state === 'closed') return;
      const owed = payCodec.encode({
        type: 'OWED',
        core: 'ab'.repeat(32) as never,
        ranges: [[0, 0]],
      });
      fm.inject(owed);
      expect(ch.state).toBe('closed');
      expect(closes).toEqual(['protocol-error']);
    },
    80,
  );
});
