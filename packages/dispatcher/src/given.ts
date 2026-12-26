import type { Operation, Target } from '@rcm/catalogue';
import type { Act } from '@rcm/data';
import { safeParse, type $ZodIssue } from 'zod/v4/core';

/** A value of its own, or that there is none: what holds a function is no input. */
export type Copied = { value: unknown } | null;

/** A copy that shares nothing with the value, each field of which is read once. */
export function copied(value: unknown): Copied {
  try {
    return { value: structuredClone(value) };
  } catch {
    return null;
  }
}

const mostFields = 20;

/**
 * Where the problems are: names of the schema and places in a list. A field that the schema
 * does not name is told by the object it stands in, since its name is what the caller made
 * up; the input itself has no name and is left out.
 */
const fieldsOf = (issues: readonly $ZodIssue[]): string[] =>
  [...new Set(issues.map(({ path }) => path.map(String).join('.')))]
    .filter((path) => path !== '')
    .sort()
    .slice(0, mostFields);

/** What the schema of the entry makes of an input, or the fields that do not fit it. */
export function parsedBy(
  schema: Operation['input'],
  input: Copied,
): { value: unknown } | { fields: string[] } {
  if (input === null) return { fields: [] };
  const read = safeParse(schema, input.value);
  return read.success ? { value: read.data } : { fields: fieldsOf(read.error.issues) };
}

/** The client key of a change: a uuid as text gives it one form only. */
export const isKey = (key: unknown): key is string =>
  typeof key === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(key);

function textOf(value: unknown): string {
  if (typeof value !== 'string') throw new Error('a target names a practice or a record by a text');
  return value;
}

/** The items as they stand, a hole as `undefined`, which no item may be. */
function listOf<Item>(value: unknown, itemOf: (held: unknown) => Item): Item[] {
  if (!Array.isArray(value)) throw new Error('a target names practices and records in a list');
  return Array.from(value as unknown[], itemOf);
}

/** What the entry said the call touches, each field read once. Throws for any other form. */
export function targetFrom(value: unknown): Target {
  const { firm, practices, records, then } = value as Record<string, unknown>;
  if (typeof then === 'function') {
    // Refused here, so nobody else waits for it: its failing would end the process.
    Promise.resolve(value).catch(() => undefined);
    throw new Error('a target is told at once, not promised');
  }
  if (firm !== undefined) {
    if (firm !== true || practices !== undefined || records !== undefined) {
      throw new Error('a target is the whole firm, or names practices');
    }
    return { firm };
  }
  return {
    practices: listOf(practices, textOf),
    ...(records !== undefined && {
      records: listOf(records, (held) => {
        const { type, id } = held as Record<string, unknown>;
        return { type: textOf(type), id: textOf(id) };
      }),
    }),
  };
}

/** What a refused or failed event says the call was about. */
export function subjectOf(target: Target): NonNullable<Act['subject']> {
  if ('firm' in target) return {};
  const [practice] = target.practices;
  const [record] = target.records ?? [];
  return { ...(practice !== undefined && { practice }), ...(record && { record }) };
}
