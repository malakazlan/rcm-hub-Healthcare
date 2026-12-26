import { checkEntry } from './checks.ts';
import { nameProblems } from './names.ts';
import type { Operation } from './operation.ts';
import { shown } from './plain.ts';
import { holdSchema } from './schemas.ts';

/** The operations of the product. There is one only when every entry is right. */
export interface Registry {
  ok: true;
  /** Each operation under its name. */
  operations: Readonly<Record<string, Operation>>;
  find: (name: string) => Operation | undefined;
}

export interface Refusal {
  ok: false;
  /** Every problem of every entry, sorted: `<name>: <what is wrong>; <what to do>`. */
  problems: string[];
}

/** The values a declaration holds. A computed one is not asked for: `catalogue` refuses it. */
const valuesIn = (value: object): [string, unknown][] =>
  Object.entries(Object.getOwnPropertyDescriptors(value)).map(([key, field]) => [key, field.value]);

function freeze(value: unknown): void {
  if (typeof value !== 'object' || value === null) return;
  for (const [, held] of valuesIn(value)) freeze(held);
  Object.freeze(value);
}

/** Holds an entry as it is, with the lists inside it. Its schemas are held by `holdSchema`. */
function freezeEntry(entry: object): void {
  for (const [field, value] of valuesIn(entry)) {
    if (field !== 'input' && field !== 'output') freeze(value);
  }
  Object.freeze(entry);
}

/** Declares one operation. A field that is left out does not compile. */
export function defineOperation<Input, Output, Context = unknown>(
  entry: Operation<Input, Output, Context>,
): Operation<Input, Output, Context> {
  freezeEntry(entry);
  return entry;
}

/** The entries as they stand now, a hole as `undefined`; null when there is no list. */
function listOf(entries: unknown): unknown[] | null {
  try {
    return Array.isArray(entries) ? Array.from(entries as unknown[]) : null;
  } catch {
    return null;
  }
}

/** How a problem names its entry: by a right name alone, else by its place. */
function labelOf(name: unknown, index: number): string {
  const place = `entry ${String(index + 1)}`;
  if (typeof name !== 'string') return place;
  return nameProblems(name).length === 0 ? name : `${place} (${shown(name)})`;
}

/**
 * Checks every entry and gives the registry, or every problem and no registry. It takes
 * any value, because an entry can be made past the types, and throws for none.
 */
export function catalogue(entries: readonly unknown[]): Registry | Refusal {
  const list = listOf(entries);
  if (list === null) {
    return { ok: false, problems: ['catalogue: it was given no list; give it a list of entries'] };
  }
  const checked = list.map((entry) => ({ entry, ...checkEntry(entry) }));
  const seen = new Set<unknown>();
  const problems = checked.flatMap(({ name, problems: own }, index) => {
    const isTwice = typeof name === 'string' && seen.has(name);
    seen.add(name);
    return [
      ...own,
      ...(isTwice ? ['it is declared more than once; give each operation a name of its own'] : []),
    ].map((problem) => `${labelOf(name, index)}: ${problem}`);
  });
  if (problems.length > 0) return { ok: false, problems: problems.sort() };

  // Each was checked above, field by field.
  const operations = Object.create(null) as Record<string, Operation>;
  for (const { entry, schemas } of checked) {
    const operation = entry as Operation;
    freezeEntry(operation);
    schemas.forEach(holdSchema);
    operations[operation.name] = operation;
  }
  Object.freeze(operations);
  return Object.freeze({ ok: true, operations, find: (name: string) => operations[name] });
}
