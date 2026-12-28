import {
  createCipheriv,
  createDecipheriv,
  createSecretKey,
  hkdfSync,
  randomBytes,
  type DecipherGCM,
  type KeyObject,
} from 'node:crypto';
import { types } from 'node:util';
import { readAbout, type About, type Known } from './about.ts';
import { KeyWrapError } from './error.ts';
import { copyOf, fieldsOf, joined, refuse } from './plain.ts';
import { kinds, levels, rows, type Kind, type Level, type Row } from './table.ts';

/** The key that wraps: its level, its version from 1 to 65,535, and its 32 bytes. */
export interface Wrapping {
  level: Level;
  version: number;
  key: Uint8Array | KeyObject;
}

/** The wrapping keys that the caller holds: those of one firm, and those of the platform. */
export type WrappingKeys = (level: Level, version: number) => Uint8Array | KeyObject | undefined;

/** The first byte of a wrapped key. Another format has another, and another label. */
const format = 1;
const label = new TextEncoder().encode('rcm key wrap 1');
const headerLength = 5;
const saltLength = 16;
const nonceLength = 12;
const keyLength = 32;
const tagLength = 16;
const nonceFrom = headerLength + saltLength;
const sealedFrom = nonceFrom + nonceLength;
const wrappedLength = sealedFrom + keyLength + tagLength;
/**
 * How much of a key is opened at once. The platform puts what it opens in memory of its own
 * first, and gives that back as it is: no more than this of a key stands there together.
 */
const pieceLength = 8;

const secretKeys = Object.getPrototypeOf(createSecretKey(new Uint8Array(keyLength))) as object;

/** Overwrites copies of a key that are the package's own. Those that it was given it leaves. */
function wipe(...copies: readonly (Uint8Array | null | undefined)[]): void {
  for (const copy of copies) copy?.fill(0);
}

/**
 * The bytes of a secret key object in truth, whatever it says of itself. Nothing else may
 * reach the platform as a key: it ends the whole process when it is given some of them.
 */
function exported(key: unknown): Uint8Array | null {
  let bytes;
  try {
    if (types.isProxy(key) || Object.getPrototypeOf(key) !== secretKeys) return null;
    if (Reflect.get(secretKeys, 'type', key) !== 'secret') return null;
    bytes = Reflect.apply(Reflect.get(secretKeys, 'export') as () => Uint8Array, key, []);
    return copyOf(bytes);
  } catch {
    return null;
  } finally {
    wipe(bytes);
  }
}

/** A key has 32 bytes, and they are not all nought: that is a buffer that was wiped. */
const isKey = (bytes: Uint8Array | null): bytes is Uint8Array =>
  bytes?.length === keyLength && bytes.some((byte) => byte !== 0);

/** A copy of the key that wraps, for the caller to overwrite. */
function wrappingBytes(key: unknown): Uint8Array {
  const bytes = copyOf(key) ?? exported(key);
  if (isKey(bytes)) return bytes;
  wipe(bytes);
  return refuse('wrapping key', 'not a key of 32 bytes');
}

function readWrapping(wrapping: Wrapping): { level: unknown; version: number; key: Uint8Array } {
  const given = fieldsOf(wrapping, 'wrapping', ['level', 'version', 'key']);
  const version = given.get('version') as number;
  if (!Number.isInteger(version) || version < 1 || version > 65_535) {
    refuse('version', 'not a whole number from 1 to 65535');
  }
  return { level: given.get('level'), version, key: wrappingBytes(given.get('key')) };
}

/** The one row of the table for such a key. Without a row it is neither wrapped nor opened. */
function rowOf({ kind, firm, practice }: Known): Row {
  const found = rows.find(
    (row) =>
      row.kind === kind && row.firm === (firm !== null) && row.practice === (practice !== null),
  );
  if (found === undefined) throw new KeyWrapError('not_allowed');
  return found;
}

/** Bytes with their length before them, so that no byte can pass from one part to the next. */
function counted(bytes: Uint8Array): Uint8Array {
  const length = new Uint8Array(4);
  new DataView(length.buffer).setUint32(0, bytes.length);
  return joined(length, bytes);
}

/** What the tag vouches for besides the key: a wrapped key is no other key's. */
const associatedData = (header: Uint8Array, { firm, practice, reference }: Known): Uint8Array =>
  joined(
    counted(label),
    counted(header),
    counted(firm ?? new Uint8Array()),
    counted(practice ?? new Uint8Array()),
    counted(reference),
  );

/** The key of one wrapped key alone, so that a wrapping key wraps any number of them. */
const subKeyOf = (key: Uint8Array, salt: Uint8Array): Uint8Array =>
  new Uint8Array(hkdfSync('sha256', key, salt, label, keyLength));

/** The header of such a key under such a wrapping key, when the table lets the one hold it. */
function headerOf(wrapping: { level: unknown; version: number }, about: Known): Uint8Array {
  const { kind, level } = rowOf(about);
  if (level !== wrapping.level) throw new KeyWrapError('not_allowed');
  const header = new Uint8Array(headerLength);
  header.set([format, kinds.indexOf(kind) + 1, levels.indexOf(level) + 1]);
  new DataView(header.buffer).setUint16(3, wrapping.version);
  return header;
}

function sealed(
  wrappingKey: Uint8Array,
  header: Uint8Array,
  about: Known,
  key: Uint8Array,
  salt: Uint8Array,
  nonce: Uint8Array,
): Uint8Array {
  const subKey = subKeyOf(wrappingKey, salt);
  try {
    const cipher = createCipheriv('aes-256-gcm', subKey, nonce, { authTagLength: tagLength });
    cipher.setAAD(associatedData(header, about));
    const ciphertext = [cipher.update(key), cipher.final()];
    return joined(header, salt, nonce, ...ciphertext, cipher.getAuthTag());
  } finally {
    wipe(subKey);
  }
}

/** A copy of what is stored and what its header says, once it has the form of format 1. */
function storedForm(stored: Uint8Array): {
  bytes: Uint8Array;
  kind: Kind;
  level: Level;
  version: number;
} {
  const bytes = copyOf(stored);
  if (bytes?.length !== wrappedLength) throw new KeyWrapError('malformed');
  const [first, kindByte = 0, levelByte = 0] = bytes;
  const kind = kinds[kindByte - 1];
  const level = levels[levelByte - 1];
  const version = new DataView(bytes.buffer).getUint16(3);
  if (first !== format || kind === undefined || level === undefined || version === 0) {
    throw new KeyWrapError('malformed');
  }
  return { bytes, kind, level, version };
}

/** The bytes that were opened, once the tag has vouched for them. */
function authentic(decipher: DecipherGCM, pieces: readonly Uint8Array[]): Uint8Array {
  try {
    decipher.final();
  } catch {
    // Not which of the wrapping key, the binding and the bytes was wrong.
    throw new KeyWrapError('not_this_key');
  }
  return joined(...pieces);
}

function opened(keys: WrappingKeys, about: Known, stored: Uint8Array): Uint8Array {
  const { bytes, kind, level, version } = storedForm(stored);
  // What the bytes say is asked before any key is: they can be another's.
  if (kind !== about.kind || level !== rowOf(about).level) throw new KeyWrapError('not_this_key');
  const given: unknown = keys(level, version);
  if (given === undefined) throw new KeyWrapError('no_key');

  const wrappingKey = wrappingBytes(given);
  const pieces: Uint8Array[] = [];
  let subKey;
  let key: Uint8Array;
  try {
    subKey = subKeyOf(wrappingKey, bytes.subarray(headerLength, nonceFrom));
    const nonce = bytes.subarray(nonceFrom, sealedFrom);
    const decipher = createDecipheriv('aes-256-gcm', subKey, nonce, { authTagLength: tagLength });
    decipher.setAAD(associatedData(bytes.subarray(0, headerLength), about));
    decipher.setAuthTag(bytes.subarray(-tagLength));
    const sealedKey = bytes.subarray(sealedFrom, -tagLength);
    for (let at = 0; at < keyLength; at += pieceLength) {
      pieces.push(decipher.update(sealedKey.subarray(at, at + pieceLength)));
    }
    key = authentic(decipher, pieces);
  } finally {
    wipe(wrappingKey, subKey, ...pieces);
  }
  if (!isKey(key)) throw new KeyWrapError('malformed');
  return key;
}

/** `wrap` with a given salt and nonce, for the vectors. The package does not give it out. */
export function wrapWith(
  wrapping: Wrapping,
  about: About,
  key: Uint8Array,
  salt: Uint8Array,
  nonce: Uint8Array,
): Uint8Array {
  const by = readWrapping(wrapping);
  let inside;
  try {
    const known = readAbout(about);
    inside = copyOf(key);
    if (!isKey(inside)) return refuse('key', 'not 32 bytes of a key');
    return sealed(by.key, headerOf(by, known), known, inside, salt, nonce);
  } finally {
    wipe(by.key, inside);
  }
}

/** The 81 bytes to store for this key, under this wrapping key. */
export const wrap = (wrapping: Wrapping, about: About, key: Uint8Array): Uint8Array =>
  wrapWith(wrapping, about, key, randomBytes(saltLength), randomBytes(nonceLength));

/** The 32 bytes of the key that was wrapped as this. It throws when these bytes are not it. */
export const unwrap = (keys: WrappingKeys, about: About, stored: Uint8Array): Uint8Array =>
  opened(keys, readAbout(about), stored);

/** What a wrapped key says of itself, without any key. Only `unwrap` tells whether it is so. */
export function wrappedBy(stored: Uint8Array): { kind: Kind; level: Level; version: number } {
  const { kind, level, version } = storedForm(stored);
  return { kind, level, version };
}

const same = (one: Uint8Array | null, other: Uint8Array | null): boolean =>
  one === null || other === null ? one === other : Buffer.compare(one, other) === 0;

/** Whether it is the same key, or the same one with a practice that it did not name before. */
const staysTheKey = (old: Known, known: Known): boolean =>
  old.kind === known.kind &&
  same(old.firm, known.firm) &&
  (old.practice === null || same(old.practice, known.practice)) &&
  same(old.reference, known.reference);

/** `rewrap` with a given salt and nonce, for the vectors. The package does not give it out. */
export function rewrapWith(
  keys: WrappingKeys,
  about: About,
  stored: Uint8Array,
  wrapping: Wrapping,
  aboutNew: About,
  salt: Uint8Array,
  nonce: Uint8Array,
): Uint8Array {
  const by = readWrapping(wrapping);
  let key;
  try {
    const old = readAbout(about);
    const known = readAbout(aboutNew);
    // All that the caller asks is judged before a key is opened for it.
    if (!staysTheKey(old, known)) throw new KeyWrapError('not_allowed');
    const header = headerOf(by, known);
    key = opened(keys, old, stored);
    return sealed(by.key, header, known, key, salt, nonce);
  } finally {
    wipe(by.key, key);
  }
}

/**
 * The same key under another wrapping key. `aboutNew` is for an object of a firm that comes
 * to one practice: it is the same with the practice named. No other change is taken.
 */
export const rewrap = (
  keys: WrappingKeys,
  about: About,
  stored: Uint8Array,
  wrapping: Wrapping,
  aboutNew: About = about,
): Uint8Array =>
  rewrapWith(
    keys,
    about,
    stored,
    wrapping,
    aboutNew,
    randomBytes(saltLength),
    randomBytes(nonceLength),
  );
