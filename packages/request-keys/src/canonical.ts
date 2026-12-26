import { types } from 'node:util';

/** Refuses a value. It names the place and never the value. */
export function refuse(place: string, problem: string): never {
  throw new TypeError(`${place}: ${problem}`);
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
    return refuse(place, 'a field that is hidden, computed or a symbol');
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
  const within = [...around, value];
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype)
      return refuse(place, 'an object of a class');
    // `from` reads a hole as an item that is `undefined`, which is refused.
    const items = Array.from(value, (item: unknown, index) =>
      canonicalJson(item, `${place}[${String(index)}]`, within),
    );
    // The items and the length, and nothing beside them.
    if (Reflect.ownKeys(value).length !== items.length + 1) {
      return refuse(place, 'a list with a field of its own');
    }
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
