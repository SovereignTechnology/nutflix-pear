/**
 * Fuzz: the `pay/1` state machine (`PayChannel`) against a small model of what `channel.ts`
 * promises.
 *
 * One end of a channel sees, in any order: its own HELLO going out, valid HELLOs (the same one
 * again, one with other terms, one naming another pubkey), every well-formed message, damaged
 * frames, raw bytes, a cut, and the other side closing. After every step the state, the peer, the
 * frames sent and all events so far must be the model's: nothing is lost, repeated or delivered
 * after the close.
 */
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import type {
  CashuP2pkPubkey,
  MintUrl,
  MuxLike,
  PayProtocolMessage,
  PayProtocolState,
  Sats,
} from '../../contracts/index.js';
import { TestSigner } from '../../nostr/__tests__/helpers.js';
import { messageArb } from '../../pay-protocol/__tests__/arbitraries.mjs';
import { PayChannel } from '../../pay-protocol/channel.js';
import { payCodec } from '../../pay-protocol/codec.js';
import { buildHello, verifyHello, type ConnectionBinding } from '../../pay-protocol/hello.js';
import { fuzzIt, mutatedBytes } from './fuzz.mjs';

const TERMS = {
  acceptedMints: ['https://mint.example'] as MintUrl[],
  satsPerBlock: 2 as Sats,
  split: { seeder: 50, creator: 50 },
  p2pk: ('02' + 'ab'.repeat(32)) as CashuP2pkPubkey,
  windowBlocks: 4,
};

const bytes = (fill: number): Uint8Array => new Uint8Array(32).fill(fill);
/** The connection as this end sees it, and as the other end does. */
const here: ConnectionBinding = {
  handshakeHash: bytes(7),
  localNoiseKey: bytes(1),
  remoteNoiseKey: bytes(2),
};
const there: ConnectionBinding = { ...here, localNoiseKey: bytes(2), remoteNoiseKey: bytes(1) };

async function helloFrame(signer: TestSigner, terms = TERMS): Promise<Uint8Array> {
  return payCodec.encode({ type: 'HELLO', ...(await buildHello(signer, there, terms)) });
}

const peer = new TestSigner();
const ourHello = await buildHello(new TestSigner(), here, TERMS);
const ours = payCodec.encode({ type: 'HELLO', ...ourHello });
const theirs = await helloFrame(peer);
const dearer = await helloFrame(peer, { ...TERMS, satsPerBlock: 2000 as Sats });
const stranger = await helloFrame(new TestSigner());

/** Our HELLO goes out, we cut, the other side closes, or a frame arrives from it. */
type Step = 'hello' | 'cut' | 'remote close' | Uint8Array;

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { weight: 4, arbitrary: fc.constantFrom<Step>('hello', theirs) },
  { weight: 2, arbitrary: fc.constantFrom<Step>(dearer, stranger) },
  { weight: 6, arbitrary: messageArb.map((m) => payCodec.encode(m)) },
  { weight: 1, arbitrary: mutatedBytes(theirs) },
  { weight: 1, arbitrary: messageArb.chain((m) => mutatedBytes(payCodec.encode(m))) },
  { weight: 1, arbitrary: fc.uint8Array({ maxLength: 160 }) },
  { weight: 1, arbitrary: fc.constantFrom<Step>('cut', 'remote close') },
);

type Event = readonly [name: string, what: unknown];

/** What `channel.ts` promises, without its plumbing. */
class Model {
  state: PayProtocolState = 'idle';
  /** The first valid HELLO: the other side keeps the terms it opened with. */
  first: Uint8Array | null = null;
  readonly events: Event[] = [];
  readonly sent: Uint8Array[] = [];

  take(step: Step): void {
    if (this.state === 'closed') return;
    if (step === 'cut') this.close('window-exceeded');
    else if (step === 'remote close') this.close('remote');
    else if (step !== 'hello') this.receive(step);
    else {
      this.sent.push(ours);
      if (this.state === 'idle') this.state = 'hello-sent';
    }
    if (this.state === 'hello-sent' && this.first !== null) {
      this.state = 'open';
      this.events.push(['open', payCodec.decode(this.first)]);
    }
  }

  private receive(frame: Uint8Array): void {
    const m = payCodec.decode(frame);
    if (m === null || this.refuses(m, frame)) this.close('protocol-error');
    else if (m.type === 'HELLO') this.first ??= frame;
    else this.events.push([m.type.toLowerCase(), m.type === 'PAY' ? m.payload : m]);
  }

  private refuses(m: PayProtocolMessage, frame: Uint8Array): boolean {
    if (m.type === 'OWED') return this.state !== 'open';
    if (m.type !== 'HELLO') return false;
    const changed = this.first !== null && this.first.join() !== frame.join();
    return changed || !verifyHello(m, here).ok;
  }

  private close(reason: string): void {
    this.state = 'closed';
    this.events.push(['close', reason]);
  }
}

/** Plays `steps` on a real channel over an in-memory mux and compares it with the model. */
function play(steps: readonly Step[]): void {
  let deliver: (frame: Uint8Array) => void = () => undefined;
  let closed: () => void = () => undefined;
  const sent: Uint8Array[] = [];
  const mux = {
    createChannel(o: { onclose: () => void }) {
      closed = o.onclose;
      return {
        addMessage(m: { onmessage: (frame: Uint8Array) => void }) {
          deliver = m.onmessage;
          return { send: (frame: Uint8Array) => sent.push(frame) > 0 };
        },
        open: () => undefined,
        // protomux tells the end that closes as well.
        close: o.onclose,
      };
    },
  } as unknown as MuxLike;

  const channel = new PayChannel({ binding: here });
  const events: Event[] = [];
  for (const name of ['open', 'pay', 'ack', 'price', 'owed', 'close'] as const)
    channel.on(name, (what: unknown) => {
      events.push([name, what]);
    });
  channel.attach(mux);

  const model = new Model();
  for (const step of steps) {
    if (step === 'hello') channel.sendHello(ourHello);
    else if (step === 'cut') channel.cut('window-exceeded');
    else if (step === 'remote close') closed();
    else deliver(step);
    model.take(step);
    expect(channel.state).toBe(model.state);
    expect(channel.peer).toEqual(model.first === null ? null : payCodec.decode(model.first));
    expect(sent).toEqual(model.sent);
    expect(events).toEqual(model.events);
  }
}

describe('fuzz: pay/1 PayChannel', () => {
  // Else the scripts below would never open the channel, and neither would the model.
  it('the prepared HELLOs are valid', () => {
    for (const frame of [theirs, dearer, stranger]) {
      const m = payCodec.decode(frame);
      expect(m?.type === 'HELLO' && verifyHello(m, here)).toEqual({ ok: true });
    }
  });

  fuzzIt(
    'keeps its promises whatever arrives, in whatever order',
    fc
      .tuple(
        // Two scripts of three start on an open channel: few random ones get that far.
        fc.constantFrom<Step[]>([], ['hello', theirs], [theirs, 'hello']),
        fc.array(stepArb, { maxLength: 12 }),
      )
      .map(([start, rest]) => [...start, ...rest]),
    play,
    150,
  );
});
