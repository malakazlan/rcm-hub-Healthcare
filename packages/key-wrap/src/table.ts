/** The kinds of key, in the order of their numbers from 1. A new one is added at the end. */
export const kinds = [
  'platform',
  'firm',
  'practice',
  'data',
  'hash',
  'platform_hash',
  'object',
  'secret',
  'audit_master',
] as const;

/** The levels of a key that wraps others, in the order of their numbers from 1. */
export const levels = ['root', 'platform', 'firm', 'practice'] as const;

export type Kind = (typeof kinds)[number];
export type Level = (typeof levels)[number];

export interface Row {
  kind: Kind;
  /** The level of the key that wraps it. */
  level: Level;
  /** Whether it is the key of a firm, and of a practice. */
  firm: boolean;
  practice: boolean;
}

/** Which key is wrapped by which. What has no row here is not wrapped and not opened. */
export const rows: readonly Row[] = [
  { kind: 'platform', level: 'root', firm: false, practice: false },
  { kind: 'firm', level: 'root', firm: true, practice: false },
  { kind: 'practice', level: 'firm', firm: true, practice: true },
  { kind: 'data', level: 'firm', firm: true, practice: false },
  { kind: 'hash', level: 'firm', firm: true, practice: false },
  { kind: 'platform_hash', level: 'platform', firm: false, practice: false },
  { kind: 'object', level: 'practice', firm: true, practice: true },
  { kind: 'object', level: 'firm', firm: true, practice: false },
  { kind: 'object', level: 'platform', firm: false, practice: false },
  { kind: 'secret', level: 'firm', firm: true, practice: false },
  { kind: 'secret', level: 'platform', firm: false, practice: false },
  { kind: 'audit_master', level: 'platform', firm: false, practice: false },
];
