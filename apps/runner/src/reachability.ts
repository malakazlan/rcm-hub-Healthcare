import type { Reach } from '@rcm/data';
import type { Logger } from '@rcm/logger';

/** How old the last answer of a database that works may be, in milliseconds. */
const freshFor = 30_000;
/** The same while the steps that run have every connection: above the longest transaction. */
const freshForFull = 70_000;

export interface Reachability {
  /** Asks the database, and says whether it works. */
  ask: () => Promise<boolean>;
  /** Tells of an answer that the database gave to somebody else. */
  answered: () => void;
}

/**
 * Whether the database works: the last question was answered, and something was lately.
 * Where every connection is lent (`busy`) nothing was asked, and what is known grows older:
 * for longer when it is the steps that have them (`isFull`). The log is told when it
 * changes, once.
 */
export function reachability(
  log: Logger,
  reach: () => Promise<Reach>,
  isFull: () => boolean,
  now = (): number => performance.now(),
): Reachability {
  let answeredAt = -Infinity;
  let isAway = false;
  const answered = (): void => {
    answeredAt = now();
  };
  return {
    answered,
    async ask() {
      const answer = await reach();
      if (answer.reached) {
        answered();
        if (isAway) log.info('database.reachable');
        isAway = false;
      } else if (answer.why !== 'busy') {
        if (!isAway) log.warn('database.unreachable', { why: answer.why });
        isAway = true;
      }
      return !isAway && now() - answeredAt < (isFull() ? freshForFull : freshFor);
    },
  };
}
