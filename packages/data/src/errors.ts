/**
 * What a failure of the database looks like outside this package: a kind, the code, and
 * the name of a constraint of ours. The message, the detail, the hint and the context of
 * the database's own error can hold a value of a row or a piece of a statement, so
 * nothing of them is kept, not as a cause either.
 */
export type ErrorKind =
  | 'busy'
  | 'timeout'
  | 'lock_timeout'
  | 'deadlock'
  | 'serialization'
  | 'unique'
  | 'reference'
  | 'check'
  | 'denied'
  | 'gone'
  | 'defect';

export class DatabaseError extends Error {
  readonly kind: ErrorKind;
  /** The five characters of the database, or null when the failure has none. */
  readonly code: string | null;
  readonly constraint: string | null;

  constructor(kind: ErrorKind, code: string | null = null, constraint: string | null = null) {
    super(`database error: ${kind}`);
    this.name = 'DatabaseError';
    this.kind = kind;
    this.code = code;
    this.constraint = constraint;
  }
}

/** Deny by default: a code that is not here is a defect. */
const kinds: Readonly<Record<string, ErrorKind>> = {
  '53300': 'busy',
  '57014': 'timeout',
  '25P03': 'timeout',
  '25P04': 'timeout',
  '55P03': 'lock_timeout',
  '40P01': 'deadlock',
  '40001': 'serialization',
  '23505': 'unique',
  '23503': 'reference',
  '23514': 'check',
  '23502': 'check',
  '42501': 'denied',
  '57P01': 'gone',
  '57P02': 'gone',
  '57P03': 'gone',
};
const sqlState = /^[0-9A-Z]{5}$/;
const plainName = /^[a-z_][a-z0-9_]*$/;
/** The pooler's word when no server connection came free in its time. */
const poolerWait = 'query_wait_timeout';
/** What the driver says of a connection that ended, where it gives no code. */
const ended = /connection terminated|connection error|not queryable|connection ended/i;

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/**
 * The error that leaves the package for whatever was thrown inside it. `withoutSign` is
 * the kind of a failure that has neither a code nor a sign of a lost connection: "busy"
 * where a connection was asked for, a defect anywhere else.
 */
export function mapped(error: unknown, withoutSign: ErrorKind = 'defect'): DatabaseError {
  if (error instanceof DatabaseError) return error;
  const { code, constraint, message } = (error ?? {}) as Record<string, unknown>;
  const state = text(code);
  if (sqlState.test(state)) {
    const name = text(constraint);
    const kind =
      state === '08P01' && text(message).includes(poolerWait)
        ? 'busy'
        : (kinds[state] ?? (state.startsWith('08') ? 'gone' : 'defect'));
    return new DatabaseError(kind, state, plainName.test(name) ? name : null);
  }
  // A code of the network, or the driver's own words for a connection that ended.
  if (state !== '' || ended.test(text(message))) return new DatabaseError('gone');
  return new DatabaseError(withoutSign);
}
