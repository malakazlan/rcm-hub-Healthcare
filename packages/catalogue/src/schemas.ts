import {
  $ZodType,
  _minLength,
  _toLowerCase,
  _toUpperCase,
  _trim,
  type $ZodCheck,
  type $ZodTypes,
} from 'zod/v4/core';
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
 * The checks that make the same of the same value. A new one is a change here. All but one
 * only look at the value. Of the formats, read in Zod 4.6.7, `url` alone writes the text
 * anew: without the space around it and the tabs and line breaks in it, or, with
 * `normalize`, as the standard writes the address. Both follow from the text alone.
 */
const steadyChecks: readonly string[] = [
  'bigint_format',
  'describe',
  'greater_than',
  'length_equals',
  'less_than',
  'max_length',
  'meta',
  'min_length',
  'multiple_of',
  'number_format',
  'string_format',
];
type CheckDef = $ZodCheck['_zod']['def'];
/** The code of the function with which a check changes a value. */
const changeOf = (def: CheckDef): string =>
  Function.prototype.toString.call(Object.getOwnPropertyDescriptor(def, 'tx')?.value);
/**
 * The changes of a text that are Zod's own and name nothing beside the text. Zod makes them
 * with a new function each time and gives them no name, so they are known by their code.
 * That holds only for code that uses nothing from around it, so `normalize` and `slugify`
 * are not among them. Nor is a native or a bound function, whose code does not say what it
 * does: if Zod makes one of these so, it is refused.
 */
const ownChanges: ReadonlySet<string> = new Set(
  [_trim(), _toLowerCase(), _toUpperCase()]
    .map(({ _zod }) => changeOf(_zod.def))
    .filter((code) => !code.includes('[native code]')),
);
/** The condition that Zod gives a check of a length: it looks whether there is a length. */
const ownCondition = _minLength(0)._zod.def.when;

function checkProblems(def: CheckDef, place: string): string[] {
  // A condition is given the place of the value, and can put another there.
  if (def.when !== undefined && def.when !== ownCondition) {
    return [
      `its input has a check at ${place} with a condition of its own (when), which can change what comes; an entry with a client key takes what was sent: leave the condition out`,
    ];
  }
  if (steadyChecks.includes(def.check)) return [];
  // The function of `refine` is given the value, and that of `superRefine` or `check` its
  // place too. A `refine` that changes an object it is given is not found here. It fails
  // safe: the key is claimed on what the handler then gets.
  if (def.check === 'custom' && 'fn' in def) return [];
  if (def.check === 'overwrite' && ownChanges.has(changeOf(def))) return [];
  return def.check === 'custom' || def.check === 'overwrite'
    ? [canChange(place)]
    : [
        `its input has the check ${shown(def.check)} at ${place}, which is not on the list for an entry with a client key; leave it out`,
      ];
}
const canChange = (place: string): string =>
  `its input has a function at ${place} that can change what comes; an entry with a client key takes what was sent: check it with refine, and let the handler change it`;

/** What no text of JSON holds, or null. */
function notInJson(value: unknown): string | null {
  if (typeof value === 'bigint') return 'a big integer';
  if (value === undefined) return 'undefined';
  return typeof value === 'number' && !Number.isFinite(value) ? 'no finite number' : null;
}

/** The kinds of value in a schema that JSON does not carry. */
function notCarried({ _zod: { def } }: $ZodTypes): (string | null)[] {
  switch (def.type) {
    // One that is converted is refused for every entry.
    case 'date':
      return [def.coerce ? null : 'a date'];
    case 'bigint':
      return [def.coerce ? null : 'a big integer'];
    case 'undefined':
      return ['undefined'];
    case 'literal':
      return def.values.map(notInJson);
    case 'enum':
      return Object.values(def.entries).map(notInJson);
    default:
      return [];
  }
}

/**
 * What is wrong with one schema in the input of an entry with a client key, beside what is
 * wrong for every entry. The key stands for the input as it was parsed, so the same call
 * sent twice has to give the same input twice. A default is refused whatever it is: Zod
 * keeps one that is a value and one that a function works out in the same form, and which
 * it is cannot be told without running it. The handler applies a default, once the key is
 * claimed on what was sent.
 */
function keyedProblems(schema: $ZodTypes, path: string): string[] {
  const { def } = schema._zod;
  const place = path === '' ? 'the top' : shown(path);
  return [
    ...(def.type === 'default' || def.type === 'prefault'
      ? [
          `its input has a default at ${place}; an entry with a client key takes none: let the handler apply it, once the key is claimed on what was sent`,
        ]
      : []),
    ...notCarried(schema)
      .filter((what) => what !== null)
      .map(
        (what) =>
          `its input holds ${what} at ${place}, which JSON cannot carry unchanged; an entry with a client key takes text, numbers, yes or no, lists and objects`,
      ),
    ...(def.type === 'pipe' && 'transform' in def ? [canChange(place)] : []),
    // A schema can be a check itself: that of a uuid is.
    ...('check' in def ? checkProblems(def, place) : []),
    ...(def.checks ?? []).flatMap((check) => checkProblems(check._zod.def, place)),
  ];
}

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
  isKeyed: boolean,
): string[] {
  const schema = asSchema(value);
  if (schema === null) return [notAllowed('something that is not a schema', path)];
  if (above.has(schema)) return [];
  above.add(schema);
  visited.add(schema);
  const problems = [
    ...(isKeyed ? keyedProblems(schema, path) : []),
    ...inside(schema, path, (inner, at) => walk(inner, at, above, visited, isKeyed)),
  ];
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
 * schema that was walked, to be held as it is once the entry is registered. `isKeyed` is
 * whether the entry has a client key.
 */
export function inputProblems(input: unknown, visited: Set<$ZodTypes>, isKeyed: boolean): string[] {
  try {
    if (!isObjectSchema(input)) {
      return ['its input is not a Zod object; make it with z.strictObject'];
    }
    return walk(input, '', new Set(), visited, isKeyed);
  } catch {
    return ['its input cannot be read to its end; write it without a function that fails'];
  }
}

/** Zod writes these again into the definition it was given whenever a schema is copied. */
const rewritten = ['inclusive', 'format'];

/**
 * Holds a schema as the walk found it, with the checks on it. Zod reads its definition at the first use and not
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
  hold(def);
  for (const check of def.checks ?? []) hold(check._zod.def);
}

/** Holds each field of a definition, and lets no other in. */
function hold(def: object): void {
  for (const [key, field] of Object.entries(Object.getOwnPropertyDescriptors(def))) {
    if (rewritten.includes(key)) continue;
    Object.defineProperty(def, key, {
      configurable: false,
      ...('value' in field ? { writable: false } : {}),
    });
  }
  Object.preventExtensions(def);
}
