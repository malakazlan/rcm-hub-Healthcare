/** The modules that own settings. */
export const modules = Object.freeze([
  ...(['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8', 'P9'] as const),
  ...(['B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7', 'B8', 'B9', 'B10', 'B11'] as const),
] as const);
export type Module = (typeof modules)[number];

/** Where a setting is set. */
export const levels = Object.freeze(['platform', 'firm', 'practice', 'insurer'] as const);
export type Level = (typeof levels)[number];

/** What a whole number counts. */
export const units = Object.freeze(['days', 'hours', 'minutes', 'count'] as const);
export type Unit = (typeof units)[number];

/** When a change needs a second person. */
export const secondPersons = Object.freeze(['never', 'to_weaken', 'always'] as const);
export type SecondPerson = (typeof secondPersons)[number];

/** Which direction weakens a protection. `none`: the setting protects nothing. */
export const weakerDirections = Object.freeze(['lower', 'higher', 'ordered', 'none'] as const);
export type Weaker = (typeof weakerDirections)[number];

export type ValueType =
  /** A whole number, both ends in. */
  | { readonly kind: 'whole'; readonly min: number; readonly max: number }
  /** One of these codes. For the direction `ordered`, from the weakest to the strongest. */
  | { readonly kind: 'choice'; readonly values: readonly string[] }
  /** A telephone number: `+` and 8 to 15 digits. */
  | { readonly kind: 'phone' };

/** How a setting changes: by a release alone, or by a person who holds the permission. */
export type Change =
  | { readonly by: 'release' }
  | {
      readonly by: 'permission';
      readonly permission: string;
      readonly reauthentication: boolean;
    };

/** One setting as it is declared. */
export interface SettingEntry {
  readonly key: string;
  readonly module: Module;
  readonly type: ValueType;
  /** Only with a whole number. */
  readonly unit?: Unit;
  readonly level: Level;
  /**
   * A practice may have its own value, and a practice without one takes the firm's.
   * Left out, a practice never takes the firm's value.
   */
  readonly practiceMayOverride?: boolean;
  /** A value of the type, or `none`. Its stored text is `String(default)`. */
  readonly default: number | string;
  readonly change: Change;
  readonly secondPerson: SecondPerson;
  /** Always written: a direction that was left out cannot be told from one forgotten. */
  readonly weaker: Weaker;
}

/** One setting of a checked list. */
export interface Setting extends SettingEntry {
  readonly practiceMayOverride: boolean;
}
