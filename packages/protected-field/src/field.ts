import {
  createCipheriv,
  createDecipheriv,
  createSecretKey,
  hkdfSync,
  randomBytes,
  type KeyObject,
} from 'node:crypto';
import { types } from 'node:util';
import { ProtectedFieldError } from './error.ts';
import { placeBytes, type Place } from './place.ts';
import { copyOf, joined, refuse } from './plain.ts';

/** The data key of each version, of one firm: 32 bytes. */
export type DataKeys = (keyVersion: number) => Uint8Array | KeyObject | undefined;

/** The first byte of a stored value, and part of the info. Another format has another. */
const format = 1;
const info = new TextEncoder().encode('rcm.protected-field.1');
const saltLength = 16;
const nonceLength = 12;
const tagLength = 16;
const sealedFrom = 2 + saltLength + nonceLength;
/** How much longer than its value a stored value is. */
const added = sealedFrom + tagLength;
const longestValue = 1_048_576;

const secretKeys = Object.getPrototypeOf(createSecretKey(new Uint8Array(32))) as object;

/**
 * A secret key of 32 bytes in truth, whatever it says of itself. Nothing else may reach the
 * platform as a key: it ends the whole process when it is given a private one, or a proxy.
 */
function isDataKey(key: unknown): key is KeyObject {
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

/** The key of this version. Never that of another. */
function keyOf(keys: DataKeys, keyVersion: number): Uint8Array | KeyObject {
  let key: unknown;
  try {
    key = keys(keyVersion);
  } catch {
    // Its own error is not passed on: it could hold the key.
    throw new ProtectedFieldError('no_key');
  }
  if (key === undefined) throw new ProtectedFieldError('no_key');
  if (isDataKey(key)) return key;
  const bytes = copyOf(key);
  return bytes?.length === 32 ? bytes : refuse('data key', 'not a key of 32 bytes');
}

/** The key of one stored value alone. */
const subKeyOf = (key: Uint8Array | KeyObject, salt: Uint8Array): Uint8Array =>
  new Uint8Array(hkdfSync('sha256', key, salt, info, 32));

/** What the tag vouches for besides the value: a value is no value in any other place. */
const additionalData = (keyVersion: number, place: Uint8Array): Uint8Array =>
  joined(Uint8Array.of(format, keyVersion), place);

/** `protect` with a given salt and nonce, for the vectors. The package does not give it out. */
export function protectWith(
  keys: DataKeys,
  keyVersion: number,
  place: Place,
  value: Uint8Array,
  salt: Uint8Array,
  nonce: Uint8Array,
): Uint8Array {
  if (!Number.isInteger(keyVersion) || keyVersion < 1 || keyVersion > 255) {
    refuse('key version', 'not a whole number from 1 to 255');
  }
  const bound = additionalData(keyVersion, placeBytes(place));
  const plain = copyOf(value) ?? refuse('value', 'not bytes');
  if (plain.length > longestValue) refuse('value', `more than ${String(longestValue)} bytes`);

  const subKey = subKeyOf(keyOf(keys, keyVersion), salt);
  const cipher = createCipheriv('aes-256-gcm', subKey, nonce, { authTagLength: tagLength });
  cipher.setAAD(bound);
  const sealed = [cipher.update(plain), cipher.final()];
  return joined(Uint8Array.of(format, keyVersion), salt, nonce, ...sealed, cipher.getAuthTag());
}

/** The bytes to store for this value in this place, under this version of the firm's key. */
export const protect = (
  keys: DataKeys,
  keyVersion: number,
  place: Place,
  value: Uint8Array,
): Uint8Array =>
  protectWith(keys, keyVersion, place, value, randomBytes(saltLength), randomBytes(nonceLength));

/** A copy of what is stored, once it has the form of format 1. */
function storedForm(stored: Uint8Array): { bytes: Uint8Array; keyVersion: number } {
  const bytes = copyOf(stored);
  const keyVersion = bytes?.[1] ?? 0;
  if (
    bytes === null ||
    bytes.length < added ||
    bytes.length > added + longestValue ||
    bytes[0] !== format ||
    keyVersion === 0
  ) {
    throw new ProtectedFieldError('malformed');
  }
  return { bytes, keyVersion };
}

/** The version of the firm's key that a stored value was written under. */
export const keyVersionOf = (stored: Uint8Array): number => storedForm(stored).keyVersion;

/** The value that was stored in this place. It throws when these bytes were not stored there. */
export function reveal(keys: DataKeys, place: Place, stored: Uint8Array): Uint8Array {
  const boundPlace = placeBytes(place);
  const { bytes, keyVersion } = storedForm(stored);
  const salt = bytes.subarray(2, 2 + saltLength);
  const nonce = bytes.subarray(2 + saltLength, sealedFrom);

  const subKey = subKeyOf(keyOf(keys, keyVersion), salt);
  const decipher = createDecipheriv('aes-256-gcm', subKey, nonce, { authTagLength: tagLength });
  decipher.setAAD(additionalData(keyVersion, boundPlace));
  decipher.setAuthTag(bytes.subarray(-tagLength));
  const opened = decipher.update(bytes.subarray(sealedFrom, -tagLength));
  try {
    return joined(opened, decipher.final());
  } catch {
    // Not which of the key, the place and the bytes was wrong: nobody is to learn it here.
    throw new ProtectedFieldError('not_this_field');
  }
}

/** `protect` for a text, as UTF-8. */
export function protectText(
  keys: DataKeys,
  keyVersion: number,
  place: Place,
  text: string,
): Uint8Array {
  // Half a character has no bytes in UTF-8: it would be stored as another one.
  if (typeof text !== 'string' || !text.isWellFormed()) refuse('text', 'not a well-formed text');
  return protect(keys, keyVersion, place, new TextEncoder().encode(text));
}

/** `reveal` for a text. Bytes that are no UTF-8 are refused, and never patched up. */
export function revealText(keys: DataKeys, place: Place, stored: Uint8Array): string {
  const value = reveal(keys, place, stored);
  try {
    // A mark at the start is part of the text, and stays in it.
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(value);
  } catch {
    throw new ProtectedFieldError('not_text');
  }
}
