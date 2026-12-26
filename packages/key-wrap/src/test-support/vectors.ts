import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { About, Kind, Level, WrappingKeys } from '../index.ts';
import { counting, unhex } from './samples.ts';

interface VectorFile {
  wrappingKeys: { level: Level; version: number; countsFrom: number }[];
  vectors: {
    name: string;
    wrapping: { level: Level; version: number };
    about: { kind: Kind; firm?: string; practice?: string; reference: string };
    keyCountsFrom: number;
    salt: string;
    info: string;
    nonce: string;
    associatedData: string;
    stored: string;
  }[];
  rewraps: { from: string; to: string }[];
}

const file = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../vectors.json'), 'utf8'),
) as VectorFile;

/** The wrapping keys of the vectors. */
export const keys: WrappingKeys = (level, version) => {
  const found = file.wrappingKeys.find((one) => one.level === level && one.version === version);
  return found && counting(found.countsFrom);
};

export const vectors = file.vectors.map(({ about, keyCountsFrom, ...vector }) => ({
  ...vector,
  about: { ...about, reference: unhex(about.reference) } satisfies About,
  key: counting(keyCountsFrom),
  salt: unhex(vector.salt),
  nonce: unhex(vector.nonce),
  stored: unhex(vector.stored),
}));

export const { rewraps } = file;
