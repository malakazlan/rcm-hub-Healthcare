import { types } from 'node:util';

/** Refuses what was given. It names the place and never the value. */
export function refuse(place: string, problem: string): never {
  throw new TypeError(`${place}: ${problem}`);
}

const typedArray = Object.getPrototypeOf(Uint8Array.prototype) as object;

/**
 * A copy of the bytes, which the one who gave them can no longer change. Null for what is
 * not bytes in truth, whatever it says, and for bytes that say another length than theirs.
 */
export function copyOf(value: unknown): Uint8Array | null {
  try {
    if (Reflect.get(typedArray, Symbol.toStringTag, value) !== 'Uint8Array') return null;
    const bytes = value as Uint8Array;
    const copy = new Uint8Array(bytes);
    return bytes.length === copy.length ? copy : null;
  } catch {
    return null;
  }
}

/** Bytes of their own, and not a part of memory that others share, as `Buffer.concat` gives. */
export function joined(...parts: readonly Uint8Array[]): Uint8Array {
  const all = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return all;
}

/**
 * The fields of a plain object, each read once and nothing of it run. What an object only
 * inherits is no field of it. One that is computed or hidden, or has another name than
 * these, is refused: a caller that means to say more is not one that says nothing.
 */
export function fieldsOf(
  value: unknown,
  place: string,
  names: readonly (string | symbol)[],
): Map<string | symbol, unknown> {
  if (typeof value !== 'object' || value === null || types.isProxy(value)) {
    return refuse(place, 'not a plain object');
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) refuse(place, 'not a plain object');
  const fields = new Map<string | symbol, unknown>();
  for (const name of Reflect.ownKeys(value)) {
    const field = Object.getOwnPropertyDescriptor(value, name);
    if (field?.enumerable !== true || !Object.hasOwn(field, 'value') || !names.includes(name)) {
      return refuse(place, 'something that is no part of one');
    }
    fields.set(name, field.value);
  }
  return fields;
}
