import { types } from 'node:util';
import { actionPattern, checkAction, type Action } from './actions.ts';
import { checkEntry } from './checks.ts';
import { nameProblems } from './names.ts';
import type { Operation } from './operation.ts';
import { shown } from './plain.ts';
import { holdSchema } from './schemas.ts';

/** The operations of the product and the actions they write. There is one only when every entry is right. */
export interface Registry {
  ok: true;
  /** Each operation under its name. */
  operations: Readonly<Record<string, Operation>>;
  find: (name: string) => Operation | undefined;
  /** Each action of the audit trail under its code, the retired ones too. */
  actions: Readonly<Record<string, Action>>;
}

/** Every registry that `catalogue` made, and nothing that only looks like one. */
const made = new WeakSet();
export const isMade = (registry: Registry): boolean => made.has(registry);

export interface Refusal {
  ok: false;
  /** Every problem of both lists, sorted: `<name>: <what is wrong>; <what to do>`. */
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

/** Declares one action of the audit trail. As with an operation, `catalogue` checks it. */
export function defineAction(action: Action): Action {
  freeze(action);
  return action;
}

/** More than any list of ours holds. A list can say that it is longer than it could be read. */
const mostItems = 10_000;

/**
 * The items as they stand now, without running anything of the list: a hole and a computed
 * item are `undefined`. Null when there is no list, or a proxy, which can answer otherwise
 * the next time.
 */
function listOf(items: unknown): unknown[] | null {
  if (types.isProxy(items) || !Array.isArray(items) || items.length > mostItems) return null;
  return Array.from(
    { length: items.length },
    (_, index) => Object.getOwnPropertyDescriptor(items, index)?.value as unknown,
  );
}

/** How a problem names its entry: by a right name alone, else by its place. */
function labelOf(name: unknown, index: number): string {
  const place = `entry ${String(index + 1)}`;
  if (typeof name !== 'string') return place;
  return nameProblems(name).length === 0 ? name : `${place} (${shown(name)})`;
}

/** The same of an action. */
function actionLabelOf(code: unknown, index: number): string {
  const place = `action ${String(index + 1)}`;
  if (typeof code !== 'string') return place;
  return actionPattern.test(code) ? `action ${code}` : `${place} (${shown(code)})`;
}

/** The places of the names that an earlier place of the list has already. */
function repeatedIn(names: readonly unknown[]): ReadonlySet<number> {
  const first = new Map<unknown, number>();
  names.forEach((name, index) => {
    if (!first.has(name)) first.set(name, index);
  });
  return new Set(
    names.flatMap((name, index) =>
      typeof name === 'string' && first.get(name) !== index ? [index] : [],
    ),
  );
}

/**
 * Checks every entry and every action, and that they fit each other, and gives the registry,
 * or every problem and no registry. It takes any value, because an entry can be made past
 * the types, and throws for none.
 */
export function catalogue(
  entries: readonly unknown[],
  actions: readonly unknown[],
): Registry | Refusal {
  const entryList = listOf(entries);
  const actionList = listOf(actions);
  if (entryList === null || actionList === null) {
    const problems = [
      ...(entryList === null ? ['catalogue: it was given no list; give it a list of entries'] : []),
      ...(actionList === null
        ? ['catalogue: it was given no list of actions; give it a list of them']
        : []),
    ];
    return { ok: false, problems };
  }

  const checkedActions = actionList.map(checkAction);
  const declared = new Map<string, Action | null>();
  for (const { code, action } of checkedActions) {
    if (typeof code === 'string' && !declared.has(code)) declared.set(code, action);
  }
  const named = new Set<string>();
  const checked = entryList.map((entry) => ({ entry, ...checkEntry(entry, declared, named) }));

  const sameName = repeatedIn(checked.map(({ name }) => name));
  const sameCode = repeatedIn(checkedActions.map(({ code }) => code));
  const problems = [
    ...checked.flatMap(({ name, problems: own }, index) =>
      [
        ...own,
        ...(sameName.has(index)
          ? ['it is declared more than once; give each operation a name of its own']
          : []),
      ].map((problem) => `${labelOf(name, index)}: ${problem}`),
    ),
    ...checkedActions.flatMap(({ code, action, problems: own }, index) =>
      [
        ...own,
        ...(sameCode.has(index)
          ? ['it is declared more than once; give each action a code of its own']
          : []),
        ...(action !== null &&
        action.retired !== true &&
        action.writtenBy === undefined &&
        !named.has(action.code)
          ? [
              'no operation names it; write retired: true if none does any more, or writtenBy: "function" if a function writes it',
            ]
          : []),
      ].map((problem) => `${actionLabelOf(code, index)}: ${problem}`),
    ),
  ];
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
  const byCode = Object.create(null) as Record<string, Action>;
  for (const { action } of checkedActions) {
    if (action !== null) byCode[action.code] = defineAction(action);
  }
  Object.freeze(byCode);
  const registry: Registry = Object.freeze({
    ok: true,
    operations,
    find: (name: string) => operations[name],
    actions: byCode,
  });
  made.add(registry);
  return registry;
}
