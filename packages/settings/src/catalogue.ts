import { checkEntry } from './checks.ts';
import { itemsOf } from './plain.ts';
import type { Problem } from './problems.ts';
import type { Setting, SettingEntry } from './setting.ts';

/** The settings of the product. There is one only when every entry is right. */
export interface SettingsCatalogue {
  readonly ok: true;
  /** Each setting under its key. */
  readonly settings: Readonly<Record<string, Setting>>;
  readonly find: (key: string) => Setting | undefined;
}

export interface Refusal {
  readonly ok: false;
  /** Every problem of every entry, in the order of the list. */
  readonly problems: readonly Problem[];
}

const mostEntries = 500;

/** The parts inside an entry. A computed one is not asked for: the list refuses it. */
function freeze(value: unknown): void {
  if (typeof value !== 'object' || value === null) return;
  for (const field of Object.values(Object.getOwnPropertyDescriptors(value))) freeze(field.value);
  Object.freeze(value);
}

/** Declares one setting. A direction that is left out does not compile. */
export function defineSetting(entry: SettingEntry): SettingEntry {
  freeze(entry);
  return entry;
}

const refusal = (problems: Problem[]): Refusal =>
  Object.freeze({
    ok: false,
    problems: Object.freeze(problems.map((problem) => Object.freeze(problem))),
  });

/**
 * Checks every entry and gives the settings, or every problem and no setting. It takes any
 * value, because an entry can be made past the types, and throws for none.
 */
export function settingsCatalogue(entries: readonly unknown[]): SettingsCatalogue | Refusal {
  const list = itemsOf(entries);
  if (list === null) return refusal([{ code: 'not_a_list', key: 'list' }]);
  if (list.length > mostEntries) return refusal([{ code: 'too_many', key: 'list' }]);

  const settings = Object.create(null) as Record<string, Setting>;
  const problems: Problem[] = [];
  const seen = new Set<string>();
  for (const [index, value] of list.entries()) {
    const checked = checkEntry(value);
    const isRight = 'setting' in checked;
    const key = isRight ? checked.setting.key : checked.key;
    const label = key ?? `entry ${String(index + 1)}`;
    if (isRight) settings[checked.setting.key] = checked.setting;
    else problems.push(...checked.codes.map((code) => ({ code, key: label })));
    if (seen.has(label)) problems.push({ code: 'key_twice', key: label });
    seen.add(label);
  }
  if (problems.length > 0) return refusal(problems);

  Object.freeze(settings);
  return Object.freeze({ ok: true, settings, find: (key: string) => settings[key] });
}
