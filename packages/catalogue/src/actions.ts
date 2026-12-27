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

/** What an event tells of: the closed list of `audit.action.class`. */
const actionClasses = ['change', 'view', 'list', 'export', 'other'] as const;

/** One action of the audit trail, as its event names it. */
export interface Action {
  code: string;
  class: (typeof actionClasses)[number];
  /** The keys that the detail of its event may hold: 20 at most. */
  detailKeys: readonly string[];
  /** Old events carry it and no operation writes it any more. It is never taken off the list. */
  retired?: boolean;
  /** A function of the database writes it, so no operation has to name it. */
  writtenBy?: 'function';
}

/** The pattern of `audit.action.code`. */
export const actionPattern = /^[a-z][a-z0-9_.]{0,62}$/;
const keyPattern = /^[a-z][a-z0-9_]{0,39}$/;
const mostKeys = 20;

type Check = (held: unknown) => string[];

function detailProblems(held: unknown): string[] {
  if (!Array.isArray(held)) return ['its detailKeys is not a list; write [] when it has none'];
  const keys = itemsOf(held);
  if (keys === null) return [notPlain('detailKeys')];
  return [
    ...(keys.length > mostKeys
      ? [`its detailKeys names more than ${String(mostKeys)} keys; name fewer`]
      : []),
    ...keys
      .filter((key) => typeof key !== 'string' || !keyPattern.test(key))
      .map(
        (key) =>
          `its detailKeys names ${shown(key)}, not of the right form; write small letters, digits and underscores, at most 40`,
      ),
    ...repeats('detailKeys', keys),
  ];
}

/** One check for each field of an action: a field without one does not compile. */
const required: Readonly<Record<'code' | 'class' | 'detailKeys', Check>> = {
  code: (held) =>
    typeof held === 'string' && actionPattern.test(held)
      ? []
      : [
          'its code is not of the right form; write small letters, digits, dots and underscores, at most 63',
        ],
  class: (held) => onList('class', held, actionClasses),
  detailKeys: detailProblems,
};
const optional: Readonly<Record<Exclude<keyof Action, keyof typeof required>, Check>> = {
  retired: (held) =>
    typeof held === 'boolean'
      ? []
      : ['its retired is not a yes or no; write true, or leave it out'],
  writtenBy: (held) =>
    held === 'function'
      ? []
      : ['its writtenBy is not on the list; write function, or leave it out'],
};

export interface CheckedAction {
  code: unknown;
  /** Null when something is wrong with it. */
  action: Action | null;
  problems: string[];
}

/** Checks one value as an action. Every field is read once, and nothing of it is run. */
export function checkAction(value: unknown): CheckedAction {
  try {
    if (!isObject(value)) {
      const problems = ['it is not an action; declare it with defineAction'];
      return { code: undefined, action: null, problems };
    }
    const { values, refused, problems } = fieldsOf(value, 'it');
    for (const [field, check] of Object.entries({ ...required, ...optional })) {
      if (refused.has(field)) continue;
      if (values[field] !== undefined) problems.push(...check(values[field]));
      else if (Object.hasOwn(required, field)) problems.push(`${field} is left out; write it`);
    }
    for (const field of Object.keys(values)) {
      if (Object.hasOwn(required, field) || Object.hasOwn(optional, field)) continue;
      problems.push(unknownField(field, 'an action'));
    }
    // Each field was checked above, and each is an ordinary one.
    return {
      code: values.code,
      action: problems.length === 0 ? (value as Action) : null,
      problems,
    };
  } catch {
    const problems = ['it cannot be read; declare it as a plain object with defineAction'];
    return { code: undefined, action: null, problems };
  }
}
