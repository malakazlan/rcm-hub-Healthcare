/**
 * The calls of the taker to the database, each of which may fail: then it is as if there
 * had been nothing to do, and the next poll asks again (record 055). The log is told of a
 * kind of failure once a minute at the most, and what the last call came to is kept.
 */
import { DatabaseError } from '@rcm/data';
import type { Logger } from '@rcm/logger';

/** How often the log hears of one kind of failure, in milliseconds. */
const tellEvery = 60_000;
/** How old the last answer of a database that works may be. */
const freshFor = 30_000;
/** Failures that are an answer: the database works, and somebody else had the rows. */
const answers = ['lock_timeout', 'deadlock', 'serialization'];

export interface Calls {
  /** What the call gave, or `otherwise` when it failed. */
  ask: <T>(op: string, call: () => Promise<T>, otherwise: T) => Promise<T>;
  /** Whether the last call was answered, and lately. */
  isAnswered: () => boolean;
}

export function callsTo(log: Logger, clock = (): number => performance.now()): Calls {
  let answeredAt = -Infinity;
  let hasFailed = false;
  /** Of each kind of failure, when it was told and how many came since. */
  const failures = new Map<string, { toldAt: number; count: number }>();

  function tell(op: string, { kind, code }: DatabaseError): void {
    const now = clock();
    const known = failures.get(kind) ?? { toldAt: -Infinity, count: 0 };
    failures.set(kind, known);
    known.count += 1;
    if (now - known.toldAt < tellEvery) return;
    log.warn('queue.call_failed', {
      op,
      count: known.count,
      reason: kind,
      ...(code !== null && { why: code }),
    });
    known.toldAt = now;
    known.count = 0;
  }

  return {
    async ask(op, call, otherwise) {
      try {
        const given = await call();
        answeredAt = clock();
        hasFailed = false;
        return given;
      } catch (error) {
        if (!(error instanceof DatabaseError)) throw error;
        tell(op, error);
        hasFailed = !answers.includes(error.kind);
        if (!hasFailed) answeredAt = clock();
        return otherwise;
      }
    },
    isAnswered: () => !hasFailed && clock() - answeredAt < freshFor,
  };
}
