import { $ZodType, type $ZodTypes } from 'zod/v4/core';
import { shown } from './plain.ts';

/**
 * Field names that would let a caller say who it is, or what it may do. They are compared
 * as whole names, in small letters and without `_`: `Firm_ID` is `firmid`.
 */
const callerNames: ReadonlySet<string> = new Set([
  'firm',
  'firmid',
  'user',
  'userid',
  'account',
  'accountid',
  'role',
  'roles',
  'permission',
  'permissions',
  'practicefirm',
]);
/** A name of anything else could look like a refused one and be another. */
const fieldPattern = /^[A-Za-z][A-Za-z0-9_]*$/;
const namesTheCaller = (key: string): boolean =>
  callerNames.has(key.toLowerCase().replaceAll('_', ''));

function fieldProblems(key: string, at: string): string[] {
  if (namesTheCaller(key)) {
    return [
      `its input names the caller in ${shown(at)}; leave the field out: the session says who calls`,
    ];
  }
  return fieldPattern.test(key)
    ? []
    : [
        `its input has the field ${shown(at)}; write the field name in plain letters, digits and underscores`,
      ];
}

/**
 * Zod's documentation asks for this cast: the union of its own schemas, told apart by
 * `def.type`. Out of scope: a schema of a second copy of Zod, and an object made by hand to
 * look like a schema. This repository holds one copy, and its code is reviewed.
 */
const asSchema = (value: unknown): $ZodTypes | null =>
  value instanceof $ZodType ? (value as $ZodTypes) : null;

/** Whether a value is a Zod object. What only looks like a schema and cannot be read is none. */
export function isObjectSchema(value: unknown): boolean {
  try {
    return asSchema(value)?._zod.def.type === 'object';
  } catch {
    return false;
  }
}

const innerOf = (schema: $ZodTypes): unknown =>
  'innerType' in schema._zod ? schema._zod.innerType : null;

const notAllowed = (what: string, path: string): string =>
  `this kind of schema is not allowed in an input: ${what} at ${shown(path)}; name each field in a z.strictObject`;

/**
 * What is wrong with a schema of an input and with everything inside it. `above` holds the
 * schemas this one stands in: a schema that holds itself is walked once. `visited` takes
 * every schema the answer relies on.
 */
function walk(
  value: unknown,
  path: string,
  above: Set<unknown>,
  visited: Set<$ZodTypes>,
): string[] {
  const schema = asSchema(value);
  if (schema === null) return [notAllowed('something that is not a schema', path)];
  if (above.has(schema)) return [];
  above.add(schema);
  visited.add(schema);
  const problems = inside(schema, path, (inner, at) => walk(inner, at, above, visited));
  above.delete(schema);
  return problems;
}

function inside(
  schema: $ZodTypes,
  path: string,
  into: (inner: unknown, path: string) => string[],
): string[] {
  const { def } = schema._zod;
  switch (def.type) {
    case 'object':
      return [
        // Without a catch-all, Zod drops an unknown field and says nothing.
        ...(asSchema(def.catchall)?._zod.def.type === 'never'
          ? []
          : [
              `${path === '' ? 'its input' : `the object at ${shown(path)} of its input`} lets unknown fields through; make it with z.strictObject`,
            ]),
        ...Object.entries(def.shape).flatMap(([key, field]) => {
          const at = path === '' ? key : `${path}.${key}`;
          return [...fieldProblems(key, at), ...into(field, at)];
        }),
      ];
    case 'array':
      return into(def.element, `${path}[]`);
    case 'tuple':
      return [
        ...def.items.flatMap((item, index) => into(item, `${path}[${String(index)}]`)),
        ...(def.rest === null ? [] : into(def.rest, `${path}[]`)),
      ];
    case 'union':
      return def.options.flatMap((option) => into(option, path));
    case 'intersection':
      return [...into(def.left, path), ...into(def.right, path)];
    case 'pipe':
      return [...into(def.in, path), ...into(def.out, path)];
    case 'optional':
    case 'nullable':
    case 'nonoptional':
    case 'default':
    case 'prefault':
    case 'readonly':
      return into(def.innerType, path);
    case 'lazy':
      // The schema Zod keeps and uses. Its getter could answer with another one next time.
      return into(innerOf(schema), path);
    case 'string':
    case 'number':
    case 'boolean':
    case 'bigint':
    case 'date':
      // A value that is converted is accepted in any form, an object with any field included.
      return def.coerce
        ? [`its input converts whatever comes at ${shown(path)}; write the schema without z.coerce`]
        : [];
    case 'null':
    case 'undefined':
    case 'never':
    case 'enum':
    case 'literal':
    case 'template_literal':
      return [];
    // Everything else takes values it does not describe, or hides that it did.
    default:
      return [notAllowed(def.type, path)];
  }
}

/**
 * What is wrong with the input of an operation, at every depth. `visited` takes every
 * schema that was walked, to be held as it is once the entry is registered.
 */
export function inputProblems(input: unknown, visited: Set<$ZodTypes>): string[] {
  try {
    if (!isObjectSchema(input)) {
      return ['its input is not a Zod object; make it with z.strictObject'];
    }
    return walk(input, '', new Set(), visited);
  } catch {
    return ['its input cannot be read to its end; write it without a function that fails'];
  }
}

/** Zod writes these again into the definition it was given whenever a schema is copied. */
const rewritten = ['inclusive', 'format'];

/**
 * Holds a schema as the walk found it. Zod reads its definition at the first use and not
 * before, so a change made in between would be used and never checked. What still works on
 * it: to parse, to describe it as JSON Schema, and to make another from it with `extend`,
 * `pick`, `omit` or `partial`. On a strict object, Zod 4.6.7 cannot make a copy that keeps
 * the same fields (`describe`, `meta`, `clone`, `refine`, `strict`, `loose`, `catchall`):
 * it throws, so do that before the entry is registered.
 */
export function holdSchema(schema: $ZodTypes): void {
  const { def } = schema._zod;
  if (def.type === 'object') Object.freeze(def.shape);
  if (def.type === 'union') Object.freeze(def.options);
  if (def.type === 'tuple') Object.freeze(def.items);
  if (def.type === 'lazy') {
    Object.defineProperty(schema._zod, 'innerType', {
      value: innerOf(schema),
      writable: false,
      configurable: false,
    });
  }
  for (const [key, field] of Object.entries(Object.getOwnPropertyDescriptors(def))) {
    if (rewritten.includes(key)) continue;
    Object.defineProperty(def, key, {
      configurable: false,
      ...('value' in field ? { writable: false } : {}),
    });
  }
  Object.preventExtensions(def);
}
