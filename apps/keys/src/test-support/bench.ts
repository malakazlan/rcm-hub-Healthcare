import { createSecretKey, randomBytes } from 'node:crypto';
import {
  keyStore,
  keyTarget,
  openKeyDatabase,
  type KeyDatabase,
  type KeyStore,
  type Root,
} from '@rcm/key-store';
import { createRecorder } from '@rcm/logger';
import { run } from '@rcm/schema';
import { identities as real, type Grant } from '../identities.ts';
import { keyService, type KeyService } from '../service.ts';

/** What this needs of the test server. */
export interface Server {
  url: (database: string, role?: string) => string;
  sql: (database: string, text: string) => string;
}

export const uuid = (tail: string): string => `0193a000-0000-7000-8000-${tail.padStart(12, '0')}`;
export const [firmA, firmB, a1, a2, b1, nowhere] = ['a', 'b', 'a1', 'a2', 'b1', 'ff'].map(uuid) as [
  string,
  string,
  string,
  string,
  string,
  string,
];
export const person = uuid('1001');
export const job = uuid('1002');

/** Every operation, for one identity that may do them all. */
export const everything: Record<string, Grant> = {
  tester: {
    operations: [
      'firm.create',
      'practice.create',
      'leaf.fetch',
      'platform_hash.fetch',
      'object.new',
      'object.open',
      'object.move',
    ],
    leaf: ['data', 'hash'],
  },
};

export type Line = Record<string, unknown>;

/** A service whose lines are kept. */
export function serviceOver(
  store: KeyStore,
  {
    identities = real,
    now = () => 0,
  }: { identities?: Record<string, Grant>; now?: () => number } = {},
): { service: KeyService; text: () => string; lines: () => Line[] } {
  let text = '';
  const log = createRecorder({ service: 'keys', build: 'dev' }, (line) => (text += line));
  return {
    service: keyService({ store, identities, log, now }),
    text: () => text,
    lines: () =>
      text
        .split('\n')
        .slice(0, -1)
        .map((line) => JSON.parse(line) as Line),
  };
}

export interface Bench {
  /** The address of its database for the service. */
  url: string;
  database: KeyDatabase;
  store: KeyStore;
  /** The store with something done before each statement, and awaited. */
  over: (before: (text: string, number: number) => unknown) => KeyStore;
  root: Root;
  rootBytes: Buffer;
  sql: (text: string) => string;
  /** Changes one bit of a wrapped key as a superuser can. The same again undoes it. */
  turn: (table: 'leaf_key' | 'wrapping_key' | 'object_key', where: string) => void;
  /** Every wrapped key that is stored. */
  wrapped: () => Buffer[];
  /** Cuts every connection of the service and takes no new one, until it is started. */
  stop: () => void;
  start: () => void;
  end: () => Promise<void>;
}

/** A new database of the keys as a release makes it, and a store over it. */
export async function benchOf(server: Server): Promise<Bench> {
  const name = `rcm_keys_${randomBytes(4).toString('hex')}`;
  const { superuser, migration } = keyTarget.addresses;
  const said: string[] = [];
  const stream = { write: (line: string) => said.push(line) };
  for (const [word, addresses] of [
    ['roles', { [superuser]: server.url('postgres') }],
    ['migrate', { [migration]: server.url(name, 'rcm_keys_migration') }],
  ] as const) {
    const output = { stdout: stream, stderr: stream };
    const code = await run([word], addresses, output, {}, { ...keyTarget, database: name });
    if (code !== 0) throw new Error(said.join(''));
  }
  // The databases of a file stand on one server side by side, under one login.
  server.sql(name, 'ALTER ROLE rcm_key_service CONNECTION LIMIT -1');
  const url = server.url(name, 'rcm_key_service');
  const database = openKeyDatabase({
    connectionString: url,
    connections: 20,
  });
  const rootBytes = randomBytes(32);
  const key = createSecretKey(rootBytes);
  const root: Root = { keys: (version) => (version === 1 ? key : undefined), newest: 1 };
  const sql = (text: string): string => server.sql(name, text);
  return {
    url,
    database,
    store: keyStore({ database, root }),
    over: (before) => keyStore({ database: watched(database, before), root }),
    root,
    rootBytes,
    sql,
    turn: (table, where) => {
      const column = table === 'object_key' ? 'wrapped_key' : 'wrapped';
      sql(`SET session_replication_role = 'replica';
        UPDATE keys.${table} SET ${column} = set_bit(${column}, 300, 1 - get_bit(${column}, 300))
         WHERE ${where}`);
    },
    wrapped: () =>
      sql(`SELECT encode(wrapped, 'hex') FROM keys.wrapping_key
           UNION ALL SELECT encode(wrapped, 'hex') FROM keys.leaf_key
           UNION ALL SELECT encode(wrapped_key, 'hex') FROM keys.object_key`)
        .split('\n')
        .map((line) => Buffer.from(line, 'hex')),
    stop: () => {
      server.sql('postgres', `ALTER DATABASE ${name} ALLOW_CONNECTIONS false`);
      server.sql(
        'postgres',
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${name}'`,
      );
    },
    start: () => {
      server.sql('postgres', `ALTER DATABASE ${name} ALLOW_CONNECTIONS true`);
    },
    end: () => database.end(),
  };
}

const watched = (
  database: KeyDatabase,
  before: (text: string, number: number) => unknown,
): KeyDatabase => ({
  end: () => database.end(),
  transaction: (work) =>
    database.transaction((query) => {
      let number = 0;
      return work(async (text: string, values?: readonly unknown[]) => {
        number += 1;
        await before(text, number);
        return query(text, values);
      });
    }),
});

/** Every form in which bytes could stand in a line. */
export function formsOf(secret: Uint8Array): string[] {
  const bytes = Buffer.from(secret);
  const hex = bytes.toString('hex');
  return [
    hex,
    hex.toUpperCase(),
    bytes.toString('base64').slice(0, 42),
    bytes.toString('base64url').slice(0, 42),
    [...bytes].slice(0, 8).join(','),
  ];
}
