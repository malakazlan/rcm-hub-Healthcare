import assert from 'node:assert/strict';
import { createSecretKey, randomBytes } from 'node:crypto';
import { inspect } from 'node:util';
import { KeyWrapError, unwrap, wrap, type About, type Level } from '@rcm/key-wrap';
import {
  keyStore,
  openKeyDatabase,
  type KeyDatabase,
  type KeyStore,
  type Query,
  type Root,
} from '../index.ts';
import { as, keyDatabase, type Server } from './keys.ts';
import { formsOf } from './secrets.ts';

/** Roots of these versions, made now, and their bytes, which only a test holds. */
export function rootsOf(...versions: number[]): Root & { bytes: Map<number, Buffer> } {
  const bytes = new Map(versions.map((version) => [version, randomBytes(32)]));
  const keys = new Map([...bytes].map(([version, key]) => [version, createSecretKey(key)]));
  return { keys: (version) => keys.get(version), newest: Math.max(...versions), bytes };
}

/** A key of the store, opened by a second hand: the root, and names written out here. */
export interface Opened {
  what: string;
  key: Buffer;
}

interface Row {
  kind: string;
  firm: string | null;
  practice: string | null;
  name: string;
  version: number;
  wrapped: Buffer;
  by: number;
}

const everyRow = `
  SELECT kind, firm, practice, version, wrapped, wrapped_by_version AS by,
         replace(kind, '_', '-') || CASE WHEN kind LIKE '%hash' THEN '/' ELSE '-key/' END
           || version AS name
    FROM keys.wrapping_key WHERE state = 'in_use'
  UNION ALL
  SELECT kind, firm, NULL, version, wrapped, wrapped_by_version,
         CASE kind WHEN 'data' THEN 'data/' WHEN 'hash' THEN 'hash/' ELSE 'platform-hash/' END
           || version
    FROM keys.leaf_key WHERE state = 'in_use'
  UNION ALL
  SELECT 'object', firm, practice, 0, wrapped_key, wrapping_key_version,
         'object/' || object_token || '/' || key_reference
    FROM keys.object_key WHERE state = 'in_use'`;

const aboutOf = ({
  kind,
  firm,
  practice,
  name,
}: Omit<Row, 'version' | 'wrapped' | 'by'>): About => ({
  kind: kind as About['kind'],
  ...(firm === null ? {} : { firm }),
  ...(practice === null ? {} : { practice }),
  reference: new TextEncoder().encode(name),
});

export interface Bench {
  /** The name of its database. */
  name: string;
  root: ReturnType<typeof rootsOf>;
  store: KeyStore;
  database: KeyDatabase;
  /** The store over another connection source or root, whose answers are listened to as well. */
  over: (options: { database?: KeyDatabase; root?: Root }) => KeyStore;
  /** Every key in use that opens, by what it is, as `firm <uuid> 1` or `object <reference>`. */
  open: () => Promise<Opened[]>;
  /** The one key with these words. */
  keyOf: (what: string) => Promise<Buffer>;
  /** Adds a later version of a key by hand, as a rotation would, and returns the key. */
  add: (
    about: {
      kind: 'firm' | 'practice' | 'data' | 'hash' | 'platform_hash';
      firm?: string;
      practice?: string;
    },
    version: number,
    by: { level: Level; version: number },
  ) => Promise<Buffer>;
  /** Statements of the superuser. */
  sql: (text: string) => string;
  service: string;
  /** Everything the store said, but for the keys it was asked for. */
  said: string[];
  /** The bytes of every key the store gave out. */
  given: Buffer[];
  end: () => Promise<void>;
}

/** Writes down what a store says. A key it gives out is taken out first, and kept apart. */
function heard(store: KeyStore, said: string[], given: Buffer[]): KeyStore {
  const functions = Object.entries(store).map(([name, call]) => [
    name,
    async (...input: unknown[]): Promise<unknown> => {
      try {
        const answer = await (call as (...input: unknown[]) => Promise<object>)(...input);
        const { key, ...rest } = answer as { key?: Uint8Array };
        if (key !== undefined) given.push(Buffer.from(key));
        for (const leaf of Object.values<{ keys?: Root['keys']; newest?: number }>(rest)) {
          for (let version = 1; version <= (leaf.newest ?? 0); version += 1) {
            const one = leaf.keys?.(version);
            if (one !== undefined) given.push(one.export());
          }
        }
        said.push(inspect(rest, { depth: null, showHidden: true }));
        return answer;
      } catch (error) {
        said.push(inspect(error, { depth: null, showHidden: true }));
        throw error;
      }
    },
  ]);
  return Object.fromEntries(functions) as KeyStore;
}

/** A key store over a database of its own, and what a test needs beside it. */
export async function benchOf(server: Server, root = rootsOf(1)): Promise<Bench> {
  const name = await keyDatabase(server);
  // The stores of a file stand on one server side by side, and a test looks into them with
  // connections of its own: the login's limit of connections is not what is tested.
  server.sql(name, 'ALTER ROLE rcm_key_service CONNECTION LIMIT -1');
  const service = server.url(name, 'rcm_key_service');
  const database = openKeyDatabase({
    connectionString: service,
    connections: 10,
    // Many calls at once on a busy machine: how long one waits is not what is tested.
    waitForConnection: 60_000,
    waitForAnswer: 30_000,
  });
  const said: string[] = [];
  const given: Buffer[] = [];
  const over: Bench['over'] = (options) =>
    heard(
      keyStore({ database, root: { keys: root.keys, newest: root.newest }, ...options }),
      said,
      given,
    );

  const open: Bench['open'] = () =>
    as(service, async ({ query }) => {
      const rows = (await query(everyRow)).rows as unknown as Row[];
      const found = new Map<string, Buffer>();
      const whose = (row: Pick<Row, 'kind' | 'firm' | 'practice'>, version: number): string =>
        `${row.kind} ${row.practice ?? row.firm ?? '-'} ${String(version)}`;
      const keyOf = (row: Row): Buffer => {
        const known = found.get(whose(row, row.version));
        if (known !== undefined && row.kind !== 'object') return known;
        const wrapper = (level: Level, version: number): Buffer | undefined => {
          if (version !== row.by) return undefined;
          if (level === 'root') return root.bytes.get(version);
          const above = rows.find(
            (one) =>
              one.kind === level &&
              one.version === version &&
              (level === 'platform' || one.firm === row.firm) &&
              (level !== 'practice' || one.practice === row.practice),
          );
          return above && keyOf(above);
        };
        const key = Buffer.from(unwrap(wrapper, aboutOf(row), row.wrapped));
        if (row.kind !== 'object') found.set(whose(row, row.version), key);
        return key;
      };
      return rows.flatMap((row) => {
        const isObject = row.kind === 'object';
        const what = isObject ? `object ${row.name.split('/')[2] ?? ''}` : whose(row, row.version);
        try {
          return [{ what, key: keyOf(row) }];
        } catch (error) {
          // A test that changed the bytes of a row: it is no key any more.
          if (error instanceof KeyWrapError) return [];
          throw error;
        }
      });
    });
  const keyOf: Bench['keyOf'] = async (what) => {
    const found = (await open()).filter((one) => one.what === what);
    assert.equal(found.length, 1, what);
    return found[0]?.key ?? Buffer.alloc(0);
  };

  return {
    name,
    root,
    store: over({}),
    database,
    over,
    open,
    keyOf,
    async add({ kind, firm = null, practice = null }, version, by) {
      const above =
        by.level === 'root'
          ? root.bytes.get(by.version)
          : await keyOf(`${by.level} ${firm ?? '-'} ${String(by.version)}`);
      assert.ok(above);
      const names = { firm: 'firm-key', practice: 'practice-key', platform_hash: 'platform-hash' };
      const [, base = kind] = Object.entries(names).find(([one]) => one === kind) ?? [];
      const key = randomBytes(32);
      const about = aboutOf({ kind, firm, practice, name: `${base}/${String(version)}` });
      const wrapped = wrap({ ...by, key: above }, about, key);
      const isWrapping = kind === 'firm' || kind === 'practice';
      const statement = isWrapping
        ? `INSERT INTO keys.wrapping_key (kind, firm, version, wrapped, wrapped_by_version, practice)
           VALUES ($1, $2, $3, $4, $5, $6)`
        : `INSERT INTO keys.leaf_key (kind, firm, version, wrapped, wrapped_by_version)
           VALUES ($1, $2, $3, $4, $5)`;
      await as(service, ({ query }) =>
        query(statement, [
          kind,
          firm,
          version,
          Buffer.from(wrapped),
          by.version,
          ...(isWrapping ? [practice] : []),
        ]),
      );
      return key;
    },
    sql: (text) => server.sql(name, text),
    service,
    said,
    given,
    end: () => database.end(),
  };
}

/** Refuses a text that holds one of the keys, in any form. */
export function holdsNone(text: string, keys: Uint8Array[], what: string): void {
  for (const form of keys.flatMap(formsOf)) assert.ok(!text.includes(form), `${what} holds a key`);
}

/**
 * The same connection source with something done around each statement: before it, with its
 * number in the transaction, from 1, and after it.
 */
export const between = (
  database: KeyDatabase,
  { before, after }: { before?: (text: string) => void; after?: (number: number) => void },
): KeyDatabase => ({
  end: () => database.end(),
  transaction: (work) =>
    database.transaction((query) => {
      let number = 0;
      return work((async (text: string, values?: readonly unknown[]) => {
        before?.(text);
        const rows = await query(text, values);
        number += 1;
        after?.(number);
        return rows;
      }) as Query);
    }),
});

/** How many statements a call sent, beside its answer. */
export async function counted<T>(
  bench: Bench,
  call: (store: KeyStore) => Promise<T>,
): Promise<{ answer: T; statements: number }> {
  let statements = 0;
  const database = between(bench.database, { before: () => (statements += 1) });
  const answer = await call(bench.over({ database }));
  return { answer, statements };
}

/**
 * The contents of every 32 bytes, or of as many as are named, that were overwritten with noughts while the work ran. The
 * runtime's own `fill` is watched, so that the store needs no door for this.
 */
export async function wiped(work: () => unknown, length = 32): Promise<Buffer[]> {
  const contents: Buffer[] = [];
  // A buffer has a `fill` of its own, before that of every array of bytes.
  const places = [Buffer.prototype, Object.getPrototypeOf(Uint8Array.prototype) as object];
  const before = places.map((place) => Object.getOwnPropertyDescriptor(place, 'fill'));
  places.forEach((place, index) => {
    const fill = before[index]?.value as (...given: unknown[]) => unknown;
    Object.defineProperty(place, 'fill', {
      ...before[index],
      value(this: Uint8Array, ...given: unknown[]) {
        if (this.length === length && given[0] === 0) contents.push(Buffer.from(this));
        return Reflect.apply(fill, this, given);
      },
    });
  });
  try {
    await work();
  } finally {
    places.forEach((place, index) => {
      Object.defineProperty(place, 'fill', before[index] ?? {});
    });
  }
  return contents;
}

export const hexOf = (keys: Uint8Array[]): string[] =>
  keys.map((key) => Buffer.from(key).toString('hex')).sort();
