/**
 * The IPC gate (design §2 "Rules", §3 row "IPC gate"): everything the renderer sends reaches
 * main through exactly three `ipcMain.handle` channels, and every message passes, in order:
 *
 *   1. the SENDER check — a webContents main created for the app, whose sending frame is the
 *      TOP frame and is at `app://nutflix/` (never a subframe, never another origin);
 *   2. the SHAPE check — L6-0's `isCallMsg` / `isSubMsg` / `isGrantFileMsg` (envelope, method
 *      allowlist = `MethodTable`, per-method argument guards, `LIMITS`);
 *   3. the per-webContents CAPS — `LIMITS.inflightPerWc` calls in flight, `LIMITS.subsPerWc`
 *      live subscriptions, a small grant concurrency cap (`rate-limited` beyond);
 *   4. SE-1 — `studio.upload`'s `FileToken` (and, contracts v16, `studio.probe`'s) is swapped
 *      for `{ path, name, size }` (single use, same webContents, unexpired) or the call is
 *      answered `file-token-invalid`;
 *   5. the confirm gate (`money-gate.ts`, a native dialog in main) — `wallet.melt`,
 *      `seeder.melt`, `nutzap`; an `updateSettings` patch that adds trusted mints, turns an
 *      auto top-up or seeding on (NFX's too), changes the relays or adds a server NFX reaches,
 *      and `seeder.setEnabled(true)`;
 *      `studio.upload` and `studio.probe`, naming the file the token resolved to (security
 *      review F7/F8); and `desktop.signer.signOut` (ADR 0013).
 *
 * `wallet.melt` names only a quote, and a quote names no invoice. So main writes down which invoice
 * each quote was made for as the host answers `wallet.meltQuote`, asks about that one, and sends
 * the host the quote as it was then: a page cannot have the user confirm one invoice and pay
 * another. A quote main did not see made is refused (`not-found`) unasked.
 *
 * Settings changes (`updateSettings`, `seeder.setEnabled`) take one TURN at a time, across every
 * webContents (2026-12 review): each is judged against the host's settings as they are at its
 * turn — read then, through the host, never a copy an earlier reply left — so a change still in
 * flight can never stand in for the baseline. Round 2: a change that needs a question leaves the
 * turn while the user is asked, and is judged again in a new turn once confirmed, so an open
 * dialog never holds up a switch-off elsewhere; a posted change holds the turn until the host
 * answers it, or for `SETTINGS_ANSWER_MS` — past that the turn moves on, and every later change is
 * judged as if the settings could not be read until it is answered.
 *
 * Only then is a `HostIn` posted to the host `utilityProcess`, which re-validates it. Handlers
 * never throw across `ipcMain.handle`: every path resolves a `ReplyMsg` (L6-0 rule). Calls go to
 * the host under ids of main's own, each used once (round 2), and the page gets the reply under
 * its own id: a reply settles only the call it answers, never a later page's call that reuses an
 * id — so neither a page's answer nor a settings turn can be ended by one left over from a page
 * that went away. Events are delivered only for subscriptions this gate acknowledged for that
 * webContents.
 *
 * Electron-free (structural types) so the tests drive fake senders and a fake host.
 */
import type {
  AnyCallMsg,
  CallMsg,
  EventMsg,
  HostIn,
  HostOut,
  MethodTable,
  ReplyMsg,
  WireError,
} from '../ipc/protocol.js';
import { CHANNEL, EXCLUDED_METHODS, IPC_V, LIMITS } from '../ipc/protocol.js';
import { isCallMsg, isGrantFileMsg, isMeltQuote, isMsgId, isSubMsg } from '../ipc/guards.js';
import { wireError } from '../ipc/errors.js';
import type { FileTokenRegistry } from './file-tokens.js';
import type { Logger } from './log.js';
import { silentLogger } from './log.js';
import type { ConfirmRequest, GateDecision, MoneyGate, MoneyRequest } from './money-gate.js';
import { describe as judge, isMoneyMethod } from './money-gate.js';
import { isAppUrl } from './schemes.js';

/** Grants in flight per webContents (each costs an `lstat`). */
export const GRANTS_INFLIGHT_PER_WC = 4;

/** Melt quotes remembered at once; the oldest is forgotten first. */
export const MAX_MELT_QUOTES = 256;

type MeltQuoteValue = MethodTable['wallet.meltQuote'][1];

/** Quote ids are each mint's own, so a quote is known by both. */
function quoteKey(q: MeltQuoteValue): string {
  return JSON.stringify([q.mint, q.quoteId]);
}

export interface GateFrame {
  readonly url: string;
  /** `null` for the top frame (`WebFrameMain.parent`). */
  readonly parent: unknown;
}

export interface GateWebContents {
  readonly id: number;
  isDestroyed(): boolean;
  send(channel: string, msg: EventMsg): void;
}

/** The part of `IpcMainInvokeEvent` the gate reads. */
export interface GateEvent {
  readonly sender: GateWebContents;
  readonly senderFrame: GateFrame | null;
}

export interface IpcGateDeps {
  /** Posts to the host; `false` when the host is not running. */
  post(msg: HostIn): boolean;
  readonly tokens: FileTokenRegistry;
  readonly moneyGate: MoneyGate;
  /** True for webContents main created to show the app (the window). */
  isAppWebContents(id: number): boolean;
  readonly log?: Logger;
  /** `SETTINGS_ANSWER_MS` unless given (tests). */
  readonly settingsAnswerMs?: number;
}

interface WcState {
  readonly wc: GateWebContents;
  /** Calls in flight: id → resolver (money gate / file swap / host). */
  readonly calls: Map<number, (r: ReplyMsg) => void>;
  /** Subscriptions acknowledged by the host. */
  readonly subs: Set<number>;
  /** `sub`/`unsub` awaiting the host's ack: subId → resolver. */
  readonly acks: Map<number, (r: ReplyMsg) => void>;
  grants: number;
}

type SettingsValue = MethodTable['settings'][1];
type SettingsCall = Extract<AnyCallMsg, { method: 'updateSettings' | 'seeder.setEnabled' }>;

/** The highest call id (`isMsgId`); main's own ids count up to it, then from 1 again. */
const MAX_CALL_ID = 0x7fffffff;

/**
 * How long a posted settings change holds the turn waiting for the host's answer (round 2 of the
 * 2026-12 review). The host answers within its worker calls' own bounds; this only keeps a stuck
 * one from holding up a switch-off.
 */
export const SETTINGS_ANSWER_MS = 10_000;

/** How many questions one settings change may take while the settings keep moving under it. */
export const SETTINGS_ASK_ROUNDS = 3;

/**
 * Review round 5 (pear #196): whether `d` asks for exactly what the user just confirmed. Judged by
 * the decision's key, built from the full values (`describeSettingsPatch`), never by the dialog's
 * text, which clips URLs: two servers that differ only past the clip read the same. A question
 * without a key is never taken as confirmed.
 */
function sameConsent(key: string | undefined, confirmed: string | undefined): boolean {
  return key !== undefined && key === confirmed;
}

function fail(id: number, error: WireError): ReplyMsg {
  return { v: IPC_V, id, ok: false, error };
}

/** The id to answer with before the message is known to be well formed. */
function idOf(raw: unknown, key: 'id' | 'subId'): number {
  if (typeof raw !== 'object' || raw === null) return 0;
  try {
    const v = (raw as Record<string, unknown>)[key];
    return isMsgId(v) ? v : 0;
  } catch {
    return 0;
  }
}

export class IpcGate {
  private readonly states = new Map<number, WcState>();
  private readonly log: Logger;
  /** The settings turn: the last settings step queued (see the module comment). */
  private settingsTurn: Promise<unknown> = Promise.resolve();
  /** The next id main posts a call under. */
  private nextOwnId = 1;
  /**
   * Every call posted to the host and not answered yet, by the id main posted it under (round 2
   * of the 2026-12 review): the webContents it was posted for, and what takes its answer (`null`:
   * never posted, or the host went down). Answered even when the page went away meanwhile.
   */
  private readonly own = new Map<
    number,
    { readonly wc: number; readonly done: (r: ReplyMsg | null) => void }
  >();
  /** Settings changes posted, still unanswered past `SETTINGS_ANSWER_MS`, by own id. */
  private readonly overdue = new Set<number>();
  /**
   * Which invoice each melt quote pays (see the module comment), oldest first. It outlives the page
   * that asked: a quote made before a reload can still be paid after it.
   */
  private readonly meltQuotes = new Map<
    string,
    { readonly quote: MeltQuoteValue; readonly invoice: string }
  >();

  constructor(private readonly deps: IpcGateDeps) {
    this.log = deps.log ?? silentLogger;
  }

  // ---- renderer → main ------------------------------------------------------------------

  /** `ipcMain.handle(CHANNEL.call)`. */
  async call(e: GateEvent, raw: unknown): Promise<ReplyMsg> {
    const id = idOf(raw, 'id');
    try {
      const st = this.sender(e);
      if (st === undefined) return this.refuse(id, 'forbidden', 'sender is not the app window');
      if (!isCallMsg(raw)) return this.refuse(id, 'invalid-argument', 'malformed call');
      const msg: AnyCallMsg = raw;
      if (Object.prototype.hasOwnProperty.call(EXCLUDED_METHODS, msg.method)) {
        return this.refuse(id, 'forbidden', 'method is not available to the renderer');
      }
      if (st.calls.has(msg.id)) return this.refuse(id, 'invalid-argument', 'duplicate call id');
      if (st.calls.size >= LIMITS.inflightPerWc) {
        return this.refuse(id, 'rate-limited', 'too many calls in flight');
      }
      return await new Promise<ReplyMsg>((resolve) => {
        st.calls.set(msg.id, resolve);
        void this.relay(st, msg).catch(() => {
          this.settle(st, msg.id, fail(msg.id, wireError('internal', 'relay failed')));
        });
      });
    } catch {
      return fail(id, wireError('internal', 'gate failure'));
    }
  }

  /** `ipcMain.handle(CHANNEL.sub)`: subscribe / unsubscribe; the reply's `id` is the subId. */
  async sub(e: GateEvent, raw: unknown): Promise<ReplyMsg> {
    const id = idOf(raw, 'subId');
    try {
      const st = this.sender(e);
      if (st === undefined) return this.refuse(id, 'forbidden', 'sender is not the app window');
      if (!isSubMsg(raw)) return this.refuse(id, 'invalid-argument', 'malformed subscription');
      const subId = raw.subId;
      if (raw.op === 'sub') {
        if (st.subs.has(subId) || st.acks.has(subId)) {
          return this.refuse(id, 'invalid-argument', 'duplicate subscription id');
        }
        if (st.subs.size + st.acks.size >= LIMITS.subsPerWc) {
          return this.refuse(id, 'rate-limited', 'too many subscriptions');
        }
      } else {
        if (st.acks.has(subId)) return this.refuse(id, 'invalid-argument', 'subscription busy');
        // Stop delivering at once; unknown ids are acknowledged locally (idempotent).
        if (!st.subs.delete(subId)) return { v: IPC_V, id: subId, ok: true, result: undefined };
      }
      const reply = await new Promise<ReplyMsg>((resolve) => {
        st.acks.set(subId, resolve);
        if (!this.deps.post({ kind: 'sub', wc: st.wc.id, msg: raw })) {
          this.settleAck(
            st,
            subId,
            fail(subId, wireError('backend-down', 'the app backend is not running')),
          );
        }
      });
      if (raw.op === 'sub' && reply.ok) st.subs.add(subId);
      return reply;
    } catch {
      return fail(id, wireError('internal', 'gate failure'));
    }
  }

  /** `ipcMain.handle(CHANNEL.grant)`: SE-1 — a path from `webUtils.getPathForFile` → token. */
  async grant(e: GateEvent, raw: unknown): Promise<ReplyMsg> {
    try {
      const st = this.sender(e);
      if (st === undefined) return this.refuse(0, 'forbidden', 'sender is not the app window');
      if (!isGrantFileMsg(raw)) return this.refuse(0, 'invalid-argument', 'malformed grant');
      if (st.grants >= GRANTS_INFLIGHT_PER_WC) {
        return this.refuse(0, 'rate-limited', 'too many file grants in flight');
      }
      st.grants++;
      try {
        const r = await this.deps.tokens.grant(st.wc.id, raw.path);
        if (!r.ok) {
          this.log('warn', 'gate.refused', { code: r.error.code, grant: true });
          return fail(0, r.error);
        }
        return { v: IPC_V, id: 0, ok: true, result: r.token };
      } finally {
        st.grants--;
      }
    } catch {
      return fail(0, wireError('internal', 'gate failure'));
    }
  }

  // ---- host → main -----------------------------------------------------------------------

  /** A `HostOut` of kind reply / sub-reply / event (already `isHostOut`-checked by main). */
  fromHost(out: HostOut): void {
    if (out.kind !== 'reply' && out.kind !== 'sub-reply' && out.kind !== 'event') return;
    if (out.kind === 'reply') {
      // Round 2 of the 2026-12 review: every call went to the host under an id of main's own,
      // used once, so a reply settles only the very call it answers — never a later page's call
      // that happens to reuse the id of one left unanswered by a page that went away.
      const op = this.own.get(out.msg.id);
      if (op?.wc === out.wc) {
        this.own.delete(out.msg.id);
        op.done(out.msg);
      }
      return;
    }
    const st = this.states.get(out.wc);
    if (st === undefined) return;
    if (out.kind === 'sub-reply') this.settleAck(st, out.msg.id, out.msg);
    else {
      const ev = out.msg;
      if (!st.subs.has(ev.subId) && !st.acks.has(ev.subId)) return;
      if (st.wc.isDestroyed()) return;
      try {
        st.wc.send(CHANNEL.event, ev);
      } catch {
        // The renderer is going away; `webContentsGone` follows.
      }
    }
  }

  /**
   * The webContents was destroyed, or its page is being replaced (reload/crash): its
   * subscriptions and file tokens die, the host closes its sessions (`wc-gone`).
   */
  webContentsGone(wc: number): void {
    this.deps.tokens.dropWebContents(wc);
    const st = this.states.get(wc);
    if (st === undefined) return;
    this.states.delete(wc);
    const gone = wireError('session-closed', 'the page went away');
    for (const [id, r] of st.calls) r(fail(id, gone));
    for (const [id, r] of st.acks) r(fail(id, gone));
    // Cleared, so a relay still waiting on the money gate never posts for a gone page.
    st.calls.clear();
    st.acks.clear();
    st.subs.clear();
    this.deps.post({ kind: 'wc-gone', wc });
  }

  /** The host exited: every call in flight fails, every subscription is gone. */
  hostDown(): void {
    const down = wireError('backend-down', 'the app backend stopped');
    // A new host reads its settings afresh: what it reads is the baseline again.
    const ops = [...this.own.values()];
    this.own.clear();
    this.overdue.clear();
    for (const op of ops) op.done(null);
    for (const st of this.states.values()) {
      for (const [id, r] of st.calls) r(fail(id, down));
      for (const [id, r] of st.acks) r(fail(id, down));
      st.calls.clear();
      st.acks.clear();
      st.subs.clear();
    }
  }

  /** Counts for tests and the e2e hook. */
  stats(wc: number): { calls: number; subs: number } {
    const st = this.states.get(wc);
    return { calls: st?.calls.size ?? 0, subs: st?.subs.size ?? 0 };
  }

  // ---- internals ---------------------------------------------------------------------------

  /** The sender check. `undefined` = refuse. Creates the webContents' state on first use. */
  private sender(e: GateEvent): WcState | undefined {
    const wc = e.sender;
    const frame = e.senderFrame;
    if (frame?.parent !== null) return undefined;
    if (!isAppUrl(frame.url)) return undefined;
    if (!this.deps.isAppWebContents(wc.id) || wc.isDestroyed()) return undefined;
    let st = this.states.get(wc.id);
    if (st === undefined) {
      st = {
        wc,
        calls: new Map(),
        subs: new Set(),
        acks: new Map(),
        grants: 0,
      };
      this.states.set(wc.id, st);
    }
    return st;
  }

  private refuse(id: number, code: WireError['code'], detail: string): ReplyMsg {
    this.log('warn', 'gate.refused', { code });
    return fail(id, wireError(code, detail));
  }

  private async relay(st: WcState, msg: AnyCallMsg): Promise<void> {
    if (msg.method === 'updateSettings' || msg.method === 'seeder.setEnabled') {
      await this.relaySettings(st, msg);
      return;
    }
    let file: { path: string; name: string; size: number } | undefined;
    // Contracts v16: `studio.probe` names its file by a token too (its own, single use).
    if (msg.method === 'studio.upload' || msg.method === 'studio.probe') {
      const token = msg.method === 'studio.upload' ? msg.args[0].file : msg.args[0];
      file = this.deps.tokens.consume(st.wc.id, token);
      if (file === undefined) {
        this.log('warn', 'gate.refused', { code: 'file-token-invalid' });
        this.settle(
          st,
          msg.id,
          fail(msg.id, wireError('file-token-invalid', 'unknown, used or expired file token')),
        );
        return;
      }
    }
    let call = msg;
    let question: ConfirmRequest | undefined;
    // F7, widened (2026-12): a probe runs ffprobe on the file — as with an upload, main asks
    // first, naming the file main resolved from the token.
    if (file !== undefined && (msg.method === 'studio.upload' || msg.method === 'studio.probe'))
      question = {
        wc: st.wc.id,
        method: msg.method,
        file: { name: file.name, size: file.size },
      };
    else if (msg.method === 'wallet.melt') {
      const known = this.meltQuotes.get(quoteKey(msg.args[0]));
      if (known === undefined) {
        this.log('warn', 'gate.refused', { code: 'not-found' });
        const error = wireError('not-found', 'this quote is not known any more: ask for a new one');
        this.settle(st, msg.id, fail(msg.id, error));
        return;
      }
      call = { ...msg, args: [known.quote] };
      question = { wc: st.wc.id, method: msg.method, args: call.args, invoice: known.invoice };
    } else if (isMoneyMethod(msg.method))
      question = { wc: st.wc.id, method: msg.method, args: msg.args } as MoneyRequest;
    else if (msg.method === 'desktop.signer.signOut')
      question = { wc: st.wc.id, method: 'desktop.signer.signOut' };
    if (question !== undefined) {
      const ok = await this.deps.moneyGate.confirm(question).catch(() => false);
      if (!ok) {
        this.settle(st, msg.id, fail(msg.id, wireError('forbidden', 'not confirmed')));
        return;
      }
    }
    if (!st.calls.has(msg.id)) return; // the page went away meanwhile
    const r = await this.postOwn(st.wc.id, call, file).answer;
    if (msg.method === 'wallet.meltQuote' && r?.ok === true) this.rememberQuote(msg.args, r.result);
    this.settle(
      st,
      msg.id,
      r ?? fail(msg.id, wireError('backend-down', 'the app backend is not running')),
    );
  }

  /** The host made a melt quote for `invoice` at `mint`: what `wallet.melt` may pay later. */
  private rememberQuote([mint, invoice]: MethodTable['wallet.meltQuote'][0], quote: unknown): void {
    if (!isMeltQuote(quote) || quote.mint !== mint) return;
    const key = quoteKey(quote);
    this.meltQuotes.delete(key);
    this.meltQuotes.set(key, { quote, invoice });
    for (const oldest of this.meltQuotes.keys()) {
      if (this.meltQuotes.size <= MAX_MELT_QUOTES) break;
      this.meltQuotes.delete(oldest);
    }
  }

  /** Runs `f` in the settings turn: after every settings step queued before it has ended. */
  private inSettingsTurn<T>(f: () => Promise<T>): Promise<T> {
    const run = this.settingsTurn.then(f);
    this.settingsTurn = run.catch(() => undefined);
    return run;
  }

  /**
   * A settings change (round 2 of the 2026-12 review). In the settings turn the host's current
   * settings are read and the change is judged against them: one that widens nothing is posted at
   * once; one that needs a question leaves the turn while the user is asked, then comes back for
   * a new turn and is judged again against the settings as they are THEN — posted if it now needs
   * no question, or asks for exactly what the user just confirmed (the same key, round 5); asked
   * again otherwise, at most `SETTINGS_ASK_ROUNDS` times in all.
   */
  private async relaySettings(st: WcState, msg: SettingsCall): Promise<void> {
    let confirmed: string | undefined;
    for (let asked = 0; ; asked += 1) {
      const prior = confirmed;
      const ask = await this.inSettingsTurn(() => this.settingsStep(st, msg, prior));
      if (ask === undefined) return;
      if (asked >= SETTINGS_ASK_ROUNDS) {
        const moved = wireError('forbidden', 'the settings kept changing');
        this.settle(st, msg.id, fail(msg.id, moved));
        return;
      }
      const ok = await this.deps.moneyGate.confirm(ask.question).catch(() => false);
      if (!ok) {
        this.settle(st, msg.id, fail(msg.id, wireError('forbidden', 'not confirmed')));
        return;
      }
      confirmed = ask.key;
    }
  }

  /**
   * One turn of `relaySettings`: what to ask the user, or `undefined` once the change is posted
   * (and answered, or overdue), refused, or its page went away.
   */
  private async settingsStep(
    st: WcState,
    msg: SettingsCall,
    confirmed: string | undefined,
  ): Promise<{ question: ConfirmRequest; key: string | undefined } | undefined> {
    if (!st.calls.has(msg.id)) return undefined; // the page went away while it waited
    const read = await this.readSettings(st.wc.id);
    if (!st.calls.has(msg.id)) return undefined;
    // A change still unanswered past its time may or may not be in what was just read.
    const known = this.overdue.size > 0 ? undefined : read;
    const question: ConfirmRequest =
      msg.method === 'updateSettings'
        ? { wc: st.wc.id, method: 'updateSettings', args: msg.args, known }
        : { wc: st.wc.id, method: 'seeder.setEnabled', args: msg.args, known };
    let d: GateDecision;
    try {
      d = judge(question);
    } catch {
      d = { kind: 'refuse', reason: 'the change could not be judged' };
    }
    if (d.kind === 'refuse') {
      this.settle(st, msg.id, fail(msg.id, wireError('forbidden', 'not confirmed')));
      return undefined;
    }
    if (d.kind === 'ask' && !sameConsent(d.key, confirmed)) return { question, key: d.key };
    await this.postSettings(st, msg);
    return undefined;
  }

  /**
   * Posts a settings change and waits — holding the turn — until the host answers it, the host
   * goes down, or `SETTINGS_ANSWER_MS` pass; in the last case the change is overdue until its
   * answer comes. The page gets the answer whenever it comes (if it is still there).
   */
  private async postSettings(st: WcState, msg: SettingsCall): Promise<void> {
    const { id, answer } = this.postOwn(st.wc.id, msg);
    const settled = answer.then((r) => {
      this.overdue.delete(id);
      this.settle(
        st,
        msg.id,
        r ?? fail(msg.id, wireError('backend-down', 'the app backend is not running')),
      );
      return false;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => {
        resolve(true);
      }, this.deps.settingsAnswerMs ?? SETTINGS_ANSWER_MS);
    });
    const overdue = await Promise.race([settled, late]);
    clearTimeout(timer);
    if (overdue && this.own.has(id)) {
      this.overdue.add(id);
      this.log('warn', 'gate.settings-overdue');
    }
  }

  /**
   * The host's current settings, read through the host under an id of main's own. `undefined`
   * when they could not be read: the money gate then asks as if nothing were known.
   */
  private async readSettings(wc: number): Promise<SettingsValue | undefined> {
    const read: CallMsg<'settings'> = { v: IPC_V, id: 0, method: 'settings', args: [] };
    const r = await this.postOwn(wc, read).answer;
    return r?.ok === true ? (r.result as SettingsValue) : undefined;
  }

  /**
   * Posts `msg` (with `file`, SE-1) to the host for webContents `wc` under a fresh id of main's
   * own — never one still waiting — and resolves with the host's answer under `msg`'s own id;
   * `null` when it could not be posted or the host went down.
   */
  private postOwn(
    wc: number,
    msg: AnyCallMsg,
    file?: { path: string; name: string; size: number },
  ): { id: number; answer: Promise<ReplyMsg | null> } {
    const step = (n: number): number => (n >= MAX_CALL_ID ? 1 : n + 1);
    let id = this.nextOwnId;
    while (this.own.has(id)) id = step(id);
    this.nextOwnId = step(id);
    const answer = new Promise<ReplyMsg | null>((done) => {
      this.own.set(id, { wc, done });
    });
    const call = { ...msg, id };
    const posted = this.deps.post(
      file === undefined ? { kind: 'call', wc, msg: call } : { kind: 'call', wc, msg: call, file },
    );
    if (!posted) {
      this.own.get(id)?.done(null);
      this.own.delete(id);
    }
    return { id, answer: answer.then((r) => (r === null ? null : { ...r, id: msg.id })) };
  }

  private settle(st: WcState, id: number, reply: ReplyMsg): void {
    const r = st.calls.get(id);
    if (r === undefined) return;
    st.calls.delete(id);
    r(reply);
  }

  private settleAck(st: WcState, subId: number, reply: ReplyMsg): void {
    const r = st.acks.get(subId);
    if (r === undefined) return;
    st.acks.delete(subId);
    r(reply);
  }
}
