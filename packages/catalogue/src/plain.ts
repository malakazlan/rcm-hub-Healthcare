import { types } from 'node:util';

/**
 * A value as a sentence can hold it: on one line, in plain characters, at most 80 of them.
 * Any other character is written as its code, so that a letter that only looks like another
 * is seen.
 */
export function shown(value: unknown): string {
  if (typeof value !== 'string') return `a value of the type ${typeof value}`;
  const plain = JSON.stringify(value)
    .slice(1, -1)
    .replaceAll(
      /[^\x20-\x7e]/g,
      (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
  return `"${plain.length > 80 ? `${plain.slice(0, 79)}…` : plain}"`;
}

/** A proxy can answer differently each time it is asked: nothing read from it is known. */
function refuseProxy(value: object): void {
  if (types.isProxy(value)) throw new Error('This is a proxy.');
}

export interface Fields {
  /** What each ordinary field holds, read once. */
  values: Readonly<Record<string, unknown>>;
  /** The fields that are not ordinary ones. */
  refused: ReadonlySet<string>;
  problems: string[];
}

/** The fields of a plain object, without running anything of it. Throws for a proxy. */
export function fieldsOf(value: object, where: string): Fields {
  refuseProxy(value);
  const values = Object.create(null) as Record<string, unknown>;
  const refused = new Set<string>();
  const problems: string[] = [];
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) {
    problems.push(`${where} is not a plain object; write it as { ... }, without a class`);
  }
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key === 'symbol') {
      problems.push(
        `${where} has the symbol ${shown(key.description ?? '')} for a key; take it out`,
      );
      continue;
    }
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (field?.enumerable === true && 'value' in field) {
      values[key] = field.value;
      continue;
    }
    refused.add(key);
    problems.push(
      field !== undefined && 'value' in field
        ? `${where} hides its field ${shown(key)}; write it as an ordinary field`
        : `${where} computes its field ${shown(key)}; write the value itself`,
    );
  }
  return { values, refused, problems };
}

/**
 * What an ordinary list holds, or null when the value is none: a list with a hole, with a
 * computed item, with something beside its items or of a class of its own. Throws for a proxy.
 */
export function itemsOf(value: unknown): unknown[] | null {
  if (typeof value !== 'object' || value === null) return null;
  refuseProxy(value);
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return null;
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

/** An object that is no list. */
export const isObject = (value: unknown): value is object =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// How a problem says what several checks find.

export const onList = (field: string, value: unknown, list: readonly unknown[]): string[] =>
  list.includes(value) ? [] : [`its ${field} is not on the list; write one of ${list.join(', ')}`];

export const repeats = (field: string, items: readonly unknown[]): string[] =>
  [...new Set(items.filter((item, index) => items.indexOf(item) !== index))].map(
    (item) => `its ${field} repeats ${shown(item)}; name it once`,
  );

export const notPlain = (field: string): string =>
  `its ${field} is not a plain list; write [a, b], with no hole, getter or other key in it`;

export const unknownField = (field: string, of: string): string =>
  `${shown(field)} is not a field of ${of}; take it out, or correct its name`;
