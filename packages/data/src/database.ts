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

/**
 * What the work may do with its transaction. It ends with the call that made it, and it
 * carries one call at a time: a second one beside a running one is refused.
 */
export interface Transaction {
  principal: Principal;
  /** One statement that reads or writes rows, its values apart from its text. */
  query: <Row>(text: string, values?: readonly unknown[]) => Promise<Row[]>;
  /** Locks rows in the order of the product. */
  takeLocks: (requests: LockRequest[]) => Promise<Locked[]>;
  /**
   * Work that may fail without failing the transaction: what it wrote and locked is
   * undone when it throws, and its error is thrown on. The work gets a handle of its own,
   * and until it ends the handle outside it is not used.
   */
  attempt: <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>;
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
 * The words a statement of the work may begin with: those that read or write rows. Every
 * other statement is refused before it is sent: the ones that end or split the
 * transaction, the ones whose effect outlives it, and the ones that change the role
 * itself, which a role may do to its own settings. A guard against a mistake, not the
 * wall: the walls are the role's rights, the signed scope, and the pooler that clears a
 * connection after every transaction.
 */
const sentWords = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'WITH', 'VALUES'];
const notSent = `a statement of the work begins with ${sentWords.slice(0, -1).join(', ')} or ${sentWords.at(-1) ?? ''}`;
const refusedInside = /set_config|pg_(?:try_)?advisory/i;

/**
 * Where the statement starts: after space and comments, as the server reads them. A
 * comment may hold comments, and a line comment ends at either end-of-line character.
 */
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
      const end = text.slice(at).search(/[\r\n]/);
      at = end === -1 ? text.length : at + end + 1;
    } else if (/\s/.test(text.charAt(at))) at += 1;
    else break;
  }
  return at;
}

/** The reason a text is not sent, or null. */
export function refusal(text: string): string | null {
  const word = /^[(\s]*([A-Za-z]+)/.exec(text.slice(start(text)))?.[1]?.toUpperCase() ?? '';
  if (!sentWords.includes(word)) return notSent;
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

/** What the work did wrong when it ended before everything it had started. */
const endedEarly = 'the work ended while a call or an attempt of its handle was still running';

type Send = (text: string, values?: readonly unknown[]) => Promise<{ rows: unknown[] }>;

/** One handle: the transaction's own, or that of an attempt. */
interface Frame {
  tx: Transaction;
  /** The handle it was made inside; none for the transaction's own. */
  around: Frame | null;
  depth: number;
  /** What runs on it now. */
  busy: 'call' | 'attempt' | null;
  /** A statement of it was refused, by the server or by the driver before the server. */
  hasFailed: boolean;
  wasEnded: boolean;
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
  let ended: Promise<void> | undefined;

  async function taken(): Promise<PoolClient> {
    // A mistake of the caller, not a full house: no later call can succeed.
    if (ended !== undefined) throw new Error('this database was ended');
    try {
      return await pool.connect();
    } catch (error) {
      throw mapped(error, true);
    }
  }

  return {
    end: () => (ended ??= pool.end()),

    async inScope(token, work) {
      const client = await taken();
      // How the connection stands: whether its transaction was ended, and what it
      // reported of itself while no statement was on the way.
      const state: { isOver: boolean; lost: DatabaseError | null } = { isOver: false, lost: null };
      const onError = (error: unknown): void => {
        state.lost ??= mapped(error);
      };
      client.on('error', onError);

      /** The one place that sends: every statement by the extended protocol, unnamed. */
      const send = async (text: string, values: readonly unknown[] = []) => {
        const statement: Statement = { text, values: [...values], queryMode: 'extended' };
        try {
          return await client.query<Record<string, unknown>>(statement);
        } catch (error) {
          // What the connection said when it ended tells more than "it is not there".
          throw state.lost ?? mapped(error);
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
          } catch (error) {
            await close();
            throw error;
          }
          const { wasBusy, hasFailed } = await close();
          if (wasBusy) throw new Error(endedEarly);
          // A statement failed and the work went on: nothing of it is kept.
          if (hasFailed) throw new DatabaseError('defect');
          // A second wall, which no test reaches: a transaction that had failed answers
          // ROLLBACK to a commit.
          if ((await over('COMMIT')) !== 'COMMIT') throw new DatabaseError('defect');
          return { opened: true, value };
        } catch (error) {
          if (!state.isOver) await over('ROLLBACK').catch(() => undefined);
          throw error;
        }
      } finally {
        client.removeListener('error', onError);
        // A connection whose transaction was not ended for certain serves nobody: it is
        // ended, not given back. One that was lost is never ended for certain.
        client.release(state.isOver ? undefined : true);
      }
    },
  };

  function handle(
    principal: Principal,
    send: Send,
  ): { tx: Transaction; close: () => Promise<{ wasBusy: boolean; hasFailed: boolean }> } {
    let record: LockRecord | undefined = checkLockOrder ? lockRecord() : undefined;
    /** The last statement sent. One is on the way at most: each handle carries one call. */
    let last: Promise<unknown> = Promise.resolve();

    /** What is still on the way has ended, one way or the other. */
    const settled = async (): Promise<void> => {
      await last.catch(() => undefined);
    };

    /**
     * A handle is over when it was ended, or when the one around it is. The transaction's
     * own is around every other, so that none outlives the transaction: not one made
     * after its end either.
     */
    const isOver = (frame: Frame): boolean =>
      frame.wasEnded || (frame.around !== null && isOver(frame.around));
    const over = (frame: Frame): Error =>
      new Error(`the ${frame.around === null ? 'transaction' : 'attempt'} of this handle is over`);

    /**
     * Runs one call of a handle, when the handle is free. An attempt is one call of the
     * handle around it, from its savepoint to the end of that savepoint.
     */
    async function alone<T>(
      frame: Frame,
      as: 'call' | 'attempt',
      call: () => Promise<T>,
    ): Promise<T> {
      if (isOver(frame)) throw over(frame);
      if (frame.busy === 'attempt') {
        throw new Error('an attempt is open on this handle: use the one the attempt was given');
      }
      if (frame.busy === 'call') {
        throw new Error('a call of this handle has not ended: one call at a time');
      }
      frame.busy = as;
      try {
        return await call();
      } finally {
        frame.busy = null;
      }
    }

    function frameOf(around: Frame | null): Frame {
      /**
       * A statement of this handle, which is the one place where the work sends. Nothing
       * is sent on a handle that is over. That a statement failed is kept, however the
       * work takes it.
       */
      const sent: Send = async (text, values) => {
        if (isOver(frame)) throw over(frame);
        const promise = send(text, values);
        last = promise;
        try {
          return await promise;
        } catch (error) {
          frame.hasFailed = true;
          throw error;
        }
      };
      const depth: number = around === null ? 0 : around.depth + 1;
      const frame: Frame = {
        around,
        depth,
        busy: null,
        hasFailed: false,
        wasEnded: false,
        tx: {
          principal,
          async query<Row>(text: string, values?: readonly unknown[]) {
            const why = refusal(text);
            if (why !== null) throw new Error(why);
            return alone(frame, 'call', async () => (await sent(text, values)).rows as Row[]);
          },
          takeLocks: (requests) =>
            alone(frame, 'call', () =>
              takeLocks({ query: ({ text, values }) => sent(text, values) }, requests, record),
            ),
          attempt: <T>(work: (tx: Transaction) => Promise<T>): Promise<T> =>
            alone(frame, 'attempt', async () => {
              // The locks held now are still held after a rollback to here; those taken
              // inside are not.
              const before = record && { ...record, rows: new Map(record.rows), taking: false };
              // Its depth in its name: when an attempt left open inside it has a
              // savepoint of its own, the rollback must not meet that one.
              const savepoint = `attempt_${String(depth)}`;
              await sent(`SAVEPOINT ${savepoint}`);
              // The transaction may have ended while the savepoint was on the way.
              if (isOver(frame)) throw over(frame);
              const inner = frameOf(frame);
              let outcome: { value: T } | { error: unknown };
              try {
                outcome = { value: await work(inner.tx) };
              } catch (error) {
                outcome = { error };
              }
              const wasBusy = inner.busy !== null;
              // Ended first, so that nothing new begins while the last statement comes
              // to its end. When the attempt was ended from outside, with what is around
              // it, nothing below is sent: there is nothing left to undo.
              inner.wasEnded = true;
              await settled();
              if (!('error' in outcome)) {
                // A statement that failed while the work went on is a failure all the same.
                if (wasBusy) outcome = { error: new Error(endedEarly) };
                else if (inner.hasFailed) outcome = { error: new DatabaseError('defect') };
              }
              if (!('error' in outcome)) {
                await sent(`RELEASE SAVEPOINT ${savepoint}`);
                return outcome.value;
              }
              try {
                await sent(`ROLLBACK TO SAVEPOINT ${savepoint}`);
                await sent(`RELEASE SAVEPOINT ${savepoint}`);
              } catch {
                // The attempt could not be undone, so the transaction cannot be kept, which
                // this handle now knows. The first error says more than this one.
              }
              // Not when the handle around it is over: what undid that one put the record
              // back already, and the copy made here is older than what was locked since.
              if (!isOver(frame)) record = before;
              throw outcome.error;
            }),
        },
      };
      return frame;
    }

    const root = frameOf(null);
    return {
      tx: root.tx,
      async close() {
        const wasBusy = root.busy !== null;
        root.wasEnded = true;
        await settled();
        return { wasBusy, hasFailed: root.hasFailed };
      },
    };
  }
}
