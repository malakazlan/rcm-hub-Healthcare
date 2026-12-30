/**
 * What the server asks before it reads a request: whose session a token names. It is the one
 * question of its login, which reads nothing and opens nothing. The answer is of the moment:
 * what runs under the session asks the opener again.
 */
import type { Reach } from './database.ts';
import { DatabaseError } from './errors.ts';
import { singleCalls } from './single-calls.ts';

export interface Resolved {
  sessionId: string;
  firmId: string;
  accountId: string;
}

export interface Resolver {
  /**
   * The live session of a token, or null, with no word why. With `activity` the person did
   * something: the time of the last input moves. One that is past its limit is ended here.
   * Whatever fails is a `DatabaseError`.
   */
  resolve: (token: string, activity: boolean) => Promise<Resolved | null>;
  /** Whether its question is answered within so many milliseconds, and why not. */
  reach: (limit: number) => Promise<Reach>;
  /** Closes every connection, once the calls that run are over. */
  close: () => Promise<void>;
}

export interface ResolverOptions {
  /** How many connections it may hold. */
  connections: number;
  /**
   * How long a call may last, in milliseconds. Default: 5,000. With the wait for a connection it
   * is less than a request has to arrive, and this one is not read meanwhile.
   */
  callLimit?: number;
}

const question = `SELECT session_id, firm_id, account_id FROM platform.session_resolve($1, 'staff', $2)`;

/** Opens the way for the login that the address names: that of the resolver. */
export function openResolver(
  connectionString: string,
  { connections, callLimit = 5000 }: ResolverOptions,
): Resolver {
  const { call, close } = singleCalls(connectionString, {
    what: 'resolver',
    connections,
    callLimit,
  });
  const resolve: Resolver['resolve'] = async (token, activity) => {
    const [row] = await call<{ session_id: string; firm_id: string; account_id: string }>(
      question,
      [token, activity],
    );
    return row === undefined
      ? null
      : { sessionId: row.session_id, firmId: row.firm_id, accountId: row.account_id };
  };

  /** With the token of nobody, for which the function reads no row. */
  async function reach(limit: number): Promise<Reach> {
    const over = Promise.withResolvers<Reach>();
    const timer = setTimeout(() => {
      over.resolve({ reached: false, why: 'late' });
    }, limit);
    const answer = resolve('', false).then((): Reach => ({ reached: true }), whyNot);
    try {
      return await Promise.race([answer, over.promise]);
    } finally {
      clearTimeout(timer);
    }
  }
  return { resolve, reach, close };
}

/** The code of the database, or a word of the log for the failures that have none. */
function whyNot(error: unknown): Reach {
  const { kind = null, code = null } = error instanceof DatabaseError ? error : {};
  const word = kind === 'timeout' ? 'late' : kind === 'busy' ? 'busy' : 'unknown';
  return { reached: false, why: code ?? word };
}
