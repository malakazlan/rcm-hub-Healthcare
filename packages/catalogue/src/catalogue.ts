import { entryProblems, isEntry } from './checks.ts';
import type { Operation } from './operation.ts';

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

function freeze(value: unknown): void {
  if (typeof value !== 'object' || value === null) return;
  Object.values(value).forEach(freeze);
  Object.freeze(value);
}

/** Holds an entry as it is, with the lists inside it. Zod still writes to its own schemas. */
function freezeEntry(entry: object): void {
  for (const [field, value] of Object.entries(entry)) {
    if (field !== 'input' && field !== 'output') freeze(value);
  }
  Object.freeze(entry);
}

/** Declares one operation. A field that is left out does not compile. */
export function defineOperation<Input, Output>(
  entry: Operation<Input, Output>,
): Operation<Input, Output> {
  freezeEntry(entry);
  return entry;
}

/**
 * Checks every entry and gives the registry, or every problem and no registry. It takes
 * any value, because an entry can be made past the types, and throws for none.
 */
export function catalogue(entries: readonly unknown[]): Registry | Refusal {
  const seen = new Set<string>();
  const problems = entries.flatMap((entry, index) => {
    const position = `entry ${String(index + 1)}`;
    if (!isEntry(entry))
      return [`${position}: it is not an entry; declare it with defineOperation`];
    const { name } = entry;
    const isNamed = typeof name === 'string' && name !== '';
    const isTwice = isNamed && seen.has(name);
    if (isNamed) seen.add(name);
    return [
      ...entryProblems(entry),
      ...(isTwice ? ['it is declared more than once; give each operation a name of its own'] : []),
    ].map((problem) => `${isNamed ? name : position}: ${problem}`);
  });
  if (problems.length > 0) return { ok: false, problems: problems.sort() };

  // Each was checked above, field by field.
  const operations = Object.create(null) as Record<string, Operation>;
  for (const entry of entries as readonly Operation[]) {
    freezeEntry(entry);
    operations[entry.name] = entry;
  }
  Object.freeze(operations);
  return Object.freeze({ ok: true, operations, find: (name: string) => operations[name] });
}
