/**
 * What the taker does with the queue: it takes steps, sweeps, and settles jobs. Each is one
 * statement and a transaction of its own, as the functions demand: they are the first in it
 * that writes, and no scope is open. No handle reaches further, and nothing is tried again.
 */
import { Pool, type PoolClient } from 'pg';
import { DatabaseError, mapped } from './errors.ts';

/** What is asked for: at most `n` steps of these kinds, and of one firm so many running. */
export interface Wanted {
  /** The class of the steps. */
  of: string;
  runtime: string;
  kinds: readonly string[];
  n: number;
  firmCap: number;
}
export interface TakenStep {
  id: string;
  kind: string;
  /** Of its lease: 32 bytes. */
  token: Buffer;
}

/** Whatever fails is a `DatabaseError`. */
export interface QueueDatabase {
  take: (wanted: Wanted) => Promise<TakenStep[]>;
  /** Ends up to `n` steps whose crashes are used up, and says how many. */
  sweep: (n: number) => Promise<number>;
  /** Ends up to `n` jobs of firms whose steps are over, and says how many. */
  settle: (n: number) => Promise<number>;
  /** The same for the runs of the platform. */
  settlePlatform: (n: number) => Promise<number>;
  /** Closes every connection, once the calls that run are over. */
  close: () => Promise<void>;
}

export interface QueueOptions {
  /** How many connections it may hold. */
  connections: number;
  /**
   * How long a call may last, in milliseconds. Default: 35,000, above what the database and
   * the pooler allow a statement, so that their answer comes first where there is one.
   */
  callLimit?: number;
}

/** As long as a call waits for a connection before it is told "busy". */
const waitForConnection = 2000;

/** Opens the queue for the login that the address names: that of the taker. */
export function openQueue(
  connectionString: string,
  { connections, callLimit = 35_000 }: QueueOptions,
): QueueDatabase {
  const pool = new Pool({
    connectionString,
    max: connections,
    connectionTimeoutMillis: waitForConnection,
  });
  // The pool removes an idle connection that ended. Without a listener the process would end.
  pool.on('error', () => undefined);
  let closed: Promise<void> | undefined;

  async function connected(): Promise<PoolClient> {
    if (closed !== undefined) throw new Error('this queue was closed');
    try {
      return await pool.connect();
    } catch (error) {
      throw mapped(error, true);
    }
  }

  /** One statement, with no BEGIN around it. A connection on which it failed is not kept. */
  async function call<Row>(text: string, values: readonly unknown[]): Promise<Row[]> {
    const client = await connected();
    const onError = (): void => undefined;
    client.on('error', onError);
    const limit = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      limit.reject(new DatabaseError('timeout'));
    }, callLimit);
    let hasAnswered = false;
    try {
      // The driver's own type does not name the mode.
      const statement = { text, values: [...values], queryMode: 'extended' };
      const { rows } = await Promise.race([
        client.query<Row & Record<string, unknown>>(statement),
        limit.promise,
      ]);
      hasAnswered = true;
      return rows;
    } catch (error) {
      throw mapped(error);
    } finally {
      clearTimeout(timer);
      client.removeListener('error', onError);
      client.release(hasAnswered ? undefined : true);
    }
  }

  const counted =
    (text: string) =>
    async (n: number): Promise<number> => {
      const [row] = await call<{ count: number }>(text, [n]);
      return row?.count ?? 0;
    };

  return {
    take: ({ of, runtime, kinds, n, firmCap }) =>
      call('SELECT id, kind, token FROM queue.take($1, $2, $3, $4, $5)', [
        ...[of, runtime, [...kinds], n],
        firmCap,
      ]),
    sweep: counted('SELECT queue.sweep($1) AS count'),
    settle: counted('SELECT queue.job_settle($1) AS count'),
    settlePlatform: counted('SELECT queue.platform_job_settle($1) AS count'),
    close: () => (closed ??= pool.end()),
  };
}
