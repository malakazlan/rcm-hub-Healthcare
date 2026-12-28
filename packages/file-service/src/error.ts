export type FileServiceReason =
  | 'keys_unavailable'
  | 'not_found'
  | 'withheld'
  | 'integrity'
  | 'lost'
  | 'too_large'
  | 'store_unavailable'
  | 'defect';

const messages: Readonly<Record<FileServiceReason, string>> = {
  keys_unavailable: 'file service: the key could not be had',
  not_found: 'file service: no such object',
  withheld: 'file service: the object is withheld',
  integrity: 'file service: the bytes are not those that were stored',
  lost: 'file service: the bytes are not in the store',
  too_large: 'file service: the source is longer than an object may be',
  store_unavailable: 'file service: the store failed',
  defect: 'file service: something that cannot be was found',
};

/** Says what went wrong, and nothing of the object, its place, its key or its bytes. */
export class FileServiceError extends Error {
  override readonly name = 'FileServiceError';
  readonly reason: FileServiceReason;

  constructor(reason: FileServiceReason) {
    super(messages[reason]);
    this.reason = reason;
  }
}
