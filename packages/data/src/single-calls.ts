/**
 * Calls that are one statement and a transaction of their own, as the functions behind them ask:
 * nothing is before them in it, and no scope is open. Nothing is tried again.
 */
import { Pool, type PoolClient } from 'pg';
import { sendOn } from './database.ts';
import { DatabaseError, mapped } from './errors.ts';

export interface SingleCalls {
  /** Whatever fails is a `DatabaseError`. */
  call: <Row>(text: string, values: readonly unknown[]) => Promise<Row[]>;
  /** Closes every connection, once the calls that run are over. */
  close: () => Promise<void>;
}

/** As long as a call waits for a connection before it is told "busy". */
const waitForConnection = 2000;

/** A pool of the login that the address names. `what` it is, for the error of a call after its end. */
export function singleCalls(
  connectionString: string,
  { what, connections, callLimit }: { what: string; connections: number; callLimit: number },
): SingleCalls {
  const pool = new Pool({
    connectionString,
    max: connections,
    connectionTimeoutMillis: waitForConnection,
  });
  // The pool removes an idle connection that ended. Without a listener the process would end.
  pool.on('error', () => undefined);
  let closed: Promise<void> | undefined;

  async function connected(): Promise<PoolClient> {
    if (closed !== undefined) throw new Error(`this ${what} was closed`);
    try {
      return await pool.connect();
    } catch (error) {
      throw mapped(error, true);
    }
  }

  return {
    /** One statement, with no BEGIN around it. A connection on which it failed is not kept. */
    async call<Row>(text: string, values: readonly unknown[]): Promise<Row[]> {
      const client = await connected();
      const onError = (): void => undefined;
      client.on('error', onError);
      const limit = Promise.withResolvers<never>();
      const timer = setTimeout(() => {
        limit.reject(new DatabaseError('timeout'));
      }, callLimit);
      let hasAnswered = false;
      try {
        const { rows } = await Promise.race([sendOn(client, text, values), limit.promise]);
        hasAnswered = true;
        return rows as Row[];
      } catch (error) {
        throw mapped(error);
      } finally {
        clearTimeout(timer);
        client.removeListener('error', onError);
        client.release(hasAnswered ? undefined : true);
      }
    },
    close: () => (closed ??= pool.end()),
  };
}
