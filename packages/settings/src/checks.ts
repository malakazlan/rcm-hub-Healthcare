import { onlyFields, fieldsOf, itemsOf } from './plain.ts';
import type { Contradiction, ProblemCode } from './problems.ts';
import {
  levels,
  modules,
  secondPersons,
  units,
  weakerDirections,
  type Change,
  type Setting,
  type SettingEntry,
  type ValueType,
} from './setting.ts';
import { textOf } from './values.ts';

/** The form of a key and of a permission code: two to four words with dots between them. */
const dotted = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*){1,3}$/;
const choiceCode = /^[a-z][a-z0-9_]{0,39}$/;
/** The ends of a signed number of 32 bits. */
const lowest = -(2 ** 31);
const highest = 2 ** 31 - 1;

type Read<Value> =
  { readonly value: Value } | { readonly problem: 'range_reversed' | 'choice_named_none' } | null;

/** What a field holds when it has its form; null when it has not. */
type Parse<Value> = (held: unknown) => Read<Value>;

const oneOf =
  <Value>(list: readonly Value[]): Parse<Value> =>
  (held) => {
    const value = list.find((item) => item === held);
    return value === undefined ? null : { value };
  };

const isWhole = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  !Object.is(value, -0) &&
  value >= lowest &&
  value <= highest;

const isCode = (value: unknown): value is string =>
  typeof value === 'string' && choiceCode.test(value);

function parseType(held: unknown): Read<ValueType> {
  const whole = onlyFields(held, ['kind', 'min', 'max']);
  if (whole?.kind === 'whole') {
    const { min, max } = whole;
    if (!isWhole(min) || !isWhole(max)) return null;
    return min > max
      ? { problem: 'range_reversed' }
      : { value: Object.freeze({ kind: 'whole', min, max }) };
  }
  const choice = onlyFields(held, ['kind', 'values']);
  if (choice?.kind === 'choice') {
    const values = itemsOf(choice.values);
    if (values === null || values.length < 2 || values.length > 20) return null;
    if (!values.every(isCode) || new Set(values).size !== values.length) return null;
    return values.includes('none')
      ? { problem: 'choice_named_none' }
      : { value: Object.freeze({ kind: 'choice', values: Object.freeze(values) }) };
  }
  return onlyFields(held, ['kind'])?.kind === 'phone'
    ? { value: Object.freeze({ kind: 'phone' }) }
    : null;
}

function parseChange(held: unknown): Read<Change> {
  if (onlyFields(held, ['by'])?.by === 'release')
    return { value: Object.freeze({ by: 'release' }) };
  const change = onlyFields(held, ['by', 'permission', 'reauthentication']);
  if (change?.by !== 'permission') return null;
  const { permission, reauthentication } = change;
  return typeof permission === 'string' &&
    dotted.test(permission) &&
    typeof reauthentication === 'boolean'
    ? { value: Object.freeze({ by: 'permission', permission, reauthentication }) }
    : null;
}

/** One reader for each field of an entry: a field without one does not compile. */
const parsers: { readonly [Field in keyof Setting]-?: Parse<Setting[Field]> } = {
  key: (held) =>
    typeof held === 'string' && held.length <= 100 && dotted.test(held) ? { value: held } : null,
  module: oneOf(modules),
  type: parseType,
  unit: oneOf(units),
  level: oneOf(levels),
  practiceMayOverride: oneOf([true, false]),
  default: (held) =>
    typeof held === 'string' || typeof held === 'number' ? { value: held } : null,
  change: parseChange,
  secondPerson: oneOf(secondPersons),
  weaker: oneOf(weakerDirections),
};

const mayBeLeftOut: readonly string[] = [
  'unit',
  'practiceMayOverride',
] satisfies (keyof SettingEntry)[];

/** A value of the type as it is declared: a number as a number, not as its text. */
const isOfType = (type: ValueType, value: number | string): boolean =>
  (type.kind === 'whole') === (typeof value === 'number') && textOf(type, value).ok;

/** Each rule between the parts of an entry, as when it is broken. A part that is wrong is absent. */
const broken: Readonly<Record<Contradiction, (entry: Partial<Setting>) => boolean>> = {
  always_without_direction: ({ weaker, secondPerson }) =>
    weaker === 'none' && secondPerson === 'always',
  to_weaken_without_direction: ({ weaker, secondPerson }) =>
    weaker === 'none' && secondPerson === 'to_weaken',
  direction_without_second_person: ({ weaker, secondPerson }) =>
    weaker !== undefined && weaker !== 'none' && secondPerson === 'never',
  // Nothing would be in force that the first value could be judged against.
  direction_without_default: ({ weaker, default: value }) =>
    weaker !== undefined && weaker !== 'none' && value === 'none',
  // For a practice, its own value or the firm's could be the one in force.
  direction_with_override: ({ weaker, practiceMayOverride }) =>
    weaker !== undefined && weaker !== 'none' && practiceMayOverride === true,
  ordered_without_choice: ({ weaker, type }) => weaker === 'ordered' && type?.kind === 'whole',
  direction_without_whole: ({ weaker, type }) =>
    (weaker === 'lower' || weaker === 'higher') && type?.kind === 'choice',
  phone_with_direction: ({ weaker, type }) =>
    type?.kind === 'phone' && weaker !== undefined && weaker !== 'none',
  default_outside_type: ({ type, default: value }) =>
    type !== undefined && value !== undefined && value !== 'none' && !isOfType(type, value),
  fixed_with_second_person: ({ change, secondPerson }) =>
    change?.by === 'release' && secondPerson !== undefined && secondPerson !== 'never',
  fixed_with_direction: ({ change, weaker }) =>
    change?.by === 'release' && weaker !== undefined && weaker !== 'none',
  fixed_without_default: ({ change, default: value }) =>
    change?.by === 'release' && value === 'none',
  second_person_without_reauthentication: ({ change, secondPerson }) =>
    change?.by === 'permission' &&
    !change.reauthentication &&
    secondPerson !== undefined &&
    secondPerson !== 'never',
  direction_without_reauthentication: ({ change, weaker }) =>
    change?.by === 'permission' &&
    !change.reauthentication &&
    weaker !== undefined &&
    weaker !== 'none',
  override_outside_firm: ({ practiceMayOverride, level }) =>
    practiceMayOverride === true && level !== undefined && level !== 'firm',
  unit_without_whole: ({ unit, type }) =>
    unit !== undefined && type !== undefined && type.kind !== 'whole',
};

export type Checked =
  | { readonly setting: Setting }
  /** The key only when it has its form. */
  | { readonly key: string | undefined; readonly codes: readonly ProblemCode[] };

const isWholeEntry = (entry: Partial<Setting>, codes: readonly ProblemCode[]): entry is Setting =>
  codes.length === 0;

/**
 * Checks one value as an entry, and gives a frozen copy of what was checked. Every field is
 * read once, and nothing of the entry is run.
 */
export function checkEntry(value: unknown): Checked {
  const fields = fieldsOf(value);
  if (fields === null) return { key: undefined, codes: ['not_an_entry'] };
  const { values, refused, isPlain } = fields;
  const codes: ProblemCode[] = isPlain ? [] : ['not_plain'];
  const entry: Partial<Setting> = {};
  for (const [name, parse] of Object.entries(parsers)) {
    const field = name as keyof Setting;
    if (values[field] === undefined && !refused.has(field)) {
      if (!mayBeLeftOut.includes(field)) codes.push(`${field}_missing`);
      continue;
    }
    const parsed = parse(values[field]);
    if (parsed === null) codes.push(`${field}_form`);
    else if ('problem' in parsed) codes.push(parsed.problem);
    else Object.assign(entry, { [field]: parsed.value });
  }
  for (const field of [...Object.keys(values), ...refused]) {
    if (!Object.hasOwn(parsers, field)) codes.push('unknown_field');
  }
  for (const [code, isBroken] of Object.entries(broken)) {
    if (isBroken(entry)) codes.push(code as Contradiction);
  }
  const setting = { ...entry, practiceMayOverride: entry.practiceMayOverride ?? false };
  return isWholeEntry(setting, codes)
    ? { setting: Object.freeze(setting) }
    : { key: entry.key, codes };
}
