import { types } from 'node:util';
import type { Operation } from './identities.ts';

/** The parts of the product that ask for the key of an object, and why they do. */
export const components = ['file_service'] as const;
export const reasons = ['read', 'write', 'release'] as const;

/** Reads the value of a field, or gives `undefined` for one of a wrong form. */
type Reader<T> = (value: unknown) => T | undefined;

const uuid: Reader<string> = (value) =>
  typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value)
    ? value
    : undefined;
const uuidOrNull: Reader<string | null> = (value) => (value === null ? null : uuid(value));
const oneOf =
  <Word extends string>(words: readonly Word[]): Reader<Word> =>
  (value) =>
    words.find((word) => word === value);

/** For whom: a person, or a job that runs for nobody. */
const actor: Reader<{ user: string } | { job: string }> = (value) => {
  const fields = plain(value);
  if (fields?.size !== 1) return undefined;
  const [user, job] = [uuid(fields.get('user')), uuid(fields.get('job'))];
  if (user !== undefined) return { user };
  return job === undefined ? undefined : { job };
};

const why = { component: oneOf(components), actor, reason: oneOf(reasons) };

/** What a request of each operation names: all of it, and nothing else. */
const forms = {
  'firm.create': { firm: uuid },
  'practice.create': { firm: uuid, practice: uuid },
  'leaf.fetch': { firm: uuid },
  'platform_hash.fetch': {},
  'object.new': { firm: uuid, practice: uuidOrNull, objectToken: uuid, ...why },
  'object.open': { firm: uuid, practice: uuidOrNull, objectToken: uuid, reference: uuid, ...why },
  'object.move': { firm: uuid, practice: uuid, objectToken: uuid, reference: uuid, ...why },
} satisfies Record<Operation, Record<string, Reader<unknown>>>;

type Forms = typeof forms;
export type Request = {
  [Name in Operation]: { operation: Name } & {
    [Field in keyof Forms[Name]]: Forms[Name][Field] extends Reader<infer Value> ? Value : never;
  };
}[Operation];

/**
 * The name that the caller gave its request, 22 letters of its own choice, and the request
 * without it. The answer repeats the name, so that the caller knows which request it answers;
 * nothing else is done with it.
 */
export function namedRequest(asked: object): { id: string; request: object } | undefined {
  const { id, ...request } = asked as { id?: unknown };
  return typeof id === 'string' && /^[A-Za-z0-9_-]{22}$/.test(id) ? { id, request } : undefined;
}

const isOperation = (value: unknown): value is Operation =>
  typeof value === 'string' && Object.hasOwn(forms, value);

/**
 * The fields of a plain object. One that could answer differently the next time, that runs
 * code when it is read, or that inherits something has none.
 */
function plain(value: unknown): Map<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || types.isProxy(value)) return undefined;
  if (Object.getPrototypeOf(value) !== Object.prototype) return undefined;
  const fields = new Map<string, unknown>();
  for (const name of Reflect.ownKeys(value)) {
    const field = Object.getOwnPropertyDescriptor(value, name);
    if (typeof name !== 'string' || !field || !Object.hasOwn(field, 'value')) return undefined;
    fields.set(name, field.value);
  }
  return fields;
}

/**
 * The operation that a request names, when there is such a one, and the request itself when
 * it has every field of that operation in its form and no other.
 */
export function readRequest(value: unknown): { operation?: Operation; request?: Request } {
  const fields = plain(value);
  const operation = fields?.get('operation');
  if (fields === undefined || !isOperation(operation)) return {};
  const readers = Object.entries<Reader<unknown>>(forms[operation]);
  const read = readers.map(([name, reader]) => [name, reader(fields.get(name))] as const);
  const isWhole = fields.size === readers.length + 1 && read.every(([, one]) => one !== undefined);
  if (!isWhole) return { operation };
  return { operation, request: { operation, ...Object.fromEntries(read) } as Request };
}
