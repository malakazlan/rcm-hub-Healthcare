import { createHash, createSecretKey, randomUUID, type Hash, type KeyObject } from 'node:crypto';
import type { Transaction } from '@rcm/data';
import { ObjectStoreError, type ObjectStore, type ObjectStoreReason } from '@rcm/object-store';
import {
  seal,
  SealedObjectError,
  unseal,
  type Binding,
  type SealedObjectReason,
} from '@rcm/sealed-object';
import type { DiscardPorts } from './discard-object.ts';
import { FileServiceError, type FileServiceReason } from './error.ts';
import type { KeyRefusal, ObjectKeys, Why } from './keys.ts';

export interface FileServicePorts {
  store: ObjectStore;
  keys: ObjectKeys;
}

export interface ObjectToStore {
  /** The table that owns the object, without its schema, and the row in it. */
  owner: { type: string; id: string };
  /** Null for an object that belongs to no single practice: the firm's key wraps it. */
  practice: string | null;
  actor: Why['actor'];
}

/** An object that is sealed and in the store, and in no row yet. */
export interface Sealed {
  objectToken: string;
  location: string;
  /** The bytes in the store, sealed. */
  size: number;
  /** The SHA-256 of the clear bytes. */
  contentHash: Uint8Array;
  keyReference: string;
}

export interface Stored extends Sealed {
  id: string;
}

/** An object in the store, by what its row says of it. */
export interface InStore extends Binding {
  contentHash: Uint8Array;
  keyReference: string;
}

/**
 * What the writing and the opening of an object need of a transaction: that of a person or of a
 * step alike, and the context of a handler.
 */
export interface ObjectWriting extends Pick<Transaction, 'query'> {
  principal: Pick<Transaction['principal'], 'firmId'>;
}

/** The one way to put bytes away as an object and to have them back. */
export interface FileService {
  /**
   * Seals the source under a new key, puts it in the store and writes its row, in the
   * caller's transaction. The caller writes the row of the owner after it, in the same one.
   * The call for the key and the whole write run inside that transaction and must respect
   * its limits (of rcm_application: 5 s idle, 15 s in all). So the source is a local file,
   * and never a stream from the network.
   */
  storeObject: (
    tx: ObjectWriting,
    named: ObjectToStore,
    source: AsyncIterable<Uint8Array>,
  ) => Promise<Stored>;
  /**
   * The clear bytes of an object the scope may see. They outlive the transaction. What was
   * read is the object only when the reading ends without an error. The call for the key,
   * and the whole read of a caller that reads before it returns, run inside the caller's
   * transaction and must respect its limits, as in `storeObject`. The check of module 41
   * reads outside a transaction and marks within a short one.
   */
  openObject: (
    tx: ObjectWriting,
    id: string,
    actor: Why['actor'],
  ) => Promise<AsyncIterable<Uint8Array>>;
  /**
   * Reads a whole object and notes when it was found sound. One that is not is withheld from
   * then on. The row is locked at the end, in the place of its table in the lock order. One
   * transaction checks one object: the 90-day check opens one for each.
   */
  checkObject: (tx: Transaction, id: string, actor: Why['actor']) => Promise<'ok' | 'withheld'>;
}

const table = 'files.stored_object';

const ofStore: Readonly<Record<ObjectStoreReason, FileServiceReason>> = {
  io: 'store_unavailable',
  not_found: 'lost',
  exists: 'defect',
  bad_location: 'defect',
  bad_root: 'defect',
};
const ofSealing: Readonly<Record<SealedObjectReason, FileServiceReason>> = {
  too_large: 'too_large',
  integrity: 'integrity',
  bad_format: 'integrity',
  bad_key: 'defect',
  bad_binding: 'defect',
};
/** What a caller learns when no key is had: for a new object, and for one that is there. */
const ofNewKey: Readonly<Record<KeyRefusal['reason'], FileServiceReason>> = {
  unavailable: 'keys_unavailable',
  not_allowed: 'keys_unavailable',
  bad_request: 'keys_unavailable',
  // The firm or the practice has no key, or a fresh token is taken: neither can be.
  not_found: 'defect',
  exists: 'defect',
  destroyed: 'defect',
};
const ofOpenKey: Readonly<Record<KeyRefusal['reason'], FileServiceReason>> = {
  ...ofNewKey,
  // Without its key an object is as good as gone.
  not_found: 'not_found',
  destroyed: 'not_found',
};

/** Where the object of a token is. The database makes the same of it in the row. */
export const locationOf = (objectToken: string): string =>
  `${objectToken.slice(0, 2)}/${objectToken}`;

/** The error to throw on: ours for one of the store or the sealing, else the source's own. */
export function told(error: unknown): unknown {
  if (error instanceof ObjectStoreError) return new FileServiceError(ofStore[error.reason]);
  if (error instanceof SealedObjectError) return new FileServiceError(ofSealing[error.reason]);
  return error;
}

/** The key as the runtime holds it. One that was given as bytes is overwritten here. */
function taken(key: Uint8Array | KeyObject): KeyObject {
  if (!(key instanceof Uint8Array)) return key;
  try {
    return createSecretKey(key);
  } finally {
    key.fill(0);
  }
}

/** The source as it is, with its bytes in the hash. */
async function* hashed(source: AsyncIterable<Uint8Array>, hash: Hash): AsyncGenerator<Uint8Array> {
  for await (const chunk of source) {
    hash.update(chunk);
    yield chunk;
  }
}

/** The clear bytes, which end in an error unless they are all of what was stored. */
async function* verified(
  clear: AsyncIterable<Uint8Array>,
  contentHash: Uint8Array,
): AsyncGenerator<Uint8Array> {
  const hash = createHash('sha256');
  try {
    yield* hashed(clear, hash);
  } catch (error) {
    throw told(error);
  }
  if (!hash.digest().equals(contentHash)) throw new FileServiceError('integrity');
}

/**
 * Seals the source under a new key and puts it in the store. It writes no row: whoever cannot
 * write one afterwards discards the object.
 */
export async function sealToStore(
  {
    store,
    keys,
  }: Omit<FileServicePorts, 'keys'> & {
    keys: ObjectKeys & Partial<DiscardPorts['keys']>;
  },
  { firm, practice, actor }: Pick<Binding, 'firm' | 'practice'> & Pick<Why, 'actor'>,
  source: AsyncIterable<Uint8Array>,
): Promise<Sealed> {
  // Both are made here and are in no input: nobody chooses where an object goes.
  const objectToken = randomUUID();
  const location = locationOf(objectToken);
  const binding: Binding = { firm, practice, objectToken };

  const made = await keys.newKey({ ...binding, actor, reason: 'write' });
  if (!made.ok) throw new FileServiceError(ofNewKey[made.reason]);
  const key = taken(made.key);

  const hash = createHash('sha256');
  try {
    const { size } = await store.put(location, seal(key, binding, hashed(source, hash)));
    const contentHash = hash.digest();
    return { objectToken, location, size, contentHash, keyReference: made.reference };
  } catch (error) {
    // Its key opens nothing, for a caller that may release one. The error is the one to tell.
    await keys.release?.({ ...binding, actor, reference: made.reference }).catch(() => undefined);
    throw told(error);
  }
}

/** Has the key of an object, and gives its clear bytes as often as they are asked for. */
export async function unsealed(
  { store, keys }: FileServicePorts,
  { firm, practice, objectToken, contentHash, keyReference }: InStore,
  actor: Why['actor'],
): Promise<() => AsyncGenerator<Uint8Array>> {
  const binding: Binding = { firm, practice, objectToken };
  const answer = await keys.openKey({
    ...binding,
    actor,
    reason: 'read',
    reference: keyReference,
  });
  if (!answer.ok) throw new FileServiceError(ofOpenKey[answer.reason]);
  const key = taken(answer.key);
  return () => {
    try {
      return verified(unseal(key, binding, store.get(locationOf(objectToken))), contentHash);
    } catch (error) {
      throw told(error);
    }
  };
}

interface Row {
  practice_id: string | null;
  object_token: string;
  content_hash: Uint8Array;
  key_reference: string;
  state: string;
}

export function fileService(ports: FileServicePorts): FileService {
  const { store } = ports;

  async function storeObject(
    tx: ObjectWriting,
    { owner, practice, actor }: ObjectToStore,
    source: AsyncIterable<Uint8Array>,
  ): Promise<Stored> {
    const firm = tx.principal.firmId;
    const sealed = await sealToStore(ports, { firm, practice, actor }, source);
    const { objectToken, location, size, contentHash, keyReference } = sealed;

    // When the caller's transaction is undone after this, the sealed object stays in the
    // store without a row. Nothing can open it, because no row holds the reference of its
    // key, and nothing here removes it: the comparison of the store with the rows lists it
    // (FR-P4-088).
    try {
      const [row] = await tx.query<{ id: string }>(
        `INSERT INTO ${table}
           (firm_id, practice_id, owner_type, owner_id, object_token, size, content_hash, key_reference)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id`,
        [firm, practice, owner.type, owner.id, objectToken, size, contentHash, keyReference],
      );
      if (row === undefined) throw new FileServiceError('defect');
      return { id: row.id, ...sealed };
    } catch (error) {
      // The error of the row is the one to tell.
      await store.delete(location).catch(() => undefined);
      throw error;
    }
  }

  async function openObject(
    tx: ObjectWriting,
    id: string,
    actor: Why['actor'],
  ): Promise<AsyncIterable<Uint8Array>> {
    const [row] = await tx.query<Row>(
      `SELECT practice_id, object_token, content_hash, key_reference, state
         FROM ${table} WHERE id = $1`,
      [id],
    );
    if (row === undefined) throw new FileServiceError('not_found');
    if (row.state === 'discarded') throw new FileServiceError('not_found');
    // Before the key is asked for. A state this code does not know is not served either.
    if (row.state !== 'stored') throw new FileServiceError('withheld');
    const object: InStore = {
      firm: tx.principal.firmId,
      practice: row.practice_id,
      objectToken: row.object_token,
      contentHash: row.content_hash,
      keyReference: row.key_reference,
    };
    return (await unsealed(ports, object, actor))();
  }

  /** Whether all of an object is as it was stored. */
  async function isSound(tx: Transaction, id: string, actor: Why['actor']): Promise<boolean> {
    const reading = (await openObject(tx, id, actor))[Symbol.asyncIterator]();
    try {
      while ((await reading.next()).done !== true);
      return true;
    } catch (error) {
      if (error instanceof FileServiceError && error.reason === 'integrity') return false;
      throw error;
    }
  }

  async function checkObject(
    tx: Transaction,
    id: string,
    actor: Why['actor'],
  ): Promise<'ok' | 'withheld'> {
    let sound: boolean;
    try {
      sound = await isSound(tx, id, actor);
    } catch (error) {
      if (error instanceof FileServiceError && error.reason === 'withheld') return 'withheld';
      throw error;
    }
    await tx.takeLocks([{ table, ids: [id] }]);
    if (!sound) {
      // One that was discarded meanwhile stays so.
      await tx.query(`UPDATE ${table} SET state = 'withheld' WHERE id = $1 AND state = 'stored'`, [
        id,
      ]);
      return 'withheld';
    }
    // Another may have withheld it while this one read: then it stays so.
    const noted = await tx.query(
      `UPDATE ${table} SET last_checked_at = clock_timestamp()
        WHERE id = $1 AND state = 'stored' RETURNING id`,
      [id],
    );
    return noted.length === 1 ? 'ok' : 'withheld';
  }

  return { storeObject, openObject, checkObject };
}
