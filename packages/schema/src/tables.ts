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
  /** The firm itself: its `id` is the firm of the scope. */
  | { by: 'tenant' }
  /**
   * The firm of the scope, and a practice the scope holds. The column that holds the
   * practice is `practice_id`, or the one named.
   */
  | { by: 'practice'; column?: string }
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
  /**
   * The owners whose functions read the table, each with its columns or 'all'. On a table
   * with row security the owner gets a policy that shows every row: the condition of the
   * function is then the wall, so each entry is one line of record 002 point 9.
   */
  ownerReads?: { owner: string; columns: string[] | 'all' }[];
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

/** The owner of the scope functions: its opener reads who a session is (record 002 point 9). */
const scopeOwner = 'rcm_owner_scope';

/** A table of a firm's rows. */
const ofAFirm = { dataClass: 'C3', erase: { with: 'firm' }, export: true } as const;

/** A list that ships with a release: every firm reads the same rows, and none owns one. */
const shipped = {
  shape: { by: 'platform', reason: 'a list shipped with a release; no firm has a row in it' },
  rights: { rcm_application: ['SELECT'] },
  ownerReads: [{ owner: scopeOwner, columns: 'all' }],
  dataClass: 'C2',
  erase: { kept: 'it is shipped with the release and holds nothing of a customer' },
  export: { not: 'nothing of a firm is in it' },
} satisfies Partial<Table>;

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
  // Data file 01. Nothing writes these yet but a migration and a fixture: the writers come
  // with sign-in and with the access functions, and bring their columns.
  {
    ...ofAFirm,
    name: 'identity.firm',
    kind: 'editable',
    shape: { by: 'tenant' },
    rights: { rcm_application: ['SELECT'] },
    ownerReads: [{ owner: scopeOwner, columns: ['id', 'state', 'restricted_administration'] }],
    erase: { kept: 'the row stays when the firm is deleted, with its state alone (LD 13/3)' },
    text: { state: 'code' },
    lockPlace: { place: 0, within: 0 },
  },
  {
    ...ofAFirm,
    name: 'identity.practice',
    kind: 'editable',
    shape: { by: 'practice', column: 'id' },
    rights: { rcm_application: ['SELECT'] },
    text: { state: 'code' },
    // 0/1 is the place of the firm's own roles.
    lockPlace: { place: 0, within: 2 },
  },
  {
    ...ofAFirm,
    name: 'identity.account',
    kind: 'editable',
    shape: { by: 'account', column: 'id' },
    rights: { rcm_application: ['SELECT'] },
    ownerReads: [{ owner: scopeOwner, columns: ['id', 'firm_id', 'kind', 'state'] }],
    text: { kind: 'code', state: 'code' },
    lockPlace: { place: 0, within: 3 },
  },
  {
    ...ofAFirm,
    name: 'identity.session',
    kind: 'editable',
    // No role that logs in: sessions are read and written through functions (record 004).
    shape: { by: 'none' },
    rights: {},
    ownerReads: [
      {
        owner: scopeOwner,
        columns: [
          'id',
          'firm_id',
          'account_id',
          'identifier_hash',
          'started_at',
          'last_activity_at',
          'last_authenticated_at',
          'state',
        ],
      },
    ],
    export: { not: 'it is of the working of the server, and its hash is a secret' },
    text: { identifier_hash: 'secret', state: 'code' },
  },
  {
    ...shipped,
    name: 'identity.permission_key',
    kind: 'fact',
    text: { name: 'code', permission_group: 'code' },
  },
  {
    ...shipped,
    name: 'identity.permission',
    kind: 'versioned',
    text: {
      name: 'code',
      allows: 'code',
      permission_group: 'code',
      data_class: 'code',
      grantable: 'code',
      widest_scope: 'code',
      release: 'code',
      state: 'code',
    },
  },
  {
    ...shipped,
    name: 'identity.role_key',
    kind: 'fact',
    text: { code: 'code', side: 'code' },
  },
  {
    ...shipped,
    name: 'identity.role',
    kind: 'versioned',
    text: { code: 'code', name: 'code', release: 'code', state: 'code' },
  },
  {
    ...shipped,
    name: 'identity.role_permission',
    kind: 'fact',
    text: { scope_mark: 'code' },
  },
  {
    ...ofAFirm,
    name: 'identity.role_grant',
    kind: 'editable',
    shape: { by: 'firm', permission: 'user.role.assign' },
    rights: { rcm_application: ['SELECT'] },
    ownerReads: [
      {
        owner: scopeOwner,
        columns: ['firm_id', 'account_id', 'account_kind', 'role_code', 'role_side', 'state'],
      },
    ],
    text: { account_kind: 'code', role_code: 'code', role_side: 'code', state: 'code' },
  },
  {
    ...ofAFirm,
    name: 'identity.practice_assignment',
    kind: 'editable',
    shape: { by: 'firm', permission: 'practice.assign' },
    rights: { rcm_application: ['SELECT'] },
    ownerReads: [
      {
        owner: scopeOwner,
        columns: ['firm_id', 'account_id', 'all_practices', 'practice_id', 'state'],
      },
    ],
    text: { account_kind: 'code', state: 'code' },
  },
  {
    ...ofAFirm,
    name: 'identity.location_setting',
    kind: 'versioned',
    shape: { by: 'firm', permission: 'firm.location.manage' },
    rights: { rcm_application: ['SELECT'] },
    ownerReads: [
      {
        owner: scopeOwner,
        columns: ['firm_id', 'level', 'practice_id', 'matter', 'allowed', 'state'],
      },
    ],
    text: { level: 'code', matter: 'code', state: 'code' },
  },
];
