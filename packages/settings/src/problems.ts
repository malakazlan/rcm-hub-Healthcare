import type { SettingEntry } from './setting.ts';

/** A rule between two parts of an entry that it breaks. */
export type Contradiction =
  | 'always_without_direction'
  | 'to_weaken_without_direction'
  | 'direction_without_second_person'
  | 'direction_without_default'
  | 'direction_with_override'
  | 'ordered_without_choice'
  | 'direction_without_whole'
  | 'phone_with_direction'
  | 'default_outside_type'
  | 'fixed_with_second_person'
  | 'fixed_with_direction'
  | 'fixed_without_default'
  | 'second_person_without_reauthentication'
  | 'direction_without_reauthentication'
  | 'override_outside_firm'
  | 'unit_without_whole';

export type ProblemCode =
  /** A field that is left out, or that is not of its form: computed and hidden ones too. */
  | `${keyof SettingEntry}_${'missing' | 'form'}`
  | Contradiction
  /** A range whose lowest value is above its highest. */
  | 'range_reversed'
  /** `none` is how "no value" is written, so it cannot be a code of a choice too. */
  | 'choice_named_none'
  | 'unknown_field'
  | 'not_plain'
  | 'not_an_entry'
  | 'key_twice'
  | 'not_a_list'
  | 'too_many';

/** What is wrong, and where. It never holds a value, a default or a key of a wrong form. */
export interface Problem {
  readonly code: ProblemCode;
  /** The key of the entry; `entry 3` when it has no right one; `list` for the whole list. */
  readonly key: string;
}
