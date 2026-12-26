import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HashKeys, Purpose, Values } from '../index.ts';

interface VectorFile {
  /** Those of the product, and those of the file alone. */
  purposes: Purpose[];
  samples: Purpose[];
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

export const { purposes: productInFile, samples: samplesInFile } = file;
const everyPurpose = [...samplesInFile, ...productInFile];

const versionIn = (list: readonly Purpose[], name: string, version: number) =>
  list.find((purpose) => purpose.name === name)?.versions[version - 1];

/** Bytes and large numbers, which JSON has no form for, as the values they stand for. */
function valuesOf({ purpose, version, values }: VectorFile['vectors'][number]): Values {
  const fields = versionIn(everyPurpose, purpose, version)?.fields ?? [];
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
 * Where a list of purposes and what the vector file holds of it are not the same: a version
 * with no vector, one that was edited after it had one, and one that is gone from the list
 * though rows can still have its hashes. Whether a version is live is no part of a hash,
 * and can change.
 */
export function differences(list: readonly Purpose[], inFile: readonly Purpose[]): string[] {
  const written = (from: readonly Purpose[], name: string, version: number): string => {
    const { keyVersion, fields } = versionIn(from, name, version) ?? {};
    const key = from.find((purpose) => purpose.name === name)?.key;
    return JSON.stringify([key, keyVersion, fields?.map((field) => [field.name, field.form])]);
  };
  const each = (from: readonly Purpose[], differs: (name: string, version: number) => boolean) =>
    from.flatMap(({ name, versions }) =>
      versions.flatMap((_, index) =>
        differs(name, index + 1) ? [`${name} version ${String(index + 1)}`] : [],
      ),
    );
  const hasVector = (name: string, version: number): boolean =>
    file.vectors.some((one) => one.purpose === name && one.version === version);
  return [
    ...each(
      list,
      (name, version) =>
        !hasVector(name, version) ||
        written(list, name, version) !== written(inFile, name, version),
    ).map((version) => `${version} is not in the file as it is in the list`),
    ...each(inFile, (name, version) => versionIn(list, name, version) === undefined).map(
      (version) => `${version} is gone from the list`,
    ),
  ];
}
