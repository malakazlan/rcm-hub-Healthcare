import { types } from 'node:util';
import { fieldsOf, isObject, itemsOf, onList, shown, unknownField } from './plain.ts';

// The words that the database takes too: `queue.step_kind` holds a row to the same lists.
const sides = ['firm', 'platform'] as const;
const classes = ['interactive', 'normal', 'bulk', 'import', 'reading'] as const;
const runtimes = ['none', 'node', 'python'] as const;
const roles = ['job_interactive', 'job_normal', 'job_platform', 'job_bulk', 'import'] as const;
const purposes = ['job', 'step'] as const;

/**
 * One kind of step that the code can run, with everything that whoever queues a step may
 * not choose (record 014).
 */
export interface StepKind {
  code: string;
  /** Whether it is a step of a firm's job or of a run of the platform. */
  of: (typeof sides)[number];
  class: (typeof classes)[number];
  /** The child program that the step needs. */
  runtime: (typeof runtimes)[number];
  /** The job role that runs it. A word of this list, and not a role of the database. */
  role: (typeof roles)[number];
  /** How often a take of it may end without an answer: 1 to 20. */
  maxCrashes: number;
  /** How often it may fail: 1 to 20. */
  maxFailures: number;
  /** `step` only for the steps of an agent's run. */
  purposeFrom: (typeof purposes)[number];
  /** The durable row that the step locks and tests before its effect, by its key. */
  owner: { table: string; key: string };
}

/** The list is not made. Every problem is one line: `step kind <code>: <what is wrong>`. */
export class StepKindsRefused extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super(['step kinds refused:', ...problems].join('\n  '));
    this.problems = problems;
  }
}

/** Every list that `stepKindList` made, and nothing that only looks like one. */
const made = new WeakSet();
export const isMadeList = (list: unknown): boolean =>
  typeof list === 'object' && list !== null && made.has(list);

/** The pattern of `queue.step.step_kind`. */
const codePattern = /^[a-z][a-z0-9_.]{0,62}$/;
const columnPattern = /^[a-z][a-z0-9_]{0,62}$/;
const most = 20;
/** The schema of the envelopes. One goes at the end of its step, so none is a durable row. */
const queue = 'queue.';

type Check = (held: unknown, tables: readonly string[]) => string[];

const count =
  (field: string): Check =>
  (held) =>
    Number.isInteger(held) && Number(held) >= 1 && Number(held) <= most
      ? []
      : [`its ${field} is not a whole number from 1 to ${String(most)}`];
const word =
  (field: string, list: readonly string[]): Check =>
  (held) =>
    onList(field, held, list);

function ownerProblems(held: unknown, tables: readonly string[]): string[] {
  if (!isObject(held)) {
    return ['its owner is not { table, key }; name the row that the step locks and tests'];
  }
  const { values, problems } = fieldsOf(held, 'its owner');
  const { table, key, ...others } = values;
  return [
    ...problems,
    ...(typeof table === 'string' && tables.includes(table)
      ? []
      : ['its owner names no table that the product declares; correct its name']),
    ...(typeof table === 'string' && table.startsWith(queue)
      ? ['its owner is a table of the queue; name the durable row of its own']
      : []),
    ...(typeof key === 'string' && columnPattern.test(key)
      ? []
      : ['its owner names no key; name the column by which the row is found']),
    ...Object.keys(others).map((field) => unknownField(field, 'an owner')),
  ];
}

/** One check for each field of a kind: a field without one does not compile. */
const fields: Readonly<Record<keyof StepKind, Check>> = {
  code: (held) =>
    typeof held === 'string' && codePattern.test(held)
      ? []
      : [
          'its code is not of the right form; write small letters, digits, dots and underscores, at most 63',
        ],
  of: word('of', sides),
  class: word('class', classes),
  runtime: word('runtime', runtimes),
  role: word('role', roles),
  maxCrashes: count('maxCrashes'),
  maxFailures: count('maxFailures'),
  purposeFrom: word('purposeFrom', purposes),
  owner: ownerProblems,
};

/** What does not go together, each field being right by itself. */
const together = (kind: Readonly<Record<string, unknown>>): string[] => [
  ...((kind.of === 'platform') === (kind.role === 'job_platform')
    ? []
    : ['the steps of the platform, and no others, run under the role job_platform']),
  ...(kind.of === 'platform' && kind.purposeFrom === 'step'
    ? ['a step of the platform has the purpose of its job']
    : []),
  ...((kind.class === 'import') === (kind.role === 'import')
    ? []
    : ['the class import and the role import go together']),
  ...(kind.class === 'reading' && kind.runtime === 'none'
    ? ['a step of the class reading needs a child program, so its runtime is not none']
    : []),
];

/** Checks one value as a kind. Every field is read once, and nothing of it is run. */
function checkKind(
  value: unknown,
  tables: readonly string[],
): { code: unknown; kind: StepKind | null; problems: string[] } {
  if (!isObject(value)) {
    const problems = ['it is not a step kind; write it as { ... }'];
    return { code: undefined, kind: null, problems };
  }
  let code: unknown;
  try {
    const { values, refused, problems } = fieldsOf(value, 'it');
    ({ code } = values);
    for (const [field, check] of Object.entries(fields)) {
      if (refused.has(field)) continue;
      problems.push(
        ...(values[field] === undefined
          ? [`${field} is left out; write it`]
          : check(values[field], tables)),
      );
    }
    for (const field of Object.keys(values)) {
      if (!Object.hasOwn(fields, field)) problems.push(unknownField(field, 'a step kind'));
    }
    if (problems.length === 0) problems.push(...together(values));
    if (problems.length > 0) return { code, kind: null, problems };
    // Each field was checked above. A copy, so that who holds the entry changes nothing.
    const kind = structuredClone({ ...values }) as unknown as StepKind;
    Object.freeze(kind.owner);
    return { code, kind: Object.freeze(kind), problems };
  } catch {
    const problems = ['it cannot be read; write it as a plain object'];
    return { code, kind: null, problems };
  }
}

/** How a problem names its kind: by a right code alone, else by its place. */
function labelOf(code: unknown, index: number): string {
  const place = `step kind ${String(index + 1)}`;
  if (typeof code !== 'string') return place;
  return codePattern.test(code) ? `step kind ${code}` : `${place} (${shown(code)})`;
}

/**
 * Checks every kind and gives the list, or throws `StepKindsRefused` with every problem.
 * `tables` are the names of the tables that the product declares: this package does not
 * know them, and a kind names the one that holds its durable row.
 */
export function stepKindList(
  kinds: readonly unknown[],
  tables: readonly string[],
): readonly StepKind[] {
  const items = types.isProxy(kinds) ? null : itemsOf(kinds);
  if (items === null) throw new StepKindsRefused(['there is no plain list of step kinds']);
  const checked = items.map((item) => checkKind(item, tables));
  const codes = checked.map(({ code }) => code);
  const problems = checked.flatMap(({ code, problems: own }, index) =>
    [
      ...own,
      ...(typeof code === 'string' && codes.indexOf(code) !== index
        ? ['it is declared more than once; give each kind a code of its own']
        : []),
    ].map((problem) => `${labelOf(code, index)}: ${problem}`),
  );
  if (problems.length > 0) throw new StepKindsRefused(problems.sort());
  const list = Object.freeze(checked.flatMap(({ kind }) => (kind === null ? [] : [kind])));
  made.add(list);
  return list;
}

/**
 * The kinds of the product. A module that queues work adds its own here, and a release
 * brings them into the database. `stepKindList` checks them, at every release and in the
 * tests: a kind that is wrong stops both.
 */
export const stepKinds: readonly StepKind[] = Object.freeze([
  {
    code: 'file.check',
    of: 'firm',
    class: 'reading',
    runtime: 'node',
    role: 'job_normal',
    maxCrashes: 3,
    maxFailures: 3,
    purposeFrom: 'job',
    owner: { table: 'files.received_file', key: 'id' },
  },
  {
    code: 'file.read',
    of: 'firm',
    class: 'reading',
    runtime: 'python',
    role: 'job_normal',
    maxCrashes: 3,
    maxFailures: 3,
    purposeFrom: 'job',
    owner: { table: 'files.part', key: 'id' },
  },
]);
