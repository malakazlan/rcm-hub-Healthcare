import { types } from 'node:util';

/** Refuses a value. It names the place and never the value. */
export function refuse(place: string, problem: string): never {
  throw new TypeError(`${place}: ${problem}`);
}

const notPlain = 'a field that is hidden, computed or a symbol';
/** How many objects and lists may stand inside each other. */
const deepest = 64;

/**
 * The items of a plain list, read as the fields of an object are: nothing of the list is
 * run, not an iterator of its own either.
 */
function itemsOf(list: unknown[], place: string): unknown[] {
  if (types.isProxy(list) || Object.getPrototypeOf(list) !== Array.prototype) {
    return refuse(place, 'an object of a class');
  }
  // The items and the length, and nothing beside them. Asked first: a hole costs nothing.
  const count = Reflect.ownKeys(list).length - 1;
  if (count < list.length) return refuse(place, 'a list with a hole');
  if (count > list.length) return refuse(place, 'a list with a field of its own');
  return Array.from({ length: list.length }, (_, index) => {
    const item = Object.getOwnPropertyDescriptor(list, index);
    // A hole, where a field of the list's own made up the count.
    if (item === undefined) return refuse(place, 'a list with a hole');
    if (item.enumerable !== true || !('value' in item)) {
      return refuse(`${place}[${String(index)}]`, notPlain);
    }
    return item.value as unknown;
  });
}

/**
 * The fields of a plain object in the order of their names, each read once and without
 * running anything of it. Its prototype is that of `{}`, or none.
 */
export function fieldsOf(value: object, place: string): [string, unknown][] {
  const prototype: unknown = types.isProxy(value) ? undefined : Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    return refuse(place, 'an object of a class');
  }
  const names = Reflect.ownKeys(value).map((key) => {
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key === 'string' && field?.enumerable === true && 'value' in field) return key;
    return refuse(place, notPlain);
  });
  // The default order of texts: by their code units, the same on every computer.
  return names.sort().map((name) => [name, Object.getOwnPropertyDescriptor(value, name)?.value]);
}

/**
 * The one text of a value of JSON: the fields of every object in order, no space, and
 * texts and numbers as JSON writes them. A field that holds `undefined` is left out. What
 * JSON would change or drop without a word is refused, by its place.
 */
export function canonicalJson(value: unknown, place: string, around: object[] = []): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? JSON.stringify(value) : refuse(place, 'not a finite number');
  }
  if (value === undefined) return refuse(place, 'nothing');
  if (typeof value !== 'object') return refuse(place, `a ${typeof value}`);
  if (around.includes(value)) return refuse(place, 'a value that holds itself');
  if (around.length === deepest) {
    return refuse(place, `nested deeper than ${String(deepest)}`);
  }
  const within = [...around, value];
  if (Array.isArray(value)) {
    const items = itemsOf(value, place).map((item, index) =>
      canonicalJson(item, `${place}[${String(index)}]`, within),
    );
    return `[${items.join(',')}]`;
  }
  const fields = fieldsOf(value, place)
    .filter(([, field]) => field !== undefined)
    .map(
      ([name, field]) =>
        `${JSON.stringify(name)}:${canonicalJson(field, `${place}.${name}`, within)}`,
    );
  return `{${fields.join(',')}}`;
}
