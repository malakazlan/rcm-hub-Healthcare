import { ObjectStoreError, type ObjectStore } from '@rcm/object-store';
import { FileServiceError } from './error.ts';
import { locationOf, told } from './file-service.ts';
import type { KeyName, KeyRefusal, Why } from './keys.ts';

/** Which object is discarded, by its token and the reference of its key, and for whom. */
export interface ObjectToDiscard extends KeyName {
  reference: string;
  actor: Why['actor'];
}

export interface DiscardPorts {
  store: Pick<ObjectStore, 'delete'>;
  keys: {
    /** Destroys the key, after which no copy of the object can be opened. */
    release: (named: ObjectToDiscard) => Promise<{ ok: true } | KeyRefusal>;
  };
}

/**
 * Removes the bytes of an object and releases its key. It touches no row: it is for an object
 * that no row owns any more, once the transaction that says so is committed, or for one whose
 * row was never committed. Each of the two is tried whatever became of the other. It can be
 * called again: bytes and a key that are gone already are what it is for.
 */
export async function discardObject(
  { store, keys }: DiscardPorts,
  object: ObjectToDiscard,
): Promise<void> {
  const removal = await store.delete(locationOf(object.objectToken)).then(
    () => null,
    (error: unknown) =>
      error instanceof ObjectStoreError && error.reason === 'not_found' ? null : { error },
  );
  const answer = await keys.release(object);
  if (removal !== null) throw told(removal.error);
  if (answer.ok || answer.reason === 'not_found' || answer.reason === 'destroyed') return;
  throw new FileServiceError(answer.reason === 'exists' ? 'defect' : 'keys_unavailable');
}
