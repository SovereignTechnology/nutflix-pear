/**
 * What a `nutzap` of the engine rejects with when it is certain that the proofs went nowhere: they
 * were not published, and not redeemed either. Their creator cannot have spent them, so a check of
 * them that failed is made again before the next attempt. Any other failure counts as one that may
 * have come after that.
 */
export class NotSentError extends Error {
  readonly code = 'not-sent' as const;
}

export const isNotSent = (e: unknown): boolean =>
  (e as { code?: unknown } | null)?.code === 'not-sent';
