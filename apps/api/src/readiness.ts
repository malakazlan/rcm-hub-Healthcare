import type { Reach } from '@rcm/data';
import type { Logger } from '@rcm/logger';

/**
 * Whether the database is reached, for whoever asks. The log is told when that changes, and
 * at the first asking if it is not: one line, with the reason, however often it is asked. A
 * reason that changes while the database stays away is no change.
 */
export function readiness(log: Logger, reach: () => Promise<Reach>): () => Promise<boolean> {
  let begun = 0;
  let wasReached: boolean | null = null;
  /** How many had begun when the last change was seen. What they still say is older. */
  let begunAtChange = 0;
  return async () => {
    begun += 1;
    const turn = begun;
    const answer = await reach();
    if (answer.reached !== wasReached && turn > begunAtChange) {
      if (!answer.reached) log.warn('database.unreachable', { why: answer.why });
      else if (wasReached === false) log.info('database.reachable');
      wasReached = answer.reached;
      begunAtChange = begun;
    }
    return answer.reached;
  };
}
