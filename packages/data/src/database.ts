/**
 * The one way a request reaches the database. `inScope` takes a connection of the
 * application role, begins a transaction, makes the opener of the scope its first
 * statement, hands the work a handle, and commits or rolls back. The pool, the client
 * and the driver stay in this file.
 */
import { Pool, type PoolClient } from 'pg';
import { DatabaseError, mapped } from './errors.ts';
import {
  lockHelper,
  lockRecord,
  type Lockable,
  type Locked,
  type LockRecord,
  type LockRequest,
} from './locks.ts';

/** Who a transaction works for: what the opener read from the rows at its first statement. */
export interface Principal {
  sessionId: string;
  accountId: string;
  firmId: string;
  firmState: string;
  restrictedAdministration: boolean;
  everyPractice: boolean;
  /** Empty when `everyPractice`. */
  practices: string[];
  /** Every pair a role in force gives; which mark is the wider is the authorizer's to say. */
  permissions: { name: string; mark: string }[];
  abroadFirm: boolean;
  abroadPractices: string[];
  lastAuthenticatedAt: Date;
}

/** What the work may do with its transaction. It ends with the call that made it. */
export interface Transaction {
  principal: Principal;
  /** One statement, its values apart from its text. */
  query: <Row>(text: string, values?: readonly unknown[]) => Promise<Row[]>;
  /** Locks rows in the order of the product. */
  takeLocks: (requests: LockRequest[]) => Promise<Locked[]>;
  /**
   * Work that may fail without failing the transaction: what it wrote and locked is
   * undone when it throws, and its error is thrown on.
   */
  attempt: <T>(work: () => Promise<T>) => Promise<T>;
}

export type Opened<T> = { opened: true; value: T } | { opened: false };

export interface Database {
  /**
   * Runs the work in one transaction under the scope of a session token. `opened: false`
   * when the token opens nothing: the work did not run, and no reason exists to give.
   */
  inScope: <T>(token: string, work: (tx: Transaction) => Promise<T>) => Promise<Opened<T>>;
  /** Closes every connection. */
  end: () => Promise<void>;
}

export interface DatabaseOptions {
  /** The application role, through the pooler. */
  connectionString: string;
  /** The declarations of the tables, for the lock order. */
  tables: Lockable[];
  /** How many connections this process may hold. */
  connections: number;
  /** Throw when a transaction breaks the lock order. Default: true. */
  checkLockOrder?: boolean;
}

/** As long as a request waits for a connection before it is told "busy". */
const waitForConnection = 2000;

/**
 * Statements the work may not send: those that end or split the transaction, and those
 * whose effect would outlive it or reach beyond it. A guard against a mistake, not the
 * wall: the walls are the role's rights, the signed scope, and the pooler that clears a
 * connection after every transaction.
 */
const refusedWords = new Set([
  'BEGIN',
  'START',
  'COMMIT',
  'END',
  'ROLLBACK',
  'ABORT',
  'SAVEPOINT',
  'RELEASE',
  'PREPARE',
  'EXECUTE',
  'DEALLOCATE',
  'SET',
  'RESET',
  'DISCARD',
  'LISTEN',
  'UNLISTEN',
  'NOTIFY',
  'DECLARE',
  'FETCH',
  'MOVE',
  'CLOSE',
  'LOCK',
  'COPY',
  'DO',
  'CALL',
  'VACUUM',
  'CHECKPOINT',
  'LOAD',
]);
const refusedInside = /set_config|pg_(?:try_)?advisory/i;

/** Where the statement starts: after space and comments, which may hold comments. */
function start(text: string): number {
  let at = 0;
  let depth = 0;
  while (at < text.length) {
    if (depth > 0) {
      if (text.startsWith('*/', at)) {
        depth -= 1;
        at += 2;
      } else if (text.startsWith('/*', at)) {
        depth += 1;
        at += 2;
      } else at += 1;
    } else if (text.startsWith('/*', at)) {
      depth = 1;
      at += 2;
    } else if (text.startsWith('--', at)) {
      const end = text.indexOf('\n', at);
      at = end === -1 ? text.length : end + 1;
    } else if (/\s/.test(text.charAt(at))) at += 1;
    else break;
  }
  return at;
}

/** The reason a text is not sent, or null. */
export function refusal(text: string): string | null {
  const word = /^[A-Za-z_]+/.exec(text.slice(start(text)))?.[0].toUpperCase() ?? '';
  if (refusedWords.has(word)) return `a statement of the work may not begin with ${word}`;
  const inside = refusedInside.exec(text)?.[0].toLowerCase();
  return inside === undefined ? null : `a statement of the work may not hold ${inside}`;
}

interface OpenerRow {
  session_id: string;
  account_id: string;
  firm_id: string;
  firm_state: string;
  restricted_administration: boolean;
  every_practice: boolean;
  practices: string[];
  permissions: string[];
  marks: string[];
  abroad_firm: boolean;
  abroad_practices: string[];
  last_authenticated_at: Date;
}

const principalOf = (row: OpenerRow): Principal => ({
  sessionId: row.session_id,
  accountId: row.account_id,
  firmId: row.firm_id,
  firmState: row.firm_state,
  restrictedAdministration: row.restricted_administration,
  everyPractice: row.every_practice,
  practices: row.practices,
  permissions: row.permissions.map((name, index) => ({ name, mark: row.marks[index] ?? '' })),
  abroadFirm: row.abroad_firm,
  abroadPractices: row.abroad_practices,
  lastAuthenticatedAt: row.last_authenticated_at,
});

/** The driver's configuration of one statement; its own type does not name the mode. */
interface Statement {
  text: string;
  values: unknown[];
  queryMode: 'extended';
}

export function openDatabase({
  connectionString,
  tables,
  connections,
  checkLockOrder = true,
}: DatabaseOptions): Database {
  const pool = new Pool({
    connectionString,
    max: connections,
    connectionTimeoutMillis: waitForConnection,
  });
  // An idle client whose connection ended is removed by the pool. Without a listener its
  // error would end the process.
  pool.on('error', () => undefined);
  const { takeLocks } = lockHelper(tables);

  async function taken(): Promise<PoolClient> {
    try {
      return await pool.connect();
    } catch (error) {
      throw mapped(error, 'busy');
    }
  }

  return {
    end: () => pool.end(),

    async inScope(token, work) {
      const client = await taken();
      // How the connection stands: whether its transaction was ended, and whether it
      // reported an error of its own.
      const state = { isOver: false, isLost: false };
      const onError = (): void => {
        state.isLost = true;
      };
      client.on('error', onError);

      /** The one place that sends: every statement by the extended protocol, unnamed. */
      const send = async (text: string, values: readonly unknown[] = []) => {
        const statement: Statement = { text, values: [...values], queryMode: 'extended' };
        try {
          return await client.query<Record<string, unknown>>(statement);
        } catch (error) {
          throw mapped(error);
        }
      };
      const over = async (word: 'COMMIT' | 'ROLLBACK'): Promise<string> => {
        const { command } = await send(word);
        state.isOver = true;
        return command;
      };

      try {
        // Stated, not left to a default: the opener refuses every other level.
        await send('BEGIN ISOLATION LEVEL READ COMMITTED');
        try {
          const { rows } = await send('SELECT * FROM platform.scope_begin($1)', [token]);
          const [row] = rows;
          if (row === undefined) {
            await over('ROLLBACK');
            return { opened: false };
          }
          const { tx, close } = handle(principalOf(row as unknown as OpenerRow), send);
          let value;
          try {
            value = await work(tx);
          } finally {
            close();
          }
          // A transaction that had failed answers ROLLBACK to a commit.
          if ((await over('COMMIT')) !== 'COMMIT') throw new DatabaseError('defect');
          return { opened: true, value };
        } catch (error) {
          if (!state.isOver) await over('ROLLBACK').catch(() => undefined);
          throw error;
        }
      } finally {
        client.removeListener('error', onError);
        // A connection in an unknown state serves nobody: it is ended, not given back.
        client.release(state.isOver && !state.isLost ? undefined : true);
      }
    },
  };

  function handle(
    principal: Principal,
    send: (text: string, values?: readonly unknown[]) => Promise<{ rows: unknown[] }>,
  ): { tx: Transaction; close: () => void } {
    let isClosed = false;
    // A statement failed outside an attempt: the server refuses every further one, and
    // so does the handle, so that an error the work swallowed cannot go on.
    let hasFailed = false;
    let depth = 0;
    let record: LockRecord | undefined = checkLockOrder ? lockRecord() : undefined;

    const run = async (text: string, values?: readonly unknown[]): Promise<unknown[]> => {
      if (isClosed) throw new Error('the transaction of this handle is over');
      if (hasFailed) throw new DatabaseError('defect', '25P02');
      try {
        return (await send(text, values)).rows;
      } catch (error) {
        hasFailed = true;
        throw error;
      }
    };

    const tx: Transaction = {
      principal,
      async query<Row>(text: string, values?: readonly unknown[]) {
        const why = refusal(text);
        if (why !== null) throw new Error(why);
        return (await run(text, values)) as Row[];
      },
      takeLocks: (requests) =>
        takeLocks(
          { query: async ({ text, values }) => ({ rows: await run(text, values) }) },
          requests,
          record,
        ),
      async attempt(work) {
        const name = `attempt_${String(depth)}`;
        // The locks held now are still held after a rollback to here; those taken inside
        // are not.
        const before = record && { ...record, rows: new Map(record.rows), taking: false };
        await run(`SAVEPOINT ${name}`);
        depth += 1;
        try {
          const value = await work();
          // Refused when a statement of the work failed and the work went on: a failure
          // that was swallowed is a failure of the attempt all the same.
          await run(`RELEASE SAVEPOINT ${name}`);
          return value;
        } catch (error) {
          hasFailed = false;
          await run(`ROLLBACK TO SAVEPOINT ${name}`);
          await run(`RELEASE SAVEPOINT ${name}`);
          record = before;
          throw error;
        } finally {
          depth -= 1;
        }
      },
    };
    return {
      tx,
      close: () => {
        isClosed = true;
      },
    };
  }
}
