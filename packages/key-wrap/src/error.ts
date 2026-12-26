export type KeyWrapErrorReason = 'no_key' | 'not_this_key' | 'malformed' | 'not_allowed';

const messages: Readonly<Record<KeyWrapErrorReason, string>> = {
  no_key: 'key wrap: the key that wraps it could not be had',
  not_this_key: 'key wrap: the stored bytes do not open as this key',
  malformed: 'key wrap: not a wrapped key of a known format',
  not_allowed: 'key wrap: no such key is wrapped by a key of that level',
};

/** Says which kind of problem it was, and nothing of the keys, the stored bytes or the name. */
export class KeyWrapError extends Error {
  override readonly name = 'KeyWrapError';
  readonly reason: KeyWrapErrorReason;

  constructor(reason: KeyWrapErrorReason) {
    super(messages[reason]);
    this.reason = reason;
  }
}
