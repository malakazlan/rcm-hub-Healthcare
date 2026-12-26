import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { DatabaseError, type Transaction } from '@rcm/data';
import { canonicalJson, fieldsOf, refuse } from './canonical.ts';

/** A change that was sent with a key of its client. */
export interface Asked {
  operation: string;
  /** A uuid in small letters. */
  key: string;
  /** As the schema of the operation parsed it. */
  input: unknown;
}

/** What a change made: identifiers and versions, by name. */
export type Made = Readonly<Record<string, string | number>>;

export type Claimed =
  | { is: 'new' }
  /** The same request, already answered. */
  | { is: 'done'; outcome: string; made: Made }
  /** The same key, with other content. */
  | { is: 'reused' }
  /** The same key, in a transaction that is still open. */
  | { is: 'running' };

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const checked = (key: unknown): string =>
  typeof key === 'string' && uuid.test(key) ? key : refuse('key', 'not a uuid in small letters');

/** What the row of a key is found by. */
const keyHash = (key: string): Uint8Array => createHash('sha256').update(checked(key)).digest();

/**
 * The hash of what was asked, made with the client's key: who reads the table, and has no
 * key, cannot try a guess of the content against it.
 */
export function inputHash({ operation, key, input }: Asked): Uint8Array {
  return createHmac('sha256', checked(key))
    .update(`${operation}\0${canonicalJson(input, 'input')}`)
    .digest();
}

interface Row {
  operation: string;
  input_hash: Uint8Array;
  outcome: string | null;
  made: Made | null;
}

/**
 * Asks for the right to run a change, in the transaction of the change. The row is added
 * first and read only when it was there: the unique key decides between two requests.
 * Whoever is told `new` settles it before the transaction ends.
 */
export async function claim(tx: Transaction, asked: Asked): Promise<Claimed> {
  const { firmId, accountId } = tx.principal;
  const [key, content] = [keyHash(asked.key), inputHash(asked)];
  try {
    // An attempt, so that a refused insert is undone alone and the change can go on.
    await tx.attempt((inner) =>
      inner.query(
        `INSERT INTO platform.request_key (firm_id, account_id, key_hash, operation, input_hash)
         VALUES ($1, $2, $3, $4, $5)`,
        [firmId, accountId, key, asked.operation, content],
      ),
    );
    return { is: 'new' };
  } catch (error) {
    if (!(error instanceof DatabaseError)) throw error;
    if (error.kind === 'lock_timeout') return { is: 'running' };
    if (error.kind !== 'unique') throw error;
  }
  const [row] = await tx.query<Row>(
    `SELECT k.operation, k.input_hash, o.outcome, o.made
       FROM platform.request_key k
       LEFT JOIN platform.request_key_outcome o USING (firm_id, account_id, key_hash)
      WHERE k.firm_id = $1 AND k.account_id = $2 AND k.key_hash = $3`,
    [firmId, accountId, key],
  );
  if (row === undefined) throw new DatabaseError('defect');
  if (row.operation !== asked.operation || !timingSafeEqual(row.input_hash, content)) {
    return { is: 'reused' };
  }
  // No other transaction sees a key before its outcome: this one claimed it itself.
  if (row.outcome === null || row.made === null) throw new DatabaseError('defect');
  return { is: 'done', outcome: row.outcome, made: row.made };
}

/** The most bytes of what a change made, as the table writes them. */
const mostBytes = 4096;

/** The fields of what a change made: texts and numbers, each read once and nothing run. */
function madeFields(made: unknown): [string, string | number][] {
  if (typeof made !== 'object' || made === null || Array.isArray(made)) {
    return refuse('made', 'not an object');
  }
  return fieldsOf(made, 'made').map(([name, value]) =>
    typeof value === 'string' || typeof value === 'number'
      ? [name, value]
      : refuse(`made.${name}`, 'not a text or a number'),
  );
}

/**
 * What a change made, as it is at this moment: a frozen copy, which no later change of the
 * object reaches. It throws for what `settle` would not keep.
 */
export function madeOf(values: unknown): Made {
  const fields = madeFields(values);
  const made = Object.freeze(Object.fromEntries(fields));
  // The table writes a space after each colon and each comma.
  const spaces = Math.max(0, 2 * fields.length - 1);
  if (Buffer.byteLength(canonicalJson(made, 'made')) + spaces > mostBytes) {
    refuse('made', `longer than ${String(mostBytes)} bytes`);
  }
  return made;
}

/**
 * Keeps what a claimed change answered, once. Without a claim before it, or a second time,
 * or with a row that the table refuses, it is a `defect`, undone alone as in `claim`: the
 * caller decides about its transaction.
 */
export async function settle(
  tx: Transaction,
  { key }: Pick<Asked, 'key'>,
  { outcome, made }: { outcome: string; made: Made },
): Promise<void> {
  const hash = keyHash(key);
  const text = canonicalJson(Object.fromEntries(madeFields(made)), 'made');
  try {
    await tx.attempt((inner) =>
      inner.query(
        `INSERT INTO platform.request_key_outcome (firm_id, account_id, key_hash, outcome, made)
         VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [tx.principal.firmId, tx.principal.accountId, hash, outcome, text],
      ),
    );
  } catch (error) {
    // The outcome is there already, its key is not, or the table takes no such row.
    const isOurs =
      error instanceof DatabaseError && ['unique', 'reference', 'check'].includes(error.kind);
    throw isOurs ? new DatabaseError('defect') : error;
  }
}

/**
 * How many keys that this transaction claimed have no outcome: none, when it may commit. A
 * key has the time of its row, which is never before the start of its transaction.
 */
export async function unsettled(tx: Transaction): Promise<number> {
  const rows = await tx.query(
    `SELECT 1 FROM platform.request_key k
      WHERE k.created_at >= pg_catalog.transaction_timestamp()
        AND NOT EXISTS (SELECT FROM platform.request_key_outcome o
                         WHERE o.firm_id = k.firm_id AND o.account_id = k.account_id
                           AND o.key_hash = k.key_hash)`,
  );
  return rows.length;
}
