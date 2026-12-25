/**
 * Every table of the product, declared once. Its rights and row policies are generated
 * from this file and the live database is compared with it, so nobody writes a grant or a
 * policy by hand. A table is added here by the change that creates it.
 */

/** What a table is, which bounds what any role may do with its rows. */
export type Kind =
  'fact' | 'derived' | 'operated' | 'key' | 'editable' | 'versioned' | 'cache' | 'technical';

export type Right = 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE';

/** Who sees a row. */
export type Shape =
  /** The firm of the scope, and a practice the scope holds. */
  | { by: 'practice' }
  /** The firm of the scope, for a user who holds the named permission. */
  | { by: 'firm'; permission: string }
  /** The user's own row: the named column holds the account. */
  | { by: 'account'; column: string }
  /** No login role: only functions of an owner read or write it. */
  | { by: 'none' }
  /** Not a customer table, so it has no row security. The reason says why. */
  | { by: 'platform'; reason: string };

/** What a column of text, JSON or bytes may hold. */
export type TextKind =
  /** From a closed list, or made by us: never typed by a person. */
  | 'code'
  /** About a patient. `patient-maskable` can also be blanked on one page (record 054). */
  | 'patient'
  | 'patient-maskable'
  /** About a user or another person who is not a patient. */
  | 'person'
  /** The firm's own words, with no person in them. */
  | 'firm'
  | 'secret';

export interface Table {
  /** With its schema, as `billing.claim`. */
  name: string;
  /** The owner role it belongs to, when that is not the owner of tables. */
  owner?: string;
  kind: Kind;
  shape: Shape;
  /** The login roles and what each may do. A right outside the kind is refused. */
  rights: Record<string, Right[]>;
  /**
   * The columns a role may state on insert or update; the others are written by the
   * database. Stated by every table that gives a write right: a list, or 'all'.
   */
  writableColumns?: string[] | 'all';
  /** The data class of `04`: C4 is health data. */
  dataClass: 'C1' | 'C2' | 'C3' | 'C4';
  /** With what its rows are erased, or why they are kept. */
  erase: { with: 'patient' | 'practice' | 'firm' } | { kept: string };
  /** Whether the firm's export holds the table, or why not. */
  export: true | { not: string };
  /** Every column of text, JSON or bytes, by what it may hold. */
  text: Record<string, TextKind>;
  /**
   * For a table that grows by month: the column whose ranges divide it, one table a UTC
   * month. The migration run makes the months ahead; only the database writes the column.
   */
  monthly?: { key: string };
  /**
   * For a table whose rows are locked: where it stands in the one lock order (record 055),
   * a place from 0 to 8 and its position inside the place. No two tables share one.
   */
  lockPlace?: { place: number; within: number };
}

/** The rights a kind allows at most (records 046 and 003). */
export const rightsOfKind: Record<Kind, Right[]> = {
  fact: ['SELECT', 'INSERT'],
  derived: ['SELECT'],
  operated: ['SELECT'],
  key: ['SELECT'],
  editable: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
  versioned: ['SELECT', 'INSERT', 'UPDATE'],
  cache: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
  technical: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
};

export const tables: Table[] = [
  {
    name: 'platform.schema_migration',
    kind: 'technical',
    shape: { by: 'platform', reason: 'the record of applied migrations; no firm has a row in it' },
    rights: { rcm_migration: ['SELECT', 'INSERT'] },
    writableColumns: 'all',
    dataClass: 'C1',
    erase: { kept: 'it holds file names and hashes, nothing of a customer' },
    export: { not: 'nothing of a firm is in it' },
    text: { name: 'code', sha256: 'code' },
  },
  {
    name: 'platform.scope_key',
    owner: 'rcm_owner_scope',
    kind: 'key',
    shape: {
      by: 'platform',
      reason: 'the key that signs a scope; it is of the server, and no firm has a row in it',
    },
    // No role that logs in: the functions of its owner read it (record 002).
    rights: {},
    // Nothing of a customer: what protects it is that its columns are secrets.
    dataClass: 'C2',
    erase: { kept: 'it is the key of the server, replaced at every release' },
    export: { not: 'a secret of the server' },
    text: { inner_pad: 'secret', outer_pad: 'secret' },
  },
];
