/** Exponential backoff with full jitter for a job's next attempt: base, 2x base, 4x base ... capped at 60 s. */
export function backoffMs(attempt: number, random = Math.random, baseMs = 2_000): number {
  return Math.round(random() * Math.min(60_000, baseMs * 2 ** (attempt - 1)));
}
