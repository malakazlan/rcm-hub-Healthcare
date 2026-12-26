import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DataKeys, Place } from '../index.ts';

interface VectorFile {
  vectors: {
    name: string;
    keyVersion: number;
    place: {
      firm: string;
      table: string;
      column: string;
      row: { uuid: string } | { bytes: string };
      extra?: string;
    };
    text: string;
    salt: string;
    info: string;
    nonce: string;
    additionalData: string;
    stored: string;
  }[];
}

export const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
export const unhex = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, 'hex'));

/** The numbers 1 to 32, and the numbers 33 to 64: the data keys of the vectors, by version. */
const made = [0, 32].map((before) =>
  Uint8Array.from({ length: 32 }, (_, index) => before + index + 1),
);
export const [firstKey, secondKey] = made as [Uint8Array, Uint8Array];
export const keys: DataKeys = (keyVersion) => made[keyVersion - 1];

const file = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../vectors.json'), 'utf8'),
) as VectorFile;

function placeOf({ row, extra, ...rest }: VectorFile['vectors'][number]['place']): Place {
  return {
    ...rest,
    row: 'uuid' in row ? row.uuid : unhex(row.bytes),
    ...(extra === undefined ? {} : { extra: unhex(extra) }),
  };
}

export const vectors = file.vectors.map((vector) => ({
  ...vector,
  place: placeOf(vector.place),
  salt: unhex(vector.salt),
  nonce: unhex(vector.nonce),
  stored: unhex(vector.stored),
}));
