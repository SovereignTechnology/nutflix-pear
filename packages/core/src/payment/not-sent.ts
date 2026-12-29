/**
 * What a `nutzap` of the engine rejects with when nothing has left this process. A creator cannot
 * have redeemed what was never sent, so a check of these proofs that failed is made again before the
 * next attempt. Any other failure may have come after the nutzap reached a relay.
 */
export class NotSentError extends Error {
  readonly code = 'not-sent' as const;
}

export const isNotSent = (e: unknown): boolean =>
  (e as { code?: unknown } | null)?.code === 'not-sent';
