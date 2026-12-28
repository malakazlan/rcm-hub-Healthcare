import { createSecretKey, type KeyObject } from 'node:crypto';
import { types } from 'node:util';
import { SealedObjectError } from './error.ts';

const secretKeys = Object.getPrototypeOf(createSecretKey(new Uint8Array(32))) as object;
const typedArray = Object.getPrototypeOf(Uint8Array.prototype) as object;

/**
 * A secret key of 32 bytes in truth, whatever it says of itself. Nothing else may reach the
 * platform as a key: it ends the whole process when it is given a private one, or a proxy.
 */
function isKeyObject(key: unknown): key is KeyObject {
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

/** The key as the runtime holds it, or a copy of its bytes, which is the package's to wipe. */
export function keyOf(key: unknown): Uint8Array | KeyObject {
  if (isKeyObject(key)) return key;
  let copy: Uint8Array | undefined;
  try {
    if (Reflect.get(typedArray, Symbol.toStringTag, key) === 'Uint8Array') {
      copy = new Uint8Array(key as Uint8Array);
    }
  } catch {
    // No bytes in truth: refused below.
  }
  if (copy?.length === 32) return copy;
  copy?.fill(0);
  throw new SealedObjectError('bad_key');
}

/** Overwrites the copy that `keyOf` made. The memory of a key object is the runtime's. */
export function wipe(key: Uint8Array | KeyObject): void {
  if (key instanceof Uint8Array) key.fill(0);
}
