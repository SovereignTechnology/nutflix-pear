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
  Page,
  Profile,
  UnixSeconds,
} from '@sovit/core';
import {
  Button,
  ErrorState,
  VideoCard,
  VideoCardSkeleton,
  formatDuration,
} from '../../components/index.js';
import { avatarSrc } from '../shared/image.js';
import { describeLibraryError, historyProgress } from './libraryFormat.js';

export interface NfxHistoryProps {
  readonly adapter: NetworkAdapter;
  readonly nowSec: UnixSeconds | number;
  readonly idPrefix: string;
  /** Open the watch page; `at`: resume from there (seconds). */
  readonly onOpen: (video: NfxAddress, at?: number) => void;
  readonly onOpenChannel: (pubkey: NostrPubkey) => void;
  /**
   * Whether it has nothing to show: `true` only after a read with no entries and no more pages;
   * `null` while loading, after an error, and once unmounted (a later mount reads again).
   */
  readonly onEmpty?: ((empty: boolean | null) => void) | undefined;
}

/** What this device keeps, by address; `null` when `kept.list` failed (not known, not "none"). */
type Kept = ReadonlyMap<string, KeptVideo> | null;

type Load =
  | { readonly status: 'loading' }
  | { readonly status: 'error'; readonly error: unknown }
  | {
      readonly status: 'ready';
      readonly items: readonly NfxHistoryItem[];
      readonly kept: Kept;
      /** The next page's cursor; absent at the end. */
      readonly next: string | undefined;
      /** How many entries had been removed when `next` was read (see `showMore`). */
      readonly nextAt: number;
      readonly more: 'idle' | 'loading' | { readonly error: unknown };
    };

type ReadHistory = (cursor?: string) => Promise<Page<NfxHistoryItem>>;

/** One entry per address, the first kept. */
function unique(items: readonly NfxHistoryItem[]): NfxHistoryItem[] {
  const seen = new Set<string>();
  return items.filter((i) => {
    if (seen.has(i.address)) return false;
    seen.add(i.address);
    return true;
  });
}

/** Pages from the first until more than `shown` entries are in hand, or there are no more. */
async function readPast(
  read: ReadHistory,
  shown: number,
): Promise<{ items: NfxHistoryItem[]; next: string | undefined }> {
  const items: NfxHistoryItem[] = [];
  let next: string | undefined;
  do {
    const page = await read(next);
    items.push(...page.items);
    next = page.next;
    if (page.items.length === 0) break;
  } while (next !== undefined && items.length <= shown);
  return { items, next };
}

const UNKNOWN_KEPT = { text: 'Unknown', tone: 'none' } as const;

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
  onEmpty,
}: NfxHistoryProps): ReactElement | null {
  const [load, setLoad] = useState<Load>({ status: 'loading' });
  const [gen, setGen] = useState(0);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  /** Removals in flight: Load more waits for them, and they wait for it (offsets move). */
  const [removing, setRemoving] = useState(0);
  const [rowError, setRowError] = useState<Readonly<Record<string, string>>>({});
  const [profiles, setProfiles] = useState<Readonly<Record<string, Profile | null>>>({});
  const [avatars, setAvatars] = useState<Readonly<Record<string, string>>>({});
  const asked = useRef(new Set<string>());
  const alive = useRef(true);
  /** Entries removed while this is mounted: a page read before a removal must not bring one back. */
  const removed = useRef(new Set<string>());
  /** Keep changes seen (`kept.onChange`): one during a load means its `kept.list` may be older. */
  const keptChanges = useRef(0);
  const emptyRef = useRef(onEmpty);
  emptyRef.current = onEmpty;
  // Set in the setup too: StrictMode runs a cleanup and a second setup on mount.
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      emptyRef.current?.(null);
    };
  }, []);
  const empty = load.status === 'ready' ? load.items.length === 0 && load.next === undefined : null;
  useEffect(() => {
    emptyRef.current?.(empty);
  }, [empty]);

  const readKept = useCallback(async (): Promise<Kept> => {
    if (adapter.kept === undefined) return new Map();
    try {
      const list = await adapter.kept.list();
      return new Map(list.map((k) => [k.video, k]));
    } catch {
      return null;
    }
  }, [adapter]);

  const refreshKept = useCallback((): void => {
    void readKept().then((kept) => {
      if (alive.current) setLoad((prev) => (prev.status === 'ready' ? { ...prev, kept } : prev));
    });
  }, [readKept]);

  useEffect(() => {
    const read = adapter.library.nfxHistory?.bind(adapter.library);
    if (read === undefined) return;
    let cancelled = false;
    setLoad({ status: 'loading' });
    const nextAt = removed.current.size;
    const changesAt = keptChanges.current;
    void Promise.all([read(), readKept()]).then(
      ([page, kept]) => {
        if (cancelled) return;
        const items = unique(page.items).filter((i) => !removed.current.has(i.address));
        setLoad({ status: 'ready', items, kept, next: page.next, nextAt, more: 'idle' });
        // A keep that changed while this loaded (its refresh found nothing ready to update):
        // read it again now.
        if (keptChanges.current !== changesAt) refreshKept();
      },
      (error: unknown) => {
        if (cancelled) return;
        setLoad({ status: 'error', error });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [adapter, readKept, refreshKept, gen]);

  // What this device does with a video changes while the page is open (a download finishing).
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const off = adapter.kept?.onChange(() => {
      keptChanges.current += 1;
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        refreshKept();
      }, 500);
    });
    return () => {
      off?.();
      if (timer !== null) clearTimeout(timer);
    };
  }, [adapter, refreshKept]);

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
    if (what === 'forget') {
      if (load.status === 'ready' && load.more === 'loading') return;
      setRemoving((n) => n + 1);
    }
    setBusy((prev) => new Set(prev).add(address));
    setRowError((prev) => {
      const { [address]: _gone, ...rest } = prev;
      return rest;
    });
    // An adapter without the call removes nothing: never shown as done (the button is hidden too).
    const missing = (): Promise<void> => Promise.reject(new Error('not supported here'));
    const run =
      what === 'forget'
        ? (adapter.library.forget?.(address) ?? missing())
        : (adapter.kept?.retry(address) ?? missing());
    run.then(
      () => {
        if (!alive.current) return;
        setBusy((prev) => {
          const next = new Set(prev);
          next.delete(address);
          return next;
        });
        if (what === 'forget') {
          removed.current.add(address);
          setRemoving((n) => n - 1);
          setLoad((prev) =>
            prev.status === 'ready'
              ? { ...prev, items: prev.items.filter((i) => i.address !== address) }
              : prev,
          );
        } else {
          refreshKept();
        }
      },
      (error: unknown) => {
        if (!alive.current) return;
        if (what === 'forget') setRemoving((n) => n - 1);
        setBusy((prev) => {
          const next = new Set(prev);
          next.delete(address);
          return next;
        });
        setRowError((prev) => ({ ...prev, [address]: describeLibraryError(error).description }));
      },
    );
  };

  /**
   * The page after those shown. The cursor counts entries, so each removal since it was read moves
   * it one entry too far; then the pages are read again from the first. It never overlaps a
   * removal: each waits for the other.
   */
  const showMore = (): void => {
    const read = adapter.library.nfxHistory?.bind(adapter.library);
    if (read === undefined || load.status !== 'ready' || removing > 0) return;
    const { items, next, nextAt, more } = load;
    if (next === undefined || more === 'loading') return;
    const at = removed.current.size;
    setLoad({ ...load, more: 'loading' });
    const got =
      at === nextAt
        ? read(next).then((p) => ({ items: [...items, ...p.items], next: p.next }))
        : readPast(read, items.length);
    got.then(
      (r) => {
        if (!alive.current) return;
        const all = unique(r.items).filter((i) => !removed.current.has(i.address));
        setLoad((prev) =>
          prev.status === 'ready'
            ? { ...prev, items: all, next: r.next, nextAt: at, more: 'idle' }
            : prev,
        );
      },
      (error: unknown) => {
        if (alive.current)
          setLoad((prev) => (prev.status === 'ready' ? { ...prev, more: { error } } : prev));
      },
    );
  };

  if (adapter.library.nfxHistory === undefined) return null;
  if (load.status === 'loading') {
    return (
      <ul className="nf-library__rows nf-library__nfx-loading" aria-hidden="true">
        <li className="nf-library__row">
          <VideoCardSkeleton layout="list" />
        </li>
      </ul>
    );
  }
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
  // Everything shown was removed but more pages remain: Load more stays.
  if (load.items.length === 0 && load.next === undefined) return null;

  const titleId = `${idPrefix}-nfx-history`;
  return (
    <section className="nf-library__day nf-library__nfx" aria-labelledby={titleId}>
      <h3 id={titleId} className="nf-library__day-title">
        Free videos (NFX)
      </h3>
      {load.kept === null ? (
        <div className="nf-library__nfx-unknown" role="alert">
          <span>Could not read what this device keeps.</span>
          <Button variant="ghost" size="sm" onClick={refreshKept}>
            Retry
          </Button>
        </div>
      ) : null}
      <ul className="nf-library__rows">
        {load.items.map((it) => {
          const kept = load.kept?.get(it.address);
          const chip = load.kept === null ? UNKNOWN_KEPT : keptLabel(kept);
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
                {adapter.library.forget === undefined ? null : (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={pending || load.more === 'loading'}
                    aria-label={`Remove ${title} from history`}
                    onClick={() => {
                      act(it.address, 'forget');
                    }}
                  >
                    Remove from history
                  </Button>
                )}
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
      {load.more === 'loading' ? (
        <ul className="nf-library__rows" aria-hidden="true">
          <li className="nf-library__row">
            <VideoCardSkeleton layout="list" />
          </li>
        </ul>
      ) : null}
      {typeof load.more === 'object' ? (
        <ErrorState
          compact
          title="Could not load more free videos"
          description={describeLibraryError(load.more.error).description}
          detail={describeLibraryError(load.more.error).detail}
          onRetry={showMore}
        />
      ) : null}
      {load.next !== undefined && load.more === 'idle' ? (
        <div className="nf-library__more">
          <Button
            variant="secondary"
            aria-label="Load more free videos"
            disabled={removing > 0}
            onClick={showMore}
          >
            Load more
          </Button>
        </div>
      ) : null}
    </section>
  );
}
