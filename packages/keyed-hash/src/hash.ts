import {
  createHmac,
  createSecretKey,
  hkdfSync,
  type KeyObject,
  timingSafeEqual,
} from 'node:crypto';
import { types } from 'node:util';
import { forms } from './forms.ts';
import { fieldsOf, isBytes, refuse } from './plain.ts';
import type { Purpose, PurposeList, PurposeVersion } from './purpose.ts';

/** The hash key of each version, of one firm or of the platform: 32 bytes. */
export type HashKeys = (keyVersion: number) => Uint8Array | KeyObject | undefined;

/** A value for each field of the purpose, under its name, and nothing else. */
export type Values = Readonly<Record<string, string | number | bigint | Uint8Array>>;

/** A version of a purpose and its place in the list, from 1: the first byte of its hashes. */
interface Numbered extends PurposeVersion {
  readonly place: number;
}

/** Part of every sub-key. Another construction has another text here. */
const construction = 'rcm.keyed-hash.1';
const storedLength = 33;
const shortLength = 8;

/** What makes the key of one version of one purpose. A name holds no byte of nought. */
export const infoOf = (name: string, place: number): Uint8Array =>
  Buffer.concat([
    Buffer.from(construction),
    Uint8Array.of(0),
    Buffer.from(name),
    Uint8Array.of(0),
    Uint8Array.of(place),
  ]);

/** What was given for each field, read once for all versions. */
type Held = ReadonlyMap<string, unknown>;

/** What is hashed: the number of fields, then each with its length before it. */
export function messageOf(purpose: string, { fields }: PurposeVersion, held: Held): Uint8Array {
  const encoded = fields.map(({ name, form }) => {
    const place = `${purpose} ${name}`;
    if (!held.has(name)) refuse(place, 'missing');
    return withLength(forms[form](held.get(name), place), place);
  });
  // Its name is not said: it can be a value that was put in the wrong place.
  if (held.size !== fields.length) refuse(purpose, 'a value that is no field of it');
  return Buffer.concat([Uint8Array.of(fields.length), ...encoded]);
}

const withLength = (bytes: Uint8Array, place: string): Uint8Array =>
  Buffer.concat([lengthBytes(bytes.length, place), bytes]);

/** A length as 4 bytes. */
export function lengthBytes(length: number, place: string): Uint8Array {
  // A longer one would be cut to 4 bytes, and be the length of another value.
  if (length > 0xffffffff) refuse(place, 'too long');
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, length);
  return bytes;
}

const heldIn = ({ name }: Purpose, values: Values): Held =>
  fieldsOf(values) ?? refuse(name, 'its values are no plain object');

const keyPlace = ({ name }: Purpose, { keyVersion }: PurposeVersion): string =>
  `${name} key version ${String(keyVersion)}`;

const secretKeys = Object.getPrototypeOf(createSecretKey(new Uint8Array(32))) as object;

/**
 * A secret key of 32 bytes in truth, whatever it says of itself. Nothing else may reach the
 * platform as a key: it ends the whole process when it is given a private one, or a proxy.
 */
function isHashKey(key: unknown): key is KeyObject {
  try {
    return (
      !types.isProxy(key) &&
      Object.getPrototypeOf(key) === secretKeys &&
      Reflect.get(secretKeys, 'type', key) === 'secret' &&
      Reflect.get(secretKeys, 'symmetricKeySize', key) === 32
    );
  } catch {
    return false;
  }
}

/** The key of this version, or `undefined` when there is none. Never that of another. */
function keyOf(
  purpose: Purpose,
  version: PurposeVersion,
  keys: HashKeys,
): Uint8Array | KeyObject | undefined {
  let key: unknown;
  try {
    key = keys(version.keyVersion);
  } catch {
    // Its own error is not passed on: it could hold the key.
    return refuse(keyPlace(purpose, version), 'the key could not be had');
  }
  if (key === undefined) return undefined;
  if (isHashKey(key)) return key;
  if (isBytes(key) && key.length === 32) return key;
  return refuse(keyPlace(purpose, version), 'not a key of 32 bytes');
}

/** The stored hash under one version: its place, then the HMAC with its sub-key. */
function hashWith(
  key: Uint8Array | KeyObject | undefined,
  purpose: Purpose,
  version: Numbered,
  held: Held,
): Uint8Array {
  if (key === undefined) return refuse(keyPlace(purpose, version), 'no key was given');
  const info = infoOf(purpose.name, version.place);
  const subKey = new Uint8Array(hkdfSync('sha256', key, new Uint8Array(), info, 32));
  const message = messageOf(purpose.name, version, held);
  return Uint8Array.of(version.place, ...createHmac('sha256', subKey).update(message).digest());
}

function hashesUnder(
  versions: readonly Numbered[],
  purpose: Purpose,
  keys: HashKeys,
  values: Values,
): Uint8Array[] {
  const held = heldIn(purpose, values);
  return versions.map((version) => hashWith(keyOf(purpose, version, keys), purpose, version, held));
}

const shortened = (stored: Uint8Array): Uint8Array => stored.slice(0, shortLength);

/** The version of the purpose that a stored hash or a short form was made under. */
export function versionOf(stored: Uint8Array): number {
  if (!isBytes(stored) || (stored.length !== storedLength && stored.length !== shortLength)) {
    refuse('stored hash', 'not of 33 bytes, nor of 8');
  }
  return stored[0] ?? 0;
}

/** What makes hashes for the purposes of one list, and for no other purpose. */
export interface Hashes {
  /** The purpose of the list with this name. It throws when there is none. */
  purpose: (name: string) => Purpose;
  /** The hash to store, of 33 bytes, under the newest live version. */
  hashOf: (purpose: Purpose, keys: HashKeys, values: Values) => Uint8Array;
  /** The hashes a stored one can equal: one for each live version, the oldest first. */
  hashesOf: (purpose: Purpose, keys: HashKeys, values: Values) => Uint8Array[];
  /** The short form, of 8 bytes, under the newest live version. */
  shortOf: (purpose: Purpose, keys: HashKeys, values: Values) => Uint8Array;
  /** The short form for each live version, the oldest first. */
  shortsOf: (purpose: Purpose, keys: HashKeys, values: Values) => Uint8Array[];
  /**
   * Whether a stored hash is that of these values, made again under the version it names,
   * also when that is no longer live. A short form is no stored hash: `false`.
   */
  isHashOf: (stored: Uint8Array, purpose: Purpose, keys: HashKeys, values: Values) => boolean;
}

export function hashesFor(list: PurposeList): Hashes {
  /** The versions of a purpose. Only the very object that the list holds has any. */
  const versionsOf = (purpose: Purpose): Numbered[] => {
    if (!list.holds(purpose)) refuse('purpose', 'not one of the list');
    return purpose.versions.map((version, index) => ({ ...version, place: index + 1 }));
  };
  const liveOf = (purpose: Purpose): Numbered[] => versionsOf(purpose).filter(({ live }) => live);

  const hashOf: Hashes['hashOf'] = (purpose, keys, values) => {
    // A purpose of a checked list has a live version.
    const [stored] = hashesUnder(liveOf(purpose).slice(-1), purpose, keys, values) as [Uint8Array];
    return stored;
  };
  const hashesOf: Hashes['hashesOf'] = (purpose, keys, values) =>
    hashesUnder(liveOf(purpose), purpose, keys, values);

  return {
    purpose: (name) => list.find(name) ?? refuse('purpose', 'no such name in the list'),
    hashOf,
    hashesOf,
    shortOf: (purpose, keys, values) => shortened(hashOf(purpose, keys, values)),
    shortsOf: (purpose, keys, values) => hashesOf(purpose, keys, values).map(shortened),
    isHashOf: (stored, purpose, keys, values) => {
      const versions = versionsOf(purpose);
      if (!isBytes(stored) || stored.length !== storedLength) return false;
      const version = versions.find(({ place }) => place === stored[0]);
      if (version === undefined) return false;
      const key = keyOf(purpose, version, keys);
      if (key === undefined && !version.live) return false;
      return timingSafeEqual(hashWith(key, purpose, version, heldIn(purpose, values)), stored);
    },
  };
}
