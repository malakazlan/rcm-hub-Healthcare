import { randomBytes } from 'node:crypto';
import { run } from '@rcm/schema';
import { Client, type DatabaseError, type QueryResult } from 'pg';
import { keyTarget } from '../index.ts';

/** What this needs of the test server. */
export interface Server {
  url: (database: string, role?: string) => string;
  sql: (database: string, text: string) => string;
}

const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;
export const firmA = uuid('0a');
export const firmB = uuid('0b');
/** Two practices of the first firm and one of the second. */
export const a1 = uuid('a1');
export const a2 = uuid('a2');
export const b1 = uuid('b1');
export const nowhere = uuid('ff');
export const token = (tail: string): string => uuid(tail);

/**
 * A new database of the server as a release makes it, by the words of its command. Only its
 * name is another one, because the stores of a file stand on one server side by side.
 */
export async function keyDatabase(server: Server): Promise<string> {
  const database = `rcm_keys_${randomBytes(4).toString('hex')}`;
  const { superuser, migration } = keyTarget.addresses;
  const said: string[] = [];
  const stream = { write: (line: string) => said.push(line) };
  for (const [word, addresses] of [
    ['roles', { [superuser]: server.url('postgres') }],
    ['migrate', { [migration]: server.url(database, 'rcm_keys_migration') }],
  ] as const) {
    const output = { stdout: stream, stderr: stream };
    const code = await run([word], addresses, output, {}, { ...keyTarget, database });
    if (code !== 0) throw new Error(said.join(''));
  }
  return database;
}

export interface Login {
  query: (text: string, values?: unknown[]) => Promise<QueryResult<Record<string, unknown>>>;
  /** What the database said to a statement: its code and the rule it names, or `taken n`. */
  said: (text: string, values?: unknown[]) => Promise<string>;
}

/** Work with a connection of a role, which is ended with it. */
export async function as<T>(url: string, work: (login: Login) => Promise<T>): Promise<T> {
  const client = new Client({
    connectionString: url,
    connectionTimeoutMillis: 20_000,
    query_timeout: 30_000,
  });
  client.on('error', () => undefined);
  await client.connect();
  const query: Login['query'] = (text, values) => client.query(text, values);
  try {
    return await work({
      query,
      said: async (text, values) => {
        try {
          return `taken ${String((await query(text, values)).rowCount)}`;
        } catch (error) {
          const { code, constraint } = error as DatabaseError;
          if (code === undefined) throw error;
          return constraint === undefined ? code : `${code} ${constraint}`;
        }
      },
    });
  } finally {
    await client.end();
  }
}
