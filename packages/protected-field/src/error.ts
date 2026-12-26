export type ProtectedFieldErrorKind = 'no_key' | 'not_this_field' | 'malformed' | 'not_text';

const messages: Readonly<Record<ProtectedFieldErrorKind, string>> = {
  no_key: 'protected field: its key could not be had',
  not_this_field: 'protected field: the stored bytes do not open as this field',
  malformed: 'protected field: not a stored value of a known format',
  not_text: 'protected field: the value is no text',
};

/** Says which kind of problem it was, and nothing of the value, the key or the place. */
export class ProtectedFieldError extends Error {
  override readonly name = 'ProtectedFieldError';
  readonly kind: ProtectedFieldErrorKind;

  constructor(kind: ProtectedFieldErrorKind) {
    super(messages[kind]);
    this.kind = kind;
  }
}
