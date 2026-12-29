export type SealedObjectReason =
  'bad_key' | 'bad_binding' | 'too_large' | 'bad_format' | 'integrity';

const messages: Readonly<Record<SealedObjectReason, string>> = {
  bad_key: 'sealed object: not a key of 32 bytes',
  bad_binding: 'sealed object: its firm, practice and token are not uuids',
  too_large: 'sealed object: the source is longer than an object may be',
  bad_format: 'sealed object: not a header of a known format',
  integrity: 'sealed object: the bytes are not those that were sealed for this object',
};

/** Says which kind of problem it was, and nothing of the bytes, the key or the binding. */
export class SealedObjectError extends Error {
  override readonly name = 'SealedObjectError';
  readonly reason: SealedObjectReason;

  constructor(reason: SealedObjectReason) {
    super(messages[reason]);
    this.reason = reason;
  }
}
