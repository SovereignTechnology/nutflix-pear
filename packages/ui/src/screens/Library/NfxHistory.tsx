/**
 * Contracts v21 (ADR 0027): Library › History's free videos — the NFX videos the user watched for
 * a minute (`library.nfxHistory`), each with what this device does with it (`kept.list`):
 * Seeding, Downloading n%, Kept, Waiting for seeders, Not kept, or Failed with a Retry.
 *
 * It is shown signed out too: the desktop app keeps a signed-out user's NFX history on the device.
 * "Remove from history" (`library.forget`) also stops keeping the video as watched; a video kept
 * for another reason (published, downloaded) stays.
 */
import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react';
import type {
  KeptVideo,
  NetworkAdapter,
  NfxAddress,
  NfxHistoryItem,
  NostrPubkey,
  Profile,
  UnixSeconds,
} from '@sovit/core';
import { Button, ErrorState, VideoCard, formatDuration } from '../../components/index.js';
import { avatarSrc } from '../shared/image.js';
import { describeLibraryError, historyProgress } from './libraryFormat.js';

export interface NfxHistoryProps {
  readonly adapter: NetworkAdapter;
  readonly nowSec: UnixSeconds | number;
  readonly idPrefix: string;
  /** Open the watch page; `at`: resume from there (seconds). */
  readonly onOpen: (video: NfxAddress, at?: number) => void;
  readonly onOpenChannel: (pubkey: NostrPubkey) => void;
  /** How many entries it shows once loaded (0 while loading or after an error). */
  readonly onCount?: ((n: number) => void) | undefined;
}

type Load =
  | { readonly status: 'loading' }
  | { readonly status: 'error'; readonly error: unknown }
  | {
      readonly status: 'ready';
      readonly items: readonly NfxHistoryItem[];
      readonly kept: ReadonlyMap<string, KeptVideo>;
    };

/** A kept-state chip as the viewer reads it, from what this device does with the video now. */
export function keptLabel(k: KeptVideo | undefined): {
  readonly text: string;
  readonly tone: string;
} {
  if (k === undefined) return { text: 'Not kept', tone: 'none' };
  switch (k.state) {
    case 'seeding':
      return { text: 'Seeding', tone: 'seeding' };
    case 'kept':
      return { text: 'Kept', tone: 'kept' };
    case 'waiting':
      return { text: 'Waiting for seeders', tone: 'waiting' };
    case 'failed':
      return { text: 'Failed', tone: 'failed' };
    case 'fetching': {
      const f = k.filling;
      const pct = f !== undefined && f.total > 0 ? Math.floor((f.done / f.total) * 100) : null;
      return {
        text: pct === null ? 'Downloading' : `Downloading ${String(pct)}%`,
        tone: 'fetching',
      };
    }
  }
}

export function NfxHistory({
  adapter,
  nowSec,
  idPrefix,
  onOpen,
  onOpenChannel,
  onCount,
}: NfxHistoryProps): ReactElement | null {
  const [load, setLoad] = useState<Load>({ status: 'loading' });
  const [gen, setGen] = useState(0);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [rowError, setRowError] = useState<Readonly<Record<string, string>>>({});
  const [profiles, setProfiles] = useState<Readonly<Record<string, Profile | null>>>({});
  const [avatars, setAvatars] = useState<Readonly<Record<string, string>>>({});
  const asked = useRef(new Set<string>());
  const alive = useRef(true);
  const countRef = useRef(onCount);
  countRef.current = onCount;
  useEffect(
    () => () => {
      alive.current = false;
    },
    [],
  );

  const readKept = useCallback(async (): Promise<ReadonlyMap<string, KeptVideo>> => {
    const list = (await adapter.kept?.list().catch(() => [])) ?? [];
    return new Map(list.map((k) => [k.video, k]));
  }, [adapter]);

  useEffect(() => {
    const read = adapter.library.nfxHistory?.bind(adapter.library);
    if (read === undefined) return;
    let cancelled = false;
    setLoad({ status: 'loading' });
    void Promise.all([read(), readKept()]).then(
      ([page, kept]) => {
        if (cancelled) return;
        setLoad({ status: 'ready', items: page.items, kept });
        countRef.current?.(page.items.length);
      },
      (error: unknown) => {
        if (cancelled) return;
        setLoad({ status: 'error', error });
        countRef.current?.(0);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [adapter, readKept, gen]);

  // What this device does with a video changes while the page is open (a download finishing).
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const off = adapter.kept?.onChange(() => {
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        void readKept().then((kept) => {
          if (!alive.current) return;
          setLoad((prev) => (prev.status === 'ready' ? { ...prev, kept } : prev));
        });
      }, 500);
    });
    return () => {
      off?.();
      if (timer !== null) clearTimeout(timer);
    };
  }, [adapter, readKept]);

  // Channel rows: each author's profile once.
  const items = load.status === 'ready' ? load.items : null;
  useEffect(() => {
    for (const it of items ?? []) {
      const author = it.video?.author;
      if (author === undefined || asked.current.has(author)) continue;
      asked.current.add(author);
      adapter.profile(author).then(
        (p) => {
          if (!alive.current) return;
          setProfiles((prev) => ({ ...prev, [author]: p }));
          avatarSrc(adapter, p)?.then(
            (src) => {
              if (alive.current) setAvatars((prev) => ({ ...prev, [author]: src }));
            },
            () => undefined,
          );
        },
        () => {
          if (alive.current) setProfiles((prev) => ({ ...prev, [author]: null }));
        },
      );
    }
  }, [adapter, items]);

  const act = (address: NfxAddress, what: 'forget' | 'retry'): void => {
    setBusy((prev) => new Set(prev).add(address));
    setRowError((prev) => {
      const { [address]: _gone, ...rest } = prev;
      return rest;
    });
    const run =
      what === 'forget'
        ? (adapter.library.forget?.(address) ?? Promise.resolve())
        : (adapter.kept?.retry(address) ?? Promise.resolve());
    run.then(
      () => {
        if (!alive.current) return;
        setBusy((prev) => {
          const next = new Set(prev);
          next.delete(address);
          return next;
        });
        if (what === 'forget') {
          setLoad((prev) => {
            if (prev.status !== 'ready') return prev;
            const left = prev.items.filter((i) => i.address !== address);
            countRef.current?.(left.length);
            return { ...prev, items: left };
          });
        } else {
          void readKept().then((kept) => {
            if (alive.current)
              setLoad((prev) => (prev.status === 'ready' ? { ...prev, kept } : prev));
          });
        }
      },
      (error: unknown) => {
        if (!alive.current) return;
        setBusy((prev) => {
          const next = new Set(prev);
          next.delete(address);
          return next;
        });
        setRowError((prev) => ({ ...prev, [address]: describeLibraryError(error).description }));
      },
    );
  };

  if (adapter.library.nfxHistory === undefined) return null;
  if (load.status === 'loading') return null;
  if (load.status === 'error') {
    const e = describeLibraryError(load.error);
    return (
      <ErrorState
        compact
        title="Could not load your free-video history"
        description={e.description}
        detail={e.detail}
        onRetry={() => {
          setGen((g) => g + 1);
        }}
      />
    );
  }
  if (load.items.length === 0) return null;

  const titleId = `${idPrefix}-nfx-history`;
  return (
    <section className="nf-library__day nf-library__nfx" aria-labelledby={titleId}>
      <h3 id={titleId} className="nf-library__day-title">
        Free videos (NFX)
      </h3>
      <ul className="nf-library__rows">
        {load.items.map((it) => {
          const kept = load.kept.get(it.address);
          const chip = keptLabel(kept);
          const p = historyProgress(it.positionSec, it.video?.durationSec);
          const label =
            p.state === 'resume'
              ? `Resume at ${formatDuration(p.at)}`
              : p.state === 'start'
                ? 'Watch'
                : 'Watch again';
          const title = it.video?.title ?? 'This video';
          const open = (): void => {
            if (p.state === 'resume') onOpen(it.address, p.at);
            else onOpen(it.address);
          };
          const pending = busy.has(it.address);
          const error = rowError[it.address];
          return (
            <li key={it.address} className="nf-library__row">
              {it.video === null ? (
                <p className="nf-library__nfx-gone">
                  This video is not on your relays any more: its creator may have deleted it.
                </p>
              ) : (
                <VideoCard
                  video={it.video}
                  layout="list"
                  channel={profiles[it.video.author] ?? undefined}
                  avatarSrc={avatars[it.video.author]}
                  now={nowSec}
                  progress={p.fraction}
                  onOpen={open}
                  onOpenChannel={onOpenChannel}
                />
              )}
              <div className="nf-library__row-aside">
                <span
                  className={`nf-library__kept nf-library__kept--${chip.tone}`}
                  title={kept?.state === 'failed' ? kept.error : undefined}
                >
                  {chip.text}
                </span>
                {it.video === null ? null : (
                  <Button
                    variant="secondary"
                    size="sm"
                    icon={label === 'Watch again' ? 'replay' : 'play'}
                    className="nf-library__resume"
                    aria-label={`${label}: ${title}`}
                    onClick={open}
                  >
                    {label}
                  </Button>
                )}
                {kept?.state === 'failed' ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={pending}
                    aria-label={`Retry keeping ${title}`}
                    onClick={() => {
                      act(it.address, 'retry');
                    }}
                  >
                    Retry
                  </Button>
                ) : null}
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={pending}
                  aria-label={`Remove ${title} from history`}
                  onClick={() => {
                    act(it.address, 'forget');
                  }}
                >
                  Remove from history
                </Button>
                {error === undefined ? null : (
                  <p className="nf-library__nfx-error" role="alert">
                    {error}
                  </p>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
