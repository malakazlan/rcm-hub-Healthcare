/**
 * The connections to the database of the keys. It has no scope and no session, so
 * `@rcm/data`, whose every transaction opens a scope, cannot serve it. The driver stays in
 * this file.
 */
import { Pool, type PoolClient, type QueryResult } from 'pg';

/** One statement, its values apart from its text. It answers with the rows. */
export type Query = <Row = Record<string, unknown>>(
  text: string,
  values?: readonly unknown[],
) => Promise<Row[]>;

export interface KeyDatabase {
  /**
   * Runs the work in one transaction. What it wrote is kept when it returns, and nothing
   * of it when it throws or when a statement of it failed.
   */
  transaction: <T>(work: (query: Query) => Promise<T>) => Promise<T>;
  /** Closes every connection. */
  end: () => Promise<void>;
}

export interface KeyDatabaseOptions {
  /** The login of the key service. */
  connectionString: string;
  /** How many connections this process may hold. */
  connections: number;
  /** How long a transaction waits for a connection, in milliseconds. Default: 2,000. */
  waitForConnection?: number;
  /**
   * How long a statement waits for its answer, in milliseconds. Default: 6,000, a second
   * above the limit of the login, so that the database's own answer comes first.
   */
  waitForAnswer?: number;
}

const sqlState = /^[0-9A-Z]{5}$/;

/** Why the database did not do it, in words of ours: all that is told of the driver's error. */
export type Why =
  /** The certificate of the other side is not one that we believe. */
  | 'not_believed'
  /** Nobody is there, or nobody any more. */
  | 'away'
  /** A file of the certificates is not there or cannot be read. */
  | 'files'
  /** It does not let this login in. */
  | 'refused'
  | 'unknown';

/** Codes of the runtime: those of a failed check of a certificate, of a network, of a file. */
const words: Record<string, Why> = Object.fromEntries(
  (
    [
      [
        'not_believed',
        [
          'CERT_CHAIN_TOO_LONG',
          'CERT_HAS_EXPIRED',
          'CERT_NOT_YET_VALID',
          'CERT_REJECTED',
          'CERT_REVOKED',
          'CERT_SIGNATURE_FAILURE',
          'CERT_UNTRUSTED',
          'DEPTH_ZERO_SELF_SIGNED_CERT',
          'ERROR_IN_CERT_NOT_AFTER_FIELD',
          'ERROR_IN_CERT_NOT_BEFORE_FIELD',
          'ERR_TLS_CERT_ALTNAME_INVALID',
          'HOSTNAME_MISMATCH',
          'INVALID_CA',
          'INVALID_PURPOSE',
          'PATH_LENGTH_EXCEEDED',
          'SELF_SIGNED_CERT_IN_CHAIN',
          'UNABLE_TO_DECODE_ISSUER_PUBLIC_KEY',
          'UNABLE_TO_DECRYPT_CERT_SIGNATURE',
          'UNABLE_TO_GET_ISSUER_CERT',
          'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
          'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
        ],
      ],
      [
        'away',
        // A container that is stopped has no name either.
        [
          ...['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE'],
          ...['ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH'],
        ],
      ],
      ['files', ['ENOENT', 'EACCES', 'EISDIR', 'ENOTDIR', 'ELOOP']],
    ] as const
  ).flatMap(([why, codes]) => codes.map((code) => [code, why])),
);

function whyOf(code: unknown): Why {
  if (typeof code !== 'string') return 'unknown';
  if (sqlState.test(code)) return code.startsWith('28') ? 'refused' : 'unknown';
  // So does OpenSSL say that a file holds no certificate or no key.
  if (code.startsWith('ERR_OSSL_')) return 'files';
  return Object.hasOwn(words, code) ? (words[code] ?? 'unknown') : 'unknown';
}

/**
 * What a failure of the database looks like outside this file. Its message, its detail and
 * its context can hold a value of a row, so nothing of them is kept, not as a cause either.
 */
export class KeyDatabaseError extends Error {
  override readonly name = 'KeyDatabaseError';
  /** The five characters of the database, or null when it did not say any. */
  readonly code: string | null;
  /** The rule of the table that was broken, where it was one. */
  readonly constraint: string | null;
  readonly why: Why;

  constructor(code: string | null = null, constraint: string | null = null, why: Why = 'unknown') {
    super('the database of the keys did not do it');
    this.code = code;
    this.constraint = constraint;
    this.why = why;
  }
}

function mapped(error: unknown): KeyDatabaseError {
  const { code, constraint } = (error ?? {}) as Record<string, unknown>;
  const why = whyOf(code);
  if (typeof code !== 'string' || !sqlState.test(code)) {
    return new KeyDatabaseError(null, null, why);
  }
  return new KeyDatabaseError(code, typeof constraint === 'string' ? constraint : null, why);
}

/** Every statement goes by the extended protocol and without a name, as the pooler asks. */
async function sendOn(
  client: PoolClient,
  text: string,
  values: readonly unknown[] = [],
): Promise<QueryResult<Record<string, unknown>>> {
  // The driver's own type does not name the mode.
  const statement: { text: string; values: unknown[]; queryMode: 'extended' } = {
    text,
    values: [...values],
    queryMode: 'extended',
  };
  try {
    return await client.query<Record<string, unknown>>(statement);
  } catch (error) {
    throw mapped(error);
  }
}

export function openKeyDatabase({
  connectionString,
  connections,
  waitForConnection = 2000,
  waitForAnswer = 6000,
}: KeyDatabaseOptions): KeyDatabase {
  const pool = new Pool({
    connectionString,
    max: connections,
    connectionTimeoutMillis: waitForConnection,
    query_timeout: waitForAnswer,
  });
  // The error of a connection that ends without a statement on it would end the process.
  const unheard = (): void => undefined;
  pool.on('error', unheard);
  let ended: Promise<void> | undefined;

  return {
    end: () => (ended ??= pool.end()),

    async transaction<T>(work: (query: Query) => Promise<T>): Promise<T> {
      let client: PoolClient;
      try {
        client = await pool.connect();
      } catch (error) {
        throw mapped(error);
      }
      client.on('error', unheard);
      let isOver = false;
      try {
        await sendOn(client, 'BEGIN ISOLATION LEVEL READ COMMITTED');
        const value = await work(
          async <Row>(text: string, values?: readonly unknown[]) =>
            (await sendOn(client, text, values)).rows as Row[],
        );
        const { command } = await sendOn(client, 'COMMIT');
        isOver = true;
        // So it answers when a statement had failed and the work went on.
        if (command !== 'COMMIT') throw new KeyDatabaseError();
        return value;
      } catch (error) {
        // Without an answer of the database nothing more is sent: it could not be awaited.
        const wasAnswered = !(error instanceof KeyDatabaseError) || error.code !== null;
        if (!isOver && wasAnswered) {
          isOver = await sendOn(client, 'ROLLBACK').then(
            () => true,
            () => false,
          );
        }
        throw error;
      } finally {
        client.removeListener('error', unheard);
        // One whose transaction was not ended is ended itself, and what it wrote with it.
        client.release(isOver ? undefined : true);
      }
    },
  };
}
