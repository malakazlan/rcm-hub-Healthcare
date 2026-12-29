import type { Reach } from '@rcm/data';
import type { Logger } from '@rcm/logger';

/** How old the last answer of a database that works may be, in milliseconds. */
const freshFor = 30_000;

/**
 * Whether the database works, asked every few seconds: the last question was answered, and
 * one was lately. Where the steps that run have every connection (`busy`) nothing was asked,
 * and what is known grows older. The log is told when it changes, once.
 */
export function reachability(log: Logger, reach: () => Promise<Reach>): () => Promise<boolean> {
  let answeredAt = -Infinity;
  let isAway = false;
  return async () => {
    const answer = await reach();
    if (answer.reached) {
      answeredAt = performance.now();
      if (isAway) log.info('database.reachable');
      isAway = false;
    } else if (answer.why !== 'busy') {
      if (!isAway) log.warn('database.unreachable', { why: answer.why });
      isAway = true;
    }
    return !isAway && performance.now() - answeredAt < freshFor;
  };
}
