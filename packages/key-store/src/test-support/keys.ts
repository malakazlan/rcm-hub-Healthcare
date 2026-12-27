import { migrate, renderBootstrap } from '@rcm/schema';
import { Client, type DatabaseError, type QueryResult } from 'pg';
import { keyLogins, keyMigrations, keyOwners, keyTables } from '../index.ts';

/** What this needs of the test server. */
export interface Server {
  createDatabase: () => string;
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

/** A new database of the server as a deployment of the key store makes it. */
export async function keyDatabase(server: Server): Promise<string> {
  const name = server.createDatabase();
  server.sql(name, renderBootstrap(keyOwners, keyLogins));
  await migrate({
    url: server.url(name, 'rcm_keys_migration'),
    folder: keyMigrations,
    tables: keyTables,
    owners: keyOwners,
    logins: keyLogins,
    monthsAhead: null,
    scopeKey: false,
  });
  return name;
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
