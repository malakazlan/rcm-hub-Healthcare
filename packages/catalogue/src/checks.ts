import { codePattern, nameProblems } from './names.ts';
import { callers, firmStates, type Caller, type Operation } from './operation.ts';
import { noAuditReasons, noPermissionReasons } from './reasons.ts';
import { inputProblems, isObjectSchema } from './schemas.ts';

/** An entry as it comes: every value is unknown until it is checked. */
type Entry = Readonly<Record<string, unknown>>;

export const isEntry = (value: unknown): value is Entry =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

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
/** The pattern of `audit.action.code`. */
const actionPattern = /^[a-z][a-z0-9_.]{0,62}$/;

const noneYet = (from: string, value: string): Check => {
  const text = value === '[]' ? value : `'${value}'`;
  return (held, _entry, field) =>
    (value === '[]' ? Array.isArray(held) && held.length === 0 : held === value)
      ? []
      : [
          `its ${field} holds a rule that nobody enforces yet; enforced from ${from}: until then write ${text}`,
        ];
};

/** A value as a sentence can hold it. */
const shown = (value: unknown): string =>
  typeof value === 'string' ? JSON.stringify(value) : `a value of the type ${typeof value}`;

const onList = (field: string, value: unknown, list: readonly unknown[]): string[] =>
  list.includes(value) ? [] : [`its ${field} is not on the list; write one of ${list.join(', ')}`];

const repeats = (field: string, items: readonly unknown[]): string[] =>
  [...new Set(items.filter((item, index) => items.indexOf(item) !== index))].map(
    (item) => `its ${field} repeats ${shown(item)}; name it once`,
  );

function listProblems(field: string, held: unknown, list: readonly unknown[]): string[] {
  const all = list.join(', ');
  if (!Array.isArray(held)) {
    return [`its ${field} is not a list; name at least one of ${all}`];
  }
  const items: unknown[] = [...(held as unknown[])];
  return [
    ...(items.length === 0 ? [`its ${field} is empty; name at least one of ${all}`] : []),
    ...items
      .filter((item) => !list.includes(item))
      .map(
        (item) => `its ${field} names ${shown(item)}, which is not on the list; write only ${all}`,
      ),
    ...repeats(field, items),
  ];
}

/** Whether a value is `{ [key]: ... }` and nothing beside it. */
const holdsOnly = <Key extends string>(value: unknown, key: Key): value is Record<Key, unknown> =>
  isEntry(value) && Object.keys(value).length === 1 && Object.hasOwn(value, key);

const isReason = (reasons: object, value: unknown): boolean =>
  typeof value === 'string' && Object.hasOwn(reasons, value);

const names = (list: unknown, item: string): boolean => Array.isArray(list) && list.includes(item);

const codeProblems = (code: unknown): string[] =>
  typeof code === 'string' && codePattern.test(code)
    ? []
    : [
        `its permission ${shown(code)} is not a code; write it as area.verb, in small letters, digits and underscores`,
      ];

function permissionProblems(held: unknown, entry: Entry): string[] {
  if (typeof held === 'string') return codeProblems(held);
  if (holdsOnly(held, 'anyOf') && Array.isArray(held.anyOf)) {
    const codes: unknown[] = [...(held.anyOf as unknown[])];
    return [
      ...(codes.length < 2
        ? ['its permission anyOf names fewer than two codes; name two or more, or write the one']
        : []),
      ...codes.flatMap(codeProblems),
      ...repeats('permission anyOf', codes),
    ];
  }
  if (holdsOnly(held, 'none')) {
    if (!isReason(noPermissionReasons, held.none)) {
      return [
        `its reason for no permission is not on the list; write one of ${Object.keys(noPermissionReasons).join(', ')}, or name its permission`,
      ];
    }
    return held.none !== 'own_session' && (entry.kind === 'change' || entry.kind === 'system')
      ? ['only a read asks for no permission with this reason; name its permission']
      : [];
  }
  return [
    'its permission is not of a known form; write a code, { anyOf: [code, code] } or { none: reason }',
  ];
}

function auditProblems(held: unknown, entry: Entry): string[] {
  if (holdsOnly(held, 'action')) {
    return typeof held.action === 'string' && actionPattern.test(held.action)
      ? []
      : [
          'its audit action is not a code; write small letters, digits, dots and underscores, at most 63',
        ];
  }
  if (holdsOnly(held, 'none')) {
    if (entry.kind === 'change' || entry.kind === 'system') {
      return ['only a read leaves no audit event; write audit: { action: ... }'];
    }
    return isReason(noAuditReasons, held.none)
      ? []
      : [
          `its reason for no audit event is not on the list; write one of ${Object.keys(noAuditReasons).join(', ')}, or name its action`,
        ];
  }
  return [
    'its audit is not of a known form; write { action: code }, or for a read { none: reason }',
  ];
}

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
  const owner = held === 'step_key' ? 'job' : held === 'execution_key' ? 'agent' : null;
  return owner !== null && Array.isArray(entry.callers) && !names(entry.callers, owner)
    ? [
        `${String(held)} is the key of the caller ${owner}; name ${owner} among its callers, or write another key`,
      ]
    : [];
}

type Check = (held: unknown, entry: Entry, field: string) => string[];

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
    ...(entry.kind === 'change' &&
    names(held, 'leaving') &&
    !(holdsOnly(entry.permission, 'none') && entry.permission.none === 'own_session')
      ? ['a change does not run for a firm that is leaving; take leaving out of runsIn']
      : []),
  ],
  target: isFunction,
  idempotency: idempotencyProblems,
  input: inputProblems,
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

/** Everything that is wrong with one entry, each a sentence that says what to change. */
export const entryProblems = (entry: Entry): string[] => [
  ...Object.entries(checks).flatMap(([field, check]) =>
    !Object.hasOwn(entry, field) || entry[field] === undefined
      ? [`${field} is left out; write it, also when it is none`]
      : check(entry[field], entry, field),
  ),
  ...Object.keys(entry)
    .filter((field) => !Object.hasOwn(checks, field))
    .map((field) => `${field} is not a field of an entry; take it out, or correct its name`),
];
