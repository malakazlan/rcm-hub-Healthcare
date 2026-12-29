import { randomBytes, randomUUID } from 'node:crypto';
import type { KeyName, KeyRefusal, ObjectKeys, Why } from '../index.ts';

interface Held extends KeyName {
  reference: string;
  key: Uint8Array;
}

/** The key service in memory: one key a token, and its rule that firm and practice must fit. */
export interface MemoryKeys extends ObjectKeys {
  held: Held[];
  /** Every request as it came, with nothing left out. */
  requests: { asked: 'new' | 'open'; named: KeyName & Why & { reference?: string } }[];
  /** The arrays that were given out, as whoever got them left them. */
  given: Uint8Array[];
  /** Answers this to every request, when it is set. */
  refusal: KeyRefusal['reason'] | null;
}

export function memoryKeys(): MemoryKeys {
  const give = (key: Uint8Array): Uint8Array => {
    const copy = Uint8Array.from(key);
    keys.given.push(copy);
    return copy;
  };
  const keys: MemoryKeys = {
    held: [],
    requests: [],
    given: [],
    refusal: null,
    newKey: (named) => {
      keys.requests.push({ asked: 'new', named });
      if (keys.refusal !== null) return Promise.resolve({ ok: false, reason: keys.refusal });
      const { firm, practice, objectToken } = named;
      const there = keys.held.find((one) => one.objectToken === objectToken);
      if (there !== undefined) {
        return Promise.resolve({ ok: false, reason: 'exists', reference: there.reference });
      }
      const made = {
        firm,
        practice,
        objectToken,
        reference: randomUUID(),
        key: Uint8Array.from(randomBytes(32)),
      };
      keys.held.push(made);
      return Promise.resolve({ ok: true, reference: made.reference, key: give(made.key) });
    },
    openKey: (named) => {
      keys.requests.push({ asked: 'open', named });
      if (keys.refusal !== null) return Promise.resolve({ ok: false, reason: keys.refusal });
      const there = keys.held.find(
        (one) =>
          one.reference === named.reference &&
          one.firm === named.firm &&
          one.practice === named.practice,
      );
      return Promise.resolve(
        there === undefined
          ? { ok: false, reason: 'not_found' }
          : { ok: true, key: give(there.key) },
      );
    },
  };
  return keys;
}
