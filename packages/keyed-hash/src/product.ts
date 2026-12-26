import { hashesFor } from './hash.ts';
import { checkedPurposes } from './purpose.ts';
import { purposes } from './purposes.ts';

/** The hashes of the product: for the purposes of its closed list, and for no other. */
export const { purpose, hashOf, hashesOf, shortOf, shortsOf, isHashOf } = hashesFor(
  checkedPurposes(purposes),
);
