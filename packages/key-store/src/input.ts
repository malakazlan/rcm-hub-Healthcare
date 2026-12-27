import { types } from 'node:util';

/** Refuses what was given. It names the place and never the value. */
function refuse(place: string, problem: string): never {
  throw new TypeError(`${place}: ${problem}`);
}

/** The uuid in small letters: it is part of what a wrapped key is bound to. */
export function uuidOf(value: unknown, place: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) {
    return refuse(place, 'not a uuid');
  }
  return value.toLowerCase();
}

/** Whose key it is. An object of an operator is of no firm, and null is written for it. */
export interface Whose {
  firm: string | null;
  practice: string | null;
}

type Name = 'reference' | 'firm' | 'practice' | 'objectToken';

/**
 * The fields of a call, each read once. A field of another name is refused, and so is one
 * that is named with nothing in it or that is only inherited: the caller meant to say more.
 */
export function namesOf<Required extends Name>(
  value: unknown,
  required: readonly Required[],
): Whose & Record<Required, string> {
  const place = 'the call';
  if (typeof value !== 'object' || value === null || types.isProxy(value)) {
    return refuse(place, 'not a plain object');
  }
  if (Object.getPrototypeOf(value) !== Object.prototype) refuse(place, 'not a plain object');
  const optional: readonly Name[] = ['firm', 'practice'];
  const given = new Map<unknown, unknown>();
  for (const name of Reflect.ownKeys(value)) {
    const field = Object.getOwnPropertyDescriptor(value, name);
    const isPart = [...required, ...optional].some((one) => one === name);
    if (!isPart || field === undefined || !Object.hasOwn(field, 'value')) {
      return refuse(place, 'something that is no part of one');
    }
    given.set(name, field.value);
  }
  const stated = (name: Name): string | null =>
    given.has(name) || required.some((one) => one === name) ? uuidOf(given.get(name), name) : null;
  const whose = { firm: stated('firm'), practice: stated('practice') };
  if (whose.firm === null && whose.practice !== null) refuse('practice', 'named without its firm');
  return {
    ...(Object.fromEntries(required.map((name) => [name, stated(name)])) as Record<
      Required,
      string
    >),
    ...whose,
  };
}
