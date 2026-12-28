import type { FirmHashKeys, Quarantine } from '../index.ts';
import { firmA, firmB } from './uploads.ts';

/** The hash keys of two firms: the numbers 1 to 32, and the numbers 33 to 64. No real key. */
const held: Readonly<Record<string, Uint8Array>> = {
  [firmA]: Uint8Array.from({ length: 32 }, (_, index) => index + 1),
  [firmB]: Uint8Array.from({ length: 32 }, (_, index) => index + 33),
};

export interface MemoryHashKeys extends FirmHashKeys {
  refusal: 'not_found' | 'unavailable' | null;
}
export function memoryHashKeys(): MemoryHashKeys {
  const keys: MemoryHashKeys = {
    refusal: null,
    hashKeys: (firm) => {
      const key = held[firm];
      if (keys.refusal !== null) return Promise.resolve({ ok: false, reason: keys.refusal });
      if (key === undefined) return Promise.resolve({ ok: false, reason: 'not_found' });
      return Promise.resolve({
        ok: true,
        newest: 1,
        keyOf: (version) => (version === 1 ? Uint8Array.from(key) : undefined),
      });
    },
  };
  return keys;
}

export interface TestQuarantine extends Quarantine {
  /** What its disk says of itself, or an error in place of it. */
  says: { free: number; size: number } | Error;
}
/** A quarantine on this directory, with the disk that a test says. */
export function testQuarantine(directory: string): TestQuarantine {
  const quarantine: TestQuarantine = {
    directory,
    says: { free: 1e12, size: 1e12 },
    space: () => {
      const { says } = quarantine;
      return says instanceof Error ? Promise.reject(says) : Promise.resolve(says);
    },
  };
  return quarantine;
}
