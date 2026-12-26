import { copyOf, fieldsOf, refuse } from './plain.ts';
import type { Kind } from './table.ts';

/** What a wrapped key is. It opens as this and as nothing else. */
export interface About {
  kind: Kind;
  /** The uuid of the firm, and of the practice, whose key it is. Left out when it has none. */
  firm?: string;
  practice?: string;
  /** The name of the key in the store: 1 to 200 bytes. */
  reference: Uint8Array;
}

/** The same, read once and checked. A firm or a practice that is not named is null. */
export interface Known {
  kind: unknown;
  firm: Uint8Array | null;
  practice: Uint8Array | null;
  reference: Uint8Array;
}

function uuidBytes(value: unknown): Uint8Array | null {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) {
    return null;
  }
  return Buffer.from(value.replaceAll('-', ''), 'hex');
}

export function readAbout(about: About): Known {
  const given = fieldsOf(about, 'about', ['kind', 'firm', 'practice', 'reference']);
  // Named with nothing in it is not left out: the caller meant to name one.
  const named = (name: string): Uint8Array | null =>
    given.has(name) ? (uuidBytes(given.get(name)) ?? refuse(`about ${name}`, 'not a uuid')) : null;
  const reference = copyOf(given.get('reference'));
  if (reference === null || reference.length === 0 || reference.length > 200) {
    return refuse('about reference', 'not 1 to 200 bytes');
  }
  return { kind: given.get('kind'), firm: named('firm'), practice: named('practice'), reference };
}
