import { forms, type Form } from './forms.ts';
import { fieldsOf, itemsOf } from './plain.ts';

/** What a hash is made for. A hash of one purpose never equals a hash of another. */
export interface Purpose {
  readonly name: string;
  /** Which hash key it is made with: that of the firm, or that of the platform. */
  readonly key: 'firm' | 'platform';
  /** Version 1 is the first. None is ever removed or edited: a change is a new version. */
  readonly versions: readonly PurposeVersion[];
}

export interface PurposeVersion {
  /** The version of the hash key, 1 to 255. */
  readonly keyVersion: number;
  /** What is hashed, in this order. */
  readonly fields: readonly { readonly name: string; readonly form: Form }[];
  /** False when it is kept for old rows: no new hash and no lookup. */
  readonly live: boolean;
}

/** A list of purposes. There is one only when every purpose is right. */
export interface PurposeList {
  ok: true;
  /** The list's own purpose of this name, the only one a hash is made for. */
  find: (name: string) => Purpose | undefined;
  /** Whether this very object is a purpose of the list, and not one that looks like it. */
  holds: (purpose: Purpose) => boolean;
}

export interface Refusal {
  ok: false;
  /** Every problem of every purpose, sorted: `<name>: <what is wrong>; <what to do>`. */
  problems: string[];
}

const isName = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z][a-z0-9_]{0,62}$/.test(value);

const nameRule = 'give it 1 to 63 small letters, digits and underscores, a letter first';

type Say = (problem: string) => void;

/** The fields of a declaration when they are exactly these, else a problem and none. */
function declared<Name extends string>(
  value: unknown,
  names: readonly Name[],
  what: string,
  say: Say,
): Record<Name, unknown> | null {
  const fields = fieldsOf(value);
  if (fields?.size === names.length && names.every((name) => fields.has(name))) {
    return Object.fromEntries(fields) as Record<Name, unknown>;
  }
  say(`${what} is not an object of ${names.join(', ')}; write exactly these, as plain values`);
  return null;
}

/** The items of a declared list when there are 1 to `most` of them, else a problem and none. */
function listOf(value: unknown, most: number, what: string, say: Say): unknown[] {
  const items = itemsOf(value);
  if (items !== null && items.length >= 1 && items.length <= most) return items;
  say(`it has no list of 1 to ${String(most)} ${what}; write one`);
  return [];
}

function fieldFrom(value: unknown, what: string, say: Say): PurposeVersion['fields'][number] {
  const field = declared(value, ['name', 'form'], what, say);
  if (field !== null && !isName(field.name)) say(`${what} has a wrong name; ${nameRule}`);
  if (field !== null && !(typeof field.form === 'string' && Object.hasOwn(forms, field.form))) {
    say(`${what} has no form of the list; use one of ${Object.keys(forms).join(', ')}`);
  }
  return Object.freeze({ ...field }) as PurposeVersion['fields'][number];
}

function versionFrom(value: unknown, what: string, say: Say): PurposeVersion {
  const version = declared(value, ['keyVersion', 'fields', 'live'], what, say);
  if (version === null) return { keyVersion: 0, fields: [], live: true };
  const { keyVersion, live } = version;
  if (!(Number.isInteger(keyVersion) && Number(keyVersion) >= 1 && Number(keyVersion) <= 255)) {
    say(`${what} has a wrong key version; give it a whole number from 1 to 255`);
  }
  if (typeof live !== 'boolean') say(`${what} does not say if it is live; write true or false`);
  const fields = listOf(version.fields, 16, `fields in ${what}`, say).map((field, index) =>
    fieldFrom(field, `field ${String(index + 1)} of ${what}`, say),
  );
  const names = fields.map(({ name }) => name).filter(isName);
  if (new Set(names).size < names.length) {
    say(`${what} has two fields of one name; give each a name of its own`);
  }
  return Object.freeze({
    keyVersion,
    fields: Object.freeze(fields),
    live: live !== false,
  }) as PurposeVersion;
}

/** The purpose as the list holds it: a copy, read once, that nothing changes. */
function purposeFrom(value: unknown, say: Say): Purpose | null {
  const purpose = declared(value, ['name', 'key', 'versions'], 'it', say);
  if (purpose === null) return null;
  const { name, key } = purpose;
  if (!isName(name)) say(`it has a wrong name; ${nameRule}`);
  if (key !== 'firm' && key !== 'platform') say('it names no key; write firm or platform');
  const versions = listOf(purpose.versions, 255, 'versions', say).map((version, index) =>
    versionFrom(version, `version ${String(index + 1)}`, say),
  );
  if (versions.length > 0 && versions.every(({ live }) => !live)) {
    say('it has no live version; add a version that is live');
  }
  // A value has to be found under every live version, so each must take the same values.
  const live = versions.filter((version) => version.live).map(namesIn);
  if (new Set(live.filter((names) => names !== null)).size > 1) {
    say('its live versions have different fields; give each the same names in the same order');
  }
  return Object.freeze({ name, key, versions: Object.freeze(versions) }) as Purpose;
}

/** The names of the fields of a version, in order; null when one of them is wrong. */
const namesIn = ({ fields }: PurposeVersion): string | null =>
  fields.length > 0 && fields.every(({ name }) => isName(name))
    ? fields.map(({ name }) => name).join()
    : null;

/**
 * Checks every purpose and gives the list, or every problem and no list. It takes any
 * value, because a purpose can be made past the types, and throws for none.
 */
export function definePurposes(list: readonly Purpose[]): PurposeList | Refusal {
  const given = itemsOf(list);
  if (given === null) {
    return { ok: false, problems: ['purposes: this is no list; give a list of purposes'] };
  }
  const problems: string[] = [];
  const found = new Map<string, Purpose>();
  given.forEach((value, index) => {
    const own: string[] = [];
    const purpose = purposeFrom(value, (problem) => own.push(problem));
    const name = isName(purpose?.name) ? purpose.name : `purpose ${String(index + 1)}`;
    if (found.has(name)) {
      own.push('it is declared more than once; give each purpose a name of its own');
    }
    if (purpose !== null) found.set(name, purpose);
    problems.push(...own.map((problem) => `${name}: ${problem}`));
  });
  if (problems.length > 0) return { ok: false, problems: problems.sort() };
  const held = new Set(found.values());
  return Object.freeze({
    ok: true,
    find: (name: string) => found.get(name),
    holds: (purpose: Purpose) => held.has(purpose),
  });
}

/** The list of these purposes, for a program that cannot start with a wrong one. */
export function checkedPurposes(list: readonly Purpose[]): PurposeList {
  const result = definePurposes(list);
  if (!result.ok) throw new Error(result.problems.join('\n'));
  return result;
}
