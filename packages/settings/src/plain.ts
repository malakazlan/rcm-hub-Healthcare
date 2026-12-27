import { types } from 'node:util';

export interface Fields {
  /** What each ordinary field holds, read once. */
  values: Readonly<Record<string, unknown>>;
  /** The fields that are computed or hidden. None of them was run. */
  refused: ReadonlySet<string>;
  /** Whether it is an object without a class and without a symbol for a key. */
  isPlain: boolean;
}

/** The own fields of an object, without running anything of it; null for anything else. */
export function fieldsOf(value: unknown): Fields | null {
  // A proxy can answer differently each time it is asked: nothing read from it is known.
  if (typeof value !== 'object' || value === null || types.isProxy(value)) return null;
  if (Array.isArray(value)) return null;
  const values = Object.create(null) as Record<string, unknown>;
  const refused = new Set<string>();
  const prototype: unknown = Object.getPrototypeOf(value);
  let isPlain = prototype === null || prototype === Object.prototype;
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key === 'symbol') {
      isPlain = false;
      continue;
    }
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (field?.enumerable === true && 'value' in field) values[key] = field.value;
    else refused.add(key);
  }
  return { values, refused, isPlain };
}

/**
 * What a plain object holds when it has no field but these; else null. One of these that it
 * does not have reads as `undefined`.
 */
export function onlyFields(value: unknown, names: readonly string[]): Fields['values'] | null {
  const fields = fieldsOf(value);
  if (fields === null || !fields.isPlain || fields.refused.size > 0) return null;
  return Object.keys(fields.values).every((name) => names.includes(name)) ? fields.values : null;
}

/**
 * What an ordinary list holds; null when the value is none: a proxy, a list with a hole, with
 * a computed item, with something beside its items or of a class of its own.
 */
export function itemsOf(value: unknown): unknown[] | null {
  if (types.isProxy(value) || !Array.isArray(value)) return null;
  if (Object.getPrototypeOf(value) !== Array.prototype) return null;
  // The items and `length`, and nothing else: asked first, because a hole costs nothing.
  if (Reflect.ownKeys(value).length !== value.length + 1) return null;
  const items: unknown[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const item = Object.getOwnPropertyDescriptor(value, index);
    if (item?.enumerable !== true || !('value' in item)) return null;
    items.push(item.value);
  }
  return items;
}
