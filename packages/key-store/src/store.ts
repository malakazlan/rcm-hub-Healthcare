import { createSecretKey, randomBytes, type KeyObject } from 'node:crypto';
import {
  KeyWrapError,
  rewrap,
  unwrap,
  wrap,
  type About,
  type Kind,
  type Wrapping,
} from '@rcm/key-wrap';
import { KeyDatabaseError, type KeyDatabase, type Query, type Why } from './database.ts';
import { namesOf, uuidOf, type Whose } from './input.ts';
import type { Root } from './root.ts';

/**
 * Why nothing was done. `not_found` is the reason for a key that is another's, that is
 * destroyed, or that does not open. After `unavailable` nobody here knows whether a
 * change was kept: the connection can have been lost before the answer.
 */
export type Reason =
  | 'exists'
  | 'not_found'
  | 'not_allowed'
  | 'destroyed'
  /** The version of the root that is asked for is not held. */
  | 'no_root'
  /** The database did not do it. */
  | 'unavailable';

/**
 * What `not_found` was: no such key, or one that is there and does not open. It is for the
 * log of whoever calls the store, and never for the one who asked. After `leafKeys` and
 * `platformHashKeys` the number of statements does not tell it either.
 *
 * Elsewhere it does, and that is a limit. An object's key that does not open takes more
 * statements than one that is not there. `newObjectKey` takes one for the token of another
 * firm's object, and two for a free token with a firm or practice that is not there. And
 * `newObjectKey` and `createPractice` show that an identifier is taken elsewhere: what would
 * have been made is not found.
 */
export type Cause = 'absent' | 'unopenable';

export type Refusal =
  | { ok: false; reason: 'not_found'; cause: Cause }
  /** `why` is for the log of the caller too. */
  | { ok: false; reason: 'unavailable'; why: Why }
  | { ok: false; reason: Exclude<Reason, 'not_found' | 'unavailable'> };

export type Answer<T = object> = Promise<({ ok: true } & T) | Refusal>;

/** Whose object it is, and which: a practice's, a firm's, or an operator's without both. */
export interface ObjectName {
  firm?: string;
  practice?: string;
  objectToken: string;
}

export interface ObjectReference extends ObjectName {
  reference: string;
}

/**
 * The new key, or why there is none. `exists` comes with the reference of the key that the
 * object has, never with the key: a caller whose first call was not answered finds it so.
 */
export type NewObjectKey =
  { ok: true; reference: string; key: Uint8Array } | (Refusal & { reference?: string });

/** The versions of a key that are in use. */
export interface LeafKeys {
  keys: (version: number) => KeyObject | undefined;
  newest: number;
}

export interface KeyStore {
  /** Makes the platform's key and its hash key. */
  createPlatform: () => Answer;
  /** Makes the key of a firm, and under it its data key and its hash key. */
  createFirm: (firm: string) => Answer;
  /** Makes the key of a practice under that of its firm. */
  createPractice: (firm: string, practice: string) => Answer;
  /** Makes the one key of an object. The 32 bytes are the caller's to overwrite after use. */
  newObjectKey: (named: ObjectName) => Promise<NewObjectKey>;
  openObjectKey: (named: ObjectReference) => Answer<{ key: Uint8Array }>;
  /** Wraps the key of a firm's object by the key of one of its practices, once. */
  moveObjectKeyToPractice: (named: Required<ObjectReference>) => Answer;
  destroyObjectKey: (named: ObjectReference) => Answer;
  leafKeys: (firm: string) => Answer<{ data: LeafKeys; hash: LeafKeys }>;
  platformHashKeys: () => Answer<{ hash: LeafKeys }>;
}

/** Ends a transaction with an answer. It does not leave this file. */
class Stop extends Error {
  readonly answer: Refusal;

  constructor(why: Cause | Exclude<Reason, 'not_found' | 'unavailable'>) {
    super(why);
    this.answer =
      why === 'absent' || why === 'unopenable'
        ? { ok: false, reason: 'not_found', cause: why }
        : { ok: false, reason: why };
  }
}

/** One transaction, and the bytes of keys that are overwritten at its end. */
interface Call {
  query: Query;
  keep: (key: Uint8Array) => Uint8Array;
}

const keyLength = 32;
const uniqueViolation = '23505';
const platform: Whose = { firm: null, practice: null };
const levelOf = ({ firm, practice }: Whose): 'platform' | 'firm' | 'practice' =>
  practice !== null ? 'practice' : firm !== null ? 'firm' : 'platform';

/** The name of a key before its version. With the version it is what the key is bound to. */
const names = {
  platform: 'platform-key',
  firm: 'firm-key',
  practice: 'practice-key',
  data: 'data',
  hash: 'hash',
  platform_hash: 'platform-hash',
} as const;

const aboutOf = (kind: Kind, { firm, practice }: Whose, reference: string): About => ({
  kind,
  ...(firm === null ? {} : { firm }),
  ...(practice === null ? {} : { practice }),
  reference: Buffer.from(reference),
});
const aboutVersion = (kind: keyof typeof names, whose: Whose, version: number): About =>
  aboutOf(kind, whose, `${names[kind]}/${String(version)}`);
const aboutObject = (whose: Whose, objectToken: string, reference: string): About =>
  aboutOf('object', whose, `object/${objectToken}/${reference}`);

/** What is wrapped as something else, or by another key, does not open. */
function opening(work: () => Uint8Array): Uint8Array {
  try {
    return work();
  } catch (error) {
    if (error instanceof KeyWrapError) throw new Stop('unopenable');
    throw error;
  }
}
const opened = (by: Wrapping, about: About, wrapped: Uint8Array): Uint8Array =>
  opening(() => unwrap(() => by.key, about, wrapped));

/** The rows of wrapping keys of each level, by the names that the level has. */
const ofLevel = {
  platform: "kind = 'platform'",
  firm: "kind = 'firm' AND firm = $1",
  practice: "kind = 'practice' AND firm = $1 AND practice = $2",
} as const;

/** One object, named in full. A name that does not fit finds nothing, as an unknown one does. */
const theObject = `key_reference = $1 AND object_token = $2
  AND firm IS NOT DISTINCT FROM $3 AND practice IS NOT DISTINCT FROM $4`;

export function keyStore({ database, root }: { database: KeyDatabase; root: Root }): KeyStore {
  /** Runs a call in one transaction, and overwrites every key that it held but did not give. */
  async function run<T extends object>(work: (call: Call) => Promise<T>): Answer<T> {
    for (let isSecond = false; ; isSecond = true) {
      const held = new Set<Uint8Array>();
      let given: Uint8Array | undefined;
      const keep = (key: Uint8Array): Uint8Array => {
        held.add(key);
        return key;
      };
      try {
        const done = await database.transaction((query) => work({ query, keep }));
        ({ key: given } = done as { key?: Uint8Array });
        return { ok: true, ...done };
      } catch (error) {
        if (error instanceof Stop) return error.answer;
        if (!(error instanceof KeyDatabaseError)) throw error;
        // Another call made the same at the same time, and was kept: now it is found.
        if (error.code !== uniqueViolation || isSecond) {
          return { ok: false, reason: 'unavailable', why: error.why };
        }
      } finally {
        for (const key of held) if (key !== given) key.fill(0);
      }
    }
  }

  /** The root of a version. An error of its own is not passed on: it could hold the key. */
  function rootKey(version: number): Wrapping {
    let key;
    try {
      key = root.keys(version);
    } catch {
      throw new Stop('no_root');
    }
    if (key === undefined) throw new Stop('no_root');
    return { level: 'root', version, key };
  }

  /**
   * A key that wraps others, opened: this version of it, or the newest. A version is asked
   * for by what it wraps, which does not open when that version is gone.
   */
  async function wrappingKey(
    call: Call,
    whose: Whose,
    version: number | null,
    without: Cause = version === null ? 'absent' : 'unopenable',
  ): Promise<Wrapping> {
    const level = levelOf(whose);
    const values = [whose.firm, whose.practice].filter((one) => one !== null);
    const at = `$${String(values.length + 1)}::integer`;
    const [row] = await call.query<{ version: number; wrapped: Uint8Array; by: number }>(
      `SELECT version, wrapped, wrapped_by_version AS by FROM keys.wrapping_key
        WHERE ${ofLevel[level]} AND state = 'in_use' AND (${at} IS NULL OR version = ${at})
        ORDER BY version DESC LIMIT 1`,
      [...values, version],
    );
    if (row === undefined) throw new Stop(without);
    const above =
      level === 'practice'
        ? await wrappingKey(call, { ...whose, practice: null }, row.by)
        : rootKey(row.by);
    const key = opened(above, aboutVersion(level, whose, row.version), row.wrapped);
    return { level, version: row.version, key: call.keep(key) };
  }

  /** Makes version 1 of a wrapping key. */
  async function addWrappingKey(call: Call, whose: Whose, by: Wrapping): Promise<Wrapping> {
    const level = levelOf(whose);
    const key = call.keep(randomBytes(keyLength));
    const wrapped = wrap(by, aboutVersion(level, whose, 1), key);
    await call.query(
      `INSERT INTO keys.wrapping_key (kind, firm, practice, version, wrapped, wrapped_by_version)
       VALUES ($1, $2, $3, 1, $4, $5)`,
      [level, whose.firm, whose.practice, wrapped, by.version],
    );
    return { level, version: 1, key };
  }

  type Leaf = 'data' | 'hash' | 'platform_hash';

  /** Makes version 1 of a leaf key. */
  async function addLeafKey(call: Call, kind: Leaf, whose: Whose, by: Wrapping): Promise<void> {
    const key = call.keep(randomBytes(keyLength));
    const wrapped = wrap(by, aboutVersion(kind, whose, 1), key);
    await call.query(
      `INSERT INTO keys.leaf_key (kind, firm, version, wrapped, wrapped_by_version)
       VALUES ($1, $2, 1, $3, $4)`,
      [kind, whose.firm, wrapped, by.version],
    );
  }

  /** Whether there was ever such a key: a destroyed one is not made a second time. */
  async function refuseSecond(call: Call, whose: Whose): Promise<void> {
    const found = await call.query(
      'SELECT FROM keys.wrapping_key WHERE kind = $1 AND firm IS NOT DISTINCT FROM $2 LIMIT 1',
      [levelOf(whose), whose.firm],
    );
    if (found.length > 0) throw new Stop('exists');
  }

  /** Every version in use of these leaf keys. All of them open, or none is given. */
  async function leaves<const Kinds extends readonly Leaf[]>(
    call: Call,
    kinds: Kinds,
    whose: Whose,
  ): Promise<{ [Index in keyof Kinds]: LeafKeys }> {
    interface Row {
      kind: Leaf;
      version: number;
      wrapped: Uint8Array;
      by: number;
    }
    const rows = await call.query<Omit<Row, 'wrapped'> & { wrapped: Uint8Array | null }>(
      `SELECT kind, version, wrapped, wrapped_by_version AS by FROM keys.leaf_key
        WHERE kind = ANY ($1) AND firm IS NOT DISTINCT FROM $2`,
      [kinds, whose.firm],
    );
    // A destroyed key leaves its row without the bytes.
    const inUse = rows.filter((row): row is Row => row.wrapped !== null);
    // The kinds are made together and no row is ever deleted: with anything of the firm
    // there, a kind without a row was lost.
    const isLost = kinds.some((kind) => !rows.some((row) => row.kind === kind));
    if (inUse.length === 0) {
      // As many statements for a firm that is not there as for one whose key does not open.
      await wrappingKey(call, whose, null, isLost && rows.length > 0 ? 'unopenable' : 'absent');
    }
    const above = new Map<number, Wrapping>();
    const found = new Map(kinds.map((kind) => [kind, new Map<number, KeyObject>()]));
    for (const { kind, version, wrapped, by } of inUse) {
      // One row that does not open shuts every leaf key of the firm. That is on purpose: a
      // version that was left out would be missed by what it had made.
      const wrapping = above.get(by) ?? (await wrappingKey(call, whose, by));
      above.set(by, wrapping);
      const key = call.keep(opened(wrapping, aboutVersion(kind, whose, version), wrapped));
      found.get(kind)?.set(version, createSecretKey(key));
    }
    if (isLost) throw new Stop('unopenable');
    const given = kinds.map((kind): LeafKeys => {
      const versions = found.get(kind) ?? new Map<number, KeyObject>();
      if (versions.size === 0) throw new Stop('absent');
      return { keys: (version) => versions.get(version), newest: Math.max(...versions.keys()) };
    });
    return given as { [Index in keyof Kinds]: LeafKeys };
  }

  return Object.freeze<KeyStore>({
    createPlatform: () =>
      run(async (call) => {
        await refuseSecond(call, platform);
        const own = await addWrappingKey(call, platform, rootKey(root.newest));
        await addLeafKey(call, 'platform_hash', platform, own);
        return {};
      }),

    async createFirm(firm) {
      const whose = { firm: uuidOf(firm, 'firm'), practice: null };
      return run(async (call) => {
        await refuseSecond(call, whose);
        const own = await addWrappingKey(call, whose, rootKey(root.newest));
        await addLeafKey(call, 'data', whose, own);
        await addLeafKey(call, 'hash', whose, own);
        return {};
      });
    },

    async createPractice(firm, practice) {
      const whose = { firm: uuidOf(firm, 'firm'), practice: uuidOf(practice, 'practice') };
      return run(async (call) => {
        const [held] = await call.query<{ firm: string }>(
          "SELECT firm FROM keys.wrapping_key WHERE kind = 'practice' AND practice = $1 LIMIT 1",
          [whose.practice],
        );
        // Asked for before it is judged, so that a practice of another firm is answered
        // after as many statements as a firm that is not there.
        const by = await wrappingKey(call, { ...whose, practice: null }, null);
        if (held !== undefined) throw new Stop(held.firm === whose.firm ? 'exists' : 'absent');
        await addWrappingKey(call, whose, by);
        return {};
      });
    },

    async newObjectKey(named) {
      const { objectToken, ...whose } = namesOf(named, ['objectToken']);
      const answer = await run(async (call) => {
        // One row, whether the object has a key or not.
        const [row] = (await call.query(
          `SELECT pg_catalog.uuidv7() AS reference, k.key_reference AS taken, k.firm, k.practice
             FROM (VALUES (1)) one LEFT JOIN keys.object_key k ON k.object_token = $1`,
          [objectToken],
        )) as [Whose & { reference: string; taken: string | null }];
        if (row.taken !== null) {
          const isTheirs = row.firm === whose.firm && row.practice === whose.practice;
          if (!isTheirs) throw new Stop('absent');
          return { reference: row.taken, key: undefined };
        }
        const { reference } = row;
        const by = await wrappingKey(call, whose, null);
        const key = call.keep(randomBytes(keyLength));
        const wrapped = wrap(by, aboutObject(whose, objectToken, reference), key);
        await call.query(
          `INSERT INTO keys.object_key (key_reference, object_token, firm, practice,
                                        wrapped_key, wrapped_by, wrapping_key_version)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [reference, objectToken, whose.firm, whose.practice, wrapped, by.level, by.version],
        );
        return { reference, key };
      });
      if (!answer.ok) return answer;
      const { reference, key } = answer;
      return key === undefined
        ? { ok: false, reason: 'exists', reference }
        : { ok: true, reference, key };
    },

    async openObjectKey(named) {
      const { reference, objectToken, ...whose } = namesOf(named, ['reference', 'objectToken']);
      return run(async (call) => {
        const [row] = await call.query<{ wrapped: Uint8Array; by: number }>(
          `SELECT wrapped_key AS wrapped, wrapping_key_version AS by FROM keys.object_key
            WHERE ${theObject} AND state = 'in_use'`,
          [reference, objectToken, whose.firm, whose.practice],
        );
        if (row === undefined) throw new Stop('absent');
        const by = await wrappingKey(call, whose, row.by);
        const about = aboutObject(whose, objectToken, reference);
        return { key: call.keep(opened(by, about, row.wrapped)) };
      });
    },

    async moveObjectKeyToPractice(named) {
      const required = ['reference', 'firm', 'practice', 'objectToken'] as const;
      const { reference, objectToken, ...whose } = namesOf(named, required);
      const ofFirm = { ...whose, practice: null };
      return run(async (call) => {
        // A second time only when another call moved or destroyed it in between, and there
        // is no way back from either: then it is answered by what it has become.
        for (;;) {
          const [row] = await call.query<{ wrapped: Uint8Array; by: number; level: string }>(
            `SELECT wrapped_key AS wrapped, wrapping_key_version AS by, wrapped_by AS level
               FROM keys.object_key
              WHERE key_reference = $1 AND object_token = $2 AND firm = $3 AND state = 'in_use'`,
            [reference, objectToken, whose.firm],
          );
          if (row === undefined) throw new Stop('absent');
          if (row.level !== 'firm') throw new Stop('not_allowed');
          const from = await wrappingKey(call, ofFirm, row.by);
          const to = await wrappingKey(call, whose, null);
          const wrapped = opening(() =>
            rewrap(
              () => from.key,
              aboutObject(ofFirm, objectToken, reference),
              row.wrapped,
              to,
              aboutObject(whose, objectToken, reference),
            ),
          );
          const moved = await call.query(
            `UPDATE keys.object_key
                SET wrapped_key = $2, wrapped_by = 'practice', practice = $3,
                    wrapping_key_version = $4
              WHERE key_reference = $1 AND wrapped_by = 'firm' AND state = 'in_use'
              RETURNING 1`,
            [reference, wrapped, whose.practice, to.version],
          );
          if (moved.length > 0) return {};
        }
      });
    },

    async destroyObjectKey(named) {
      const { reference, objectToken, firm, practice } = namesOf(named, [
        'reference',
        'objectToken',
      ]);
      const values = [reference, objectToken, firm, practice];
      return run(async ({ query }) => {
        const destroyed = await query(
          `UPDATE keys.object_key SET wrapped_key = NULL, state = 'destroyed'
            WHERE ${theObject} AND state = 'in_use' RETURNING 1`,
          values,
        );
        if (destroyed.length > 0) return {};
        const found = await query(`SELECT FROM keys.object_key WHERE ${theObject}`, values);
        throw new Stop(found.length > 0 ? 'destroyed' : 'absent');
      });
    },

    async leafKeys(firm) {
      const whose = { firm: uuidOf(firm, 'firm'), practice: null };
      return run(async (call) => {
        const [data, hash] = await leaves(call, ['data', 'hash'], whose);
        return { data, hash };
      });
    },

    platformHashKeys: () =>
      run(async (call) => {
        const [hash] = await leaves(call, ['platform_hash'], platform);
        return { hash };
      }),
  });
}
