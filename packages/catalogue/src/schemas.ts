import { $ZodType, type $ZodTypes } from 'zod/v4/core';

/**
 * Field names that would let a caller say who it is, or what it may do. They are compared
 * as whole names, in small letters and without `_` and `-`: `Firm-ID` is `firmid`.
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
const namesTheCaller = (key: string): boolean =>
  callerNames.has(key.toLowerCase().replaceAll(/[_-]/g, ''));

/** Zod's documentation asks for this cast: the union of its own schemas, told apart by `def.type`. */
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

const notAllowed = (what: string, path: string): string =>
  `this kind of schema is not allowed in an input: ${what} at "${path}"; name each field in a z.strictObject`;

/**
 * What is wrong with a schema of an input and with everything inside it. `above` holds the
 * schemas this one stands in: a schema that holds itself is walked once.
 */
function walk(value: unknown, path: string, above: Set<unknown>): string[] {
  const schema = asSchema(value);
  if (schema === null) return [notAllowed('something that is not a schema', path)];
  if (above.has(schema)) return [];
  above.add(schema);
  const problems = inside(schema, path, (inner, at) => walk(inner, at, above));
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
              `${path === '' ? 'its input' : `the object at "${path}" of its input`} lets unknown fields through; make it with z.strictObject`,
            ]),
        ...Object.entries(def.shape).flatMap(([key, field]) => {
          const at = path === '' ? key : `${path}.${key}`;
          return [
            ...(namesTheCaller(key)
              ? [
                  `its input names the caller in "${at}"; leave the field out: the session says who calls`,
                ]
              : []),
            ...into(field, at),
          ];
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
      return into(def.getter(), path);
    case 'string':
    case 'number':
    case 'boolean':
    case 'bigint':
    case 'date':
      // A value that is converted is accepted in any form, an object with any field included.
      return def.coerce === true
        ? [`its input converts whatever comes at "${path}"; write the schema without z.coerce`]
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

/** What is wrong with the input of an operation, at every depth. */
export function inputProblems(input: unknown): string[] {
  try {
    if (!isObjectSchema(input)) {
      return ['its input is not a Zod object; make it with z.strictObject'];
    }
    return walk(input, '', new Set());
  } catch {
    return ['its input cannot be read to its end; write it without a function that fails'];
  }
}
