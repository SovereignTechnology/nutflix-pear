/**
 * Contracts v21 (ADR 0027): what the watch page of a free NFX video does for the history.
 *
 * - **A minute played** (counted from the element's `timeupdate`s while it plays; a seek or a
 *   stall counts nothing) and the session is marked watched (`NfxPlaySession.markWatched`): the
 *   video goes into the history and is kept. A minute of the video and a minute of time both:
 *   faster than 1× the first comes sooner, and the worker checks both (the play open a minute, a
 *   minute of media read), so asking at the first would be refused for good.
 * - **The position** is recorded (`library.recordNfxProgress`) when the viewer pauses, at the end,
 *   and when the player goes. Recording updates only a video already in the history (a short
 *   visit to one saves where it got to); a video that is not in it records nothing, so a video
 *   left within a minute leaves nothing. A pause, the end or the player going while
 *   `markWatched` is pending records that position once it answers with a state.
 * - **What the page says** follows the keep (`kept.onChange`, read again with `kept.list`), so a
 *   download that finishes or fails after the minute shows here too.
 * - **Resume**: a position from the history (`startAt`) is applied once the element knows its
 *   duration, unless the viewer already moved past the first seconds, or it is near the end.
 */
import { useEffect, useRef, useState, type RefObject } from 'react';
import type { KeptState, NetworkAdapter, NfxAddress, NfxPlaySession } from '@sovit/core';

/** Seconds played before a free video is marked watched (the maintainer's call, 2026-11-26). */
export const PLAYED_TO_KEEP_SEC = 60;
/** A step larger than this between two `timeupdate`s is a seek, not playing. */
const MAX_TICK_SEC = 2;
/** Resume only from at least this far in, and not within this much of the end. */
const RESUME_MIN_SEC = 10;
const RESUME_END_MARGIN_SEC = 10;
/** After a failed `markWatched`, this many more seconds played before it is asked again. */
const RETRY_AFTER_SEC = 15;

export function useKeepWatched({
  adapter,
  session,
  videoId,
  element,
  startAt,
}: {
  readonly adapter: NetworkAdapter;
  readonly session: NfxPlaySession;
  readonly videoId: NfxAddress;
  readonly element: RefObject<HTMLVideoElement | null>;
  readonly startAt: number | null;
}): KeptState | null {
  const [kept, setKept] = useState<KeptState | null>(null);

  useEffect(() => {
    const el = element.current;
    const mark = session.markWatched?.bind(session);
    if (el === null || mark === undefined) return;
    const record = adapter.library.recordNfxProgress?.bind(adapter.library);
    const keptApi = adapter.kept;
    let alive = true;
    let last: number | null = null;
    /** The rate at the last `timeupdate`: a step may have been played at it. */
    let lastRate = 1;
    /** Seconds of the video played, and seconds of time spent playing them. */
    let played = 0;
    let playedTime = 0;
    let askAt = PLAYED_TO_KEEP_SEC;
    let asking = false;
    /** `markWatched` answered: no second call for this session. */
    let settled = false;
    /** It answered with a state: the video is in the history, so its position is recorded. */
    let marked = false;
    /** The last pause, end or close while `markWatched` was pending: saved once it answers. */
    let pendingAt: number | null = null;
    /** The keep changed while `markWatched` was pending: read it once that answers. */
    let changed = false;
    const saveAt = (t: number): void => {
      if (record !== undefined) void record(videoId, t).catch(() => undefined);
    };
    const save = (): void => {
      if (asking && !marked) pendingAt = el.currentTime;
      else saveAt(el.currentTime);
    };
    /** What this device does with the video now, from `kept.list` (never `markWatched` again). */
    const refresh = (): void => {
      void keptApi?.list().then(
        (all) => {
          if (alive) setKept(all.find((k) => k.video === videoId)?.state ?? null);
        },
        () => undefined,
      );
    };
    const off = keptApi?.onChange((video) => {
      if (video !== videoId) return;
      if (marked) refresh();
      else if (asking) changed = true;
    });
    const onTime = (): void => {
      const t = el.currentTime;
      const nowRate = el.playbackRate > 0 ? el.playbackRate : 1;
      if (last !== null && !el.paused && !el.seeking) {
        const step = t - last;
        // Played at the rate before a change or after it: counted at the faster of the two, so
        // the time is never counted ahead of the clock.
        const rate = Math.max(lastRate, nowRate);
        if (step > 0 && step <= MAX_TICK_SEC * Math.max(1, rate)) {
          played += step;
          playedTime += step / rate;
        }
      }
      last = t;
      lastRate = nowRate;
      if (settled || asking || Math.min(played, playedTime) < askAt) return;
      asking = true;
      mark().then(
        (state) => {
          asking = false;
          settled = true;
          // `null`: the user keeps no history (or NFX is off): nothing is recorded either.
          marked = state !== null;
          if (marked && pendingAt !== null) saveAt(pendingAt);
          pendingAt = null;
          if (alive) {
            setKept(state);
            if (marked && changed) refresh();
          }
        },
        () => {
          asking = false;
          askAt = Math.min(played, playedTime) + RETRY_AFTER_SEC;
        },
      );
    };
    const onSeeking = (): void => {
      last = null;
    };
    el.addEventListener('timeupdate', onTime);
    el.addEventListener('seeking', onSeeking);
    el.addEventListener('pause', save);
    el.addEventListener('ended', save);
    return () => {
      alive = false;
      save();
      off?.();
      el.removeEventListener('timeupdate', onTime);
      el.removeEventListener('seeking', onSeeking);
      el.removeEventListener('pause', save);
      el.removeEventListener('ended', save);
    };
  }, [adapter, session, videoId, element]);

  // Resume once, whenever the position arrives (before or after the element's metadata).
  const resumed = useRef(false);
  useEffect(() => {
    const el = element.current;
    if (el === null || startAt === null || resumed.current) return;
    const apply = (): void => {
      if (resumed.current) return;
      resumed.current = true;
      const d = el.duration;
      if (el.currentTime > 5 || startAt < RESUME_MIN_SEC) return;
      if (Number.isFinite(d) && startAt > d - RESUME_END_MARGIN_SEC) return;
      el.currentTime = startAt;
    };
    if (el.readyState >= 1) {
      apply();
      return;
    }
    el.addEventListener('loadedmetadata', apply, { once: true });
    return () => {
      el.removeEventListener('loadedmetadata', apply);
    };
  }, [element, startAt]);

  return kept;
}
