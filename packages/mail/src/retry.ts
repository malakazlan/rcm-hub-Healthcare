const firstWait = 60_000;
const longestWait = 2 * 60 * 60_000;
const triedFor = 24 * 60 * 60_000;

/** Instants are in milliseconds since 1970. */
export interface Plan {
  queuedAt: number;
  /** When the last attempt was made, or `queuedAt` when there was none. */
  attemptedAt: number;
  /** How many there were. */
  attempts: number;
  /** When the link that the mail carries ends, if it carries one. */
  endsAt?: number | undefined;
  /** From 0 to just under 1: it spreads the attempts of many mails that failed at once. */
  random: number;
}

/**
 * When a mail is tried next, or `over` (FR-P5-025). An instant that has passed means now.
 * Every attempt carries the identifier that the mail has: this makes none (FR-P5-026).
 */
export function nextAttempt(plan: Plan): number | 'over' {
  const { queuedAt, attemptedAt, attempts, endsAt = Infinity, random } = plan;
  if (!Number.isFinite(queuedAt) || !Number.isFinite(attemptedAt) || Number.isNaN(endsAt)) {
    throw new TypeError('a plan needs its instants');
  }
  if (attemptedAt < queuedAt) throw new TypeError('no mail is tried before it is queued');
  if (!Number.isSafeInteger(attempts) || attempts < 0) {
    throw new TypeError('attempts are counted in whole numbers');
  }
  if (!(random >= 0 && random < 1)) throw new TypeError('chance goes from 0 to just under 1');
  // The power of a great number is Infinity, which the longest wait still cuts.
  const wait = attempts === 0 ? 0 : Math.min(firstWait * 2 ** (attempts - 1), longestWait);
  const next = attemptedAt + Math.floor(wait * (1 + random / 2));
  return next < Math.min(queuedAt + triedFor, endsAt) ? next : 'over';
}
