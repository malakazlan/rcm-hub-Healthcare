export type ObjectStoreReason = 'bad_root' | 'bad_location' | 'exists' | 'not_found' | 'io';

const messages: Readonly<Record<ObjectStoreReason, string>> = {
  bad_root: 'object store: its root is no absolute path of a directory',
  bad_location: 'object store: not a location of an object',
  exists: 'object store: the location is taken',
  not_found: 'object store: no object at the location',
  io: 'object store: the disk failed',
};

/** Says what went wrong, and never at which location. */
export class ObjectStoreError extends Error {
  override readonly name = 'ObjectStoreError';
  readonly reason: ObjectStoreReason;
  /** The system's own code, as `ENOSPC`, when the reason is `io` and it gave one. */
  readonly code: string | null;

  constructor(reason: ObjectStoreReason, code: string | null = null) {
    super(messages[reason]);
    this.reason = reason;
    this.code = code;
  }
}
