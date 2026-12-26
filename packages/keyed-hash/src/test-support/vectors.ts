import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HashKeys, Purpose, Values } from '../index.ts';

interface VectorFile {
  purposes: Purpose[];
  vectors: {
    name: string;
    purpose: string;
    version: number;
    values: Record<string, string | number>;
    info: string;
    message: string;
    stored: string;
    short: string;
  }[];
}

export const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
export const unhex = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, 'hex'));

/** The numbers 1 to 32, and the numbers 33 to 64: the hash keys of the vectors, by version. */
const made = [0, 32].map((before) =>
  Uint8Array.from({ length: 32 }, (_, index) => before + index + 1),
);
export const [firstKey, secondKey] = made as [Uint8Array, Uint8Array];
export const keys: HashKeys = (keyVersion) => made[keyVersion - 1];

const file = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../vectors.json'), 'utf8'),
) as VectorFile;

export const vectorPurposes: readonly Purpose[] = file.purposes;

const versionIn = (list: readonly Purpose[], name: string, version: number) =>
  list.find((purpose) => purpose.name === name)?.versions[version - 1];

/** Bytes and large numbers, which JSON has no form for, as the values they stand for. */
function valuesOf({ purpose, version, values }: VectorFile['vectors'][number]): Values {
  const fields = versionIn(file.purposes, purpose, version)?.fields ?? [];
  const formOf = (field: string) => fields.find(({ name }) => name === field)?.form;
  return Object.fromEntries(
    Object.entries(values).map(([field, value]): [string, Values[string]] => {
      if (typeof value === 'number') return [field, value];
      if (formOf(field) === 'bytes') return [field, unhex(value)];
      return [field, formOf(field) === 'whole_number' ? BigInt(value) : value];
    }),
  );
}

export const vectors = file.vectors.map((vector) => ({ ...vector, values: valuesOf(vector) }));

/**
 * The versions in a list of purposes that the vector file does not hold: those with no
 * vector, and those that were edited after they had one. Whether a version is live is no
 * part of a hash, and can change.
 */
export const withoutVector = (list: readonly Purpose[]): string[] =>
  list.flatMap(({ name, key, versions }) =>
    versions.flatMap((version, index) => {
      const held = versionIn(file.purposes, name, index + 1);
      const isHeld =
        file.purposes.some((purpose) => purpose.name === name && purpose.key === key) &&
        file.vectors.some((one) => one.purpose === name && one.version === index + 1) &&
        JSON.stringify([held?.keyVersion, held?.fields.map((one) => [one.name, one.form])]) ===
          JSON.stringify([version.keyVersion, version.fields.map((one) => [one.name, one.form])]);
      return isHeld ? [] : [`${name} version ${String(index + 1)}`];
    }),
  );
