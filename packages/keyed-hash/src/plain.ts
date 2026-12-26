/** Refuses what was given. It names the place and never the value. */
export function refuse(place: string, problem: string): never {
  throw new TypeError(`${place}: ${problem}`);
}

/** Bytes in truth, and not something else that says it is. */
export const isBytes = (value: unknown): value is Uint8Array =>
  ArrayBuffer.isView(value) && value instanceof Uint8Array;

// Both readers ask for each thing once and run nothing of what they read, so that a value
// which answers differently the next time cannot pass a check with one answer and be
// hashed with another.

/**
 * The fields of a plain object; null for any other value, and for an object with a field
 * that is computed, hidden or a symbol. What an object only inherits is no field of it.
 */
export function fieldsOf(value: unknown): Map<string, unknown> | null {
  if (typeof value !== 'object' || value === null) return null;
  try {
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== null && prototype !== Object.prototype) return null;
    const fields = new Map<string, unknown>();
    for (const name of Reflect.ownKeys(value)) {
      const field = Object.getOwnPropertyDescriptor(value, name);
      if (typeof name === 'symbol' || field?.enumerable !== true || !('value' in field)) {
        return null;
      }
      fields.set(name, field.value);
    }
    return fields;
  } catch {
    return null;
  }
}

/** The items of an ordinary list; null for any other value, and for a list with a hole. */
export function itemsOf(value: unknown): unknown[] | null {
  try {
    if (!Array.isArray(value)) return null;
    const { length } = value;
    // The items and `length`, and nothing else: asked first, because a hole costs nothing.
    if (Reflect.ownKeys(value).length !== length + 1) return null;
    const items: unknown[] = [];
    for (let index = 0; index < length; index += 1) {
      const item = Object.getOwnPropertyDescriptor(value, index);
      if (item === undefined || !('value' in item)) return null;
      items.push(item.value);
    }
    return items;
  } catch {
    return null;
  }
}
