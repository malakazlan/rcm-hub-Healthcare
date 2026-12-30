import type { Purpose } from './purpose.ts';

/**
 * The purposes of the product: the closed list. A module that needs a hash adds its
 * purpose here and to `vectors.json`, with a vector for each version, in its own change.
 */
export const purposes: readonly Purpose[] = Object.freeze([
  // The SHA-256 of a file as it arrived: whether a firm holds the same bytes already.
  {
    name: 'file_content',
    key: 'firm',
    versions: [{ keyVersion: 1, fields: [{ name: 'sha256', form: 'bytes' }], live: true }],
  },
  // The SHA-256 of the words of a page, as they are kept: whether two readings gave the same.
  {
    name: 'text_page',
    key: 'firm',
    versions: [{ keyVersion: 1, fields: [{ name: 'sha256', form: 'bytes' }], live: true }],
  },
  // The SHA-256 of the hashes of the pages of a text, one after the other in their order.
  {
    name: 'text_version',
    key: 'firm',
    versions: [{ keyVersion: 1, fields: [{ name: 'sha256', form: 'bytes' }], live: true }],
  },
]);
