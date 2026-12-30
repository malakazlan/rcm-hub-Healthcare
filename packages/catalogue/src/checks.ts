import type { $ZodTypes } from 'zod/v4/core';
import { actionPattern, type Action } from './actions.ts';
import { codePattern, nameProblems } from './names.ts';
import { callers, firmStates, type Caller, type Operation } from './operation.ts';
import {
  fieldsOf,
  isObject,
  itemsOf,
  notPlain,
  onList,
  repeats,
  shown,
  unknownField,
} from './plain.ts';
import {
  noAuditReasons,
  noChangeAuditReasons,
  noPermissionReasons,
  ownNoticesOperations,
  type NoChangeAuditReason,
} from './reasons.ts';
import { inputProblems, isObjectSchema } from './schemas.ts';

/** The fields of an entry as they come: every value is unknown until it is checked. */
type Entry = Readonly<Record<string, unknown>>;

/** What the check of an entry is given beside it, and what it leaves there. */
interface Around {
  /** The actions by their codes; null for one that is not declared right. */
  actions: ReadonlyMap<string, Action | null>;
  /** Takes the code of every action that an entry names. */
  named: Set<string>;
  /** Takes the schemas that the input of the entry is made of. */
  schemas: Set<$ZodTypes>;
}
type Check = (held: unknown, entry: Entry, field: string, around: Around) => string[];

const kinds: readonly unknown[] = ['read', 'change', 'system'] satisfies Operation['kind'][];
const keys: readonly unknown[] = [
  'client_key',
  'execution_key',
  'step_key',
  'none',
] satisfies Operation['idempotency'][];
const freshnesses: readonly unknown[] = [
  'none',
  'recent',
  'new',
] satisfies Operation['freshness'][];
/** Callers that are no person at a screen: none of them can sign in again when asked. */
const neverSignIn = ['job', 'agent', 'machine'] satisfies Caller[];

const noneYet = (from: string, value: string): Check => {
  const text = value === '[]' ? value : `'${value}'`;
  return (held, _entry, field) =>
    (value === '[]' ? itemsOf(held)?.length === 0 : held === value)
      ? []
      : [
          `its ${field} holds a rule that nobody enforces yet; enforced from ${from}: until then write ${text}`,
        ];
};

function listProblems(field: string, held: unknown, list: readonly unknown[]): string[] {
  const all = list.join(', ');
  if (!Array.isArray(held)) {
    return [`its ${field} is not a list; name at least one of ${all}`];
  }
  const items = itemsOf(held);
  if (items === null) return [notPlain(field)];
  return [
    ...(items.length === 0 ? [`its ${field} is empty; name at least one of ${all}`] : []),
    ...items
      .filter((item) => !list.includes(item))
      .map((item) => `its ${field} names ${shown(item)}, not on the list; write only ${all}`),
    ...repeats(field, items),
  ];
}

/** Whether these are the fields of `{ [key]: ... }` and nothing beside it. */
const holdsOnly = (fields: Entry, key: string): boolean =>
  Object.keys(fields).length === 1 && Object.hasOwn(fields, key);

const isReason = (reasons: object, value: unknown): boolean =>
  typeof value === 'string' && Object.hasOwn(reasons, value);

const isChangeReason = (value: unknown): value is NoChangeAuditReason =>
  isReason(noChangeAuditReasons, value);

const names = (list: unknown, item: string): boolean => itemsOf(list)?.includes(item) === true;

const codeProblems = (code: unknown): string[] =>
  typeof code === 'string' && codePattern.test(code)
    ? []
    : [
        `its permission ${shown(code)} is not a code; write it as area.verb, in small letters, digits and underscores`,
      ];

/** As many as the row of an operation holds: `platform.operation.permissions`. */
const mostPermissions = 10;

/** The reasons with which a caller also changes something: it is their own. */
const ofOneself: ReadonlySet<unknown> = new Set(['own_session', 'own_notices']);

const permissionForm =
  'its permission is not of a known form; write a code, { anyOf: [code, code] } or { none: reason }';

function permissionProblems(held: unknown, entry: Entry): string[] {
  if (typeof held === 'string') return codeProblems(held);
  if (!isObject(held)) return [permissionForm];
  const { values, problems } = fieldsOf(held, 'its permission');
  if (problems.length > 0) return problems;
  if (holdsOnly(values, 'anyOf') && Array.isArray(values.anyOf)) {
    const codes = itemsOf(values.anyOf);
    if (codes === null) return [notPlain('permission anyOf')];
    return [
      ...(codes.length < 2
        ? ['its permission anyOf names fewer than two codes; name two or more, or write the one']
        : []),
      ...(codes.length > mostPermissions
        ? [`its permission anyOf names more than ${String(mostPermissions)} codes; name fewer`]
        : []),
      ...codes.flatMap(codeProblems),
      ...repeats('permission anyOf', codes),
    ];
  }
  if (holdsOnly(values, 'none')) {
    if (!isReason(noPermissionReasons, values.none)) {
      return [
        `its reason for no permission is not on the list; write one of ${Object.keys(noPermissionReasons).join(', ')}, or name its permission`,
      ];
    }
    if (values.none === 'own_notices' && !ownNoticesOperations.includes(entry.name)) {
      return [
        `its reason for no permission is that of ${ownNoticesOperations.join(', ')} alone; name its permission`,
      ];
    }
    return !ofOneself.has(values.none) && (entry.kind === 'change' || entry.kind === 'system')
      ? ['only a read asks for no permission with this reason; name its permission']
      : [];
  }
  return [permissionForm];
}

const auditForm =
  'its audit is not of a known form; write { action: code }, or for a read { none: reason }';

/** What each kind of operation may write: the classes, and the rule as a problem says it. */
const writes: Readonly<
  Record<Operation['kind'], { classes: readonly Action['class'][]; rule: string }>
> = {
  read: {
    classes: ['view', 'list', 'export', 'other'],
    rule: 'a read writes view, list, export or other',
  },
  change: { classes: ['change', 'other'], rule: 'a change writes change or other' },
  system: { classes: ['change', 'other'], rule: 'a system act writes change or other' },
};

/** What does not fit between an entry and the action that it names. */
function fitProblems(code: string, entry: Entry, { actions, named }: Around): string[] {
  named.add(code);
  const action = actions.get(code);
  const its = `its audit action ${shown(code)}`;
  if (action === undefined) return [`${its} is not declared; declare it with defineAction`];
  // What is wrong with the action itself, or with the kind, is told there.
  const kind = (['read', 'change', 'system'] as const).find((one) => one === entry.kind);
  if (action === null || kind === undefined) return [];
  return [
    ...(action.retired === true ? [`${its} is retired; name one that is in use`] : []),
    ...(writes[kind].classes.includes(action.class)
      ? []
      : [`${its} is of the class ${action.class}; ${writes[kind].rule}`]),
    ...(entry.idempotency === 'client_key' &&
    kind !== 'read' &&
    !action.detailKeys.includes('replay')
      ? [
          `${its} does not list the detail replay; add it: a keyed change says there that it was replayed`,
        ]
      : []),
  ];
}

function auditProblems(held: unknown, entry: Entry, _field: string, around: Around): string[] {
  if (!isObject(held)) return [auditForm];
  const { values, problems } = fieldsOf(held, 'its audit');
  if (problems.length > 0) return problems;
  if (holdsOnly(values, 'action')) {
    return typeof values.action === 'string' && actionPattern.test(values.action)
      ? fitProblems(values.action, entry, around)
      : [
          'its audit action is not a code; write small letters, digits, dots and underscores, at most 63',
        ];
  }
  if (holdsOnly(values, 'none')) {
    if (entry.kind === 'change' && isChangeReason(values.none)) {
      const { operation } = noChangeAuditReasons[values.none];
      return entry.name === operation
        ? []
        : [
            `its reason for no audit event is that of ${operation} alone; write audit: { action: ... }`,
          ];
    }
    if (entry.kind === 'change' || entry.kind === 'system') {
      return ['only a read leaves no audit event; write audit: { action: ... }'];
    }
    return isReason(noAuditReasons, values.none)
      ? []
      : [
          `its reason for no audit event is not on the list; write one of ${Object.keys(noAuditReasons).join(', ')}, or name its action`,
        ];
  }
  return [auditForm];
}

/** The callers that bring a key of their own. A client key is that of every other caller. */
const keyOf = { agent: 'execution_key', job: 'step_key' } satisfies Partial<
  Record<Caller, Operation['idempotency']>
>;

function idempotencyProblems(held: unknown, entry: Entry): string[] {
  const unlisted = onList('idempotency', held, keys);
  if (unlisted.length > 0) return unlisted;
  if (entry.kind === 'read') {
    return held === 'none'
      ? []
      : ['a read has no key against a second run; write idempotency none'];
  }
  if (held === 'none') {
    return entry.kind === 'change' || entry.kind === 'system'
      ? [
          'it changes something and has no key against a second run; write client_key, execution_key or step_key',
        ]
      : [];
  }
  const named = itemsOf(entry.callers) ?? [];
  const [owner] = Object.entries(keyOf).find(([, key]) => key === held) ?? [];
  if (owner === undefined) {
    return Object.keys(keyOf)
      .filter((caller) => named.includes(caller))
      .map(
        (caller) =>
          `${String(held)} is a key that the caller ${caller} never brings; take ${caller} out of callers, or write another key`,
      );
  }
  return named.every((caller) => caller === owner)
    ? []
    : [
        `${String(held)} is the key of the caller ${owner}; name ${owner} alone as its caller, or write another key`,
      ];
}

const isOfOneself = (permission: unknown): boolean =>
  isObject(permission) && ofOneself.has(fieldsOf(permission, '').values.none);

const isFunction: Check = (held, _entry, field) =>
  typeof held === 'function' ? [] : [`its ${field} is not a function; write one`];

/** One check for each field of an entry: a field without one does not compile. */
const checks: Readonly<Record<keyof Operation, Check>> = {
  name: nameProblems,
  context: (held) =>
    typeof held === 'string' && /^[a-z][a-z0-9_]*$/.test(held)
      ? []
      : ['its context is not one plain word; write small letters, digits and underscores'],
  kind: (held) => onList('kind', held, kinds),
  permission: permissionProblems,
  callers: (held) => [
    ...listProblems('callers', held, callers),
    ...(names(held, 'agent')
      ? ['the caller agent is enforced from milestone 4; until then leave it out of callers']
      : []),
  ],
  runsIn: (held, entry) => [
    ...listProblems('runsIn', held, firmStates),
    ...(entry.kind === 'change' && names(held, 'leaving') && !isOfOneself(entry.permission)
      ? ['a change does not run for a firm that is leaving; take leaving out of runsIn']
      : []),
  ],
  target: isFunction,
  idempotency: idempotencyProblems,
  input: (held, entry, _field, { schemas }) =>
    inputProblems(held, schemas, entry.idempotency === 'client_key'),
  output: (held) =>
    isObjectSchema(held) ? [] : ['its output is not a Zod object; make it with z.object'],
  audit: auditProblems,
  freshness: (held, entry) => [
    ...onList('freshness', held, freshnesses),
    ...(held === 'recent' || held === 'new'
      ? neverSignIn
          .filter((caller) => names(entry.callers, caller))
          .map(
            (caller) =>
              `the caller ${caller} never signs in; write freshness none, or take ${caller} out of callers`,
          )
      : []),
  ],
  activity: (held) =>
    typeof held === 'boolean' ? [] : ['its activity is not a yes or no; write true or false'],
  proof: noneYet('module 15', 'none'),
  secondPerson: noneYet('module 16', 'none'),
  locks: noneYet('the lock tracer of record 055', '[]'),
  tableUses: noneYet('the table budget of record 002', 'unbounded'),
  access: noneYet('the access functions of record 003', '[]'),
  ports: noneYet('the ports of record 047', '[]'),
  agentText: noneYet('milestone 4', '[]'),
  inverse: noneYet('milestone 4', 'none'),
  agent: noneYet('milestone 4', 'never'),
  limit: noneYet('module 22', 'none'),
  handler: isFunction,
};

export interface Checked {
  name: unknown;
  /** Everything that is wrong with the entry, each a sentence that says what to change. */
  problems: string[];
  /** The schemas its input is made of. */
  schemas: ReadonlySet<$ZodTypes>;
}

/** Checks one value as an entry. Every field is read once, and nothing of the entry is run. */
export function checkEntry(
  value: unknown,
  actions: Around['actions'],
  named: Around['named'],
): Checked {
  const schemas = new Set<$ZodTypes>();
  try {
    if (!isObject(value)) {
      const problems = ['it is not an entry; declare it with defineOperation'];
      return { name: undefined, problems, schemas };
    }
    const { values, refused, problems } = fieldsOf(value, 'it');
    for (const [field, check] of Object.entries(checks)) {
      if (refused.has(field)) continue;
      problems.push(
        ...(values[field] === undefined
          ? [`${field} is left out; write it, also when it is none`]
          : check(values[field], values, field, { actions, named, schemas })),
      );
    }
    for (const field of Object.keys(values)) {
      if (Object.hasOwn(checks, field)) continue;
      problems.push(unknownField(field, 'an entry'));
    }
    return { name: values.name, problems, schemas };
  } catch {
    const problems = ['it cannot be read; declare it as a plain object with defineOperation'];
    return { name: undefined, problems, schemas };
  }
}
