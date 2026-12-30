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
   * practice is `practice_id`, or the one named. With `firmRows` a row whose practice is
   * empty is of the firm, and everybody in it may see and write it as far as the table's
   * rights go.
   */
  | { by: 'practice'; column?: string; firmRows?: true }
  /**
   * The firm of the scope, for a user whose permission reaches the row: its practice, where
   * `practice` names the column that holds one, or else the firm as a whole. A row whose
   * practice is empty is of the firm too.
   */
  | { by: 'firm'; permission: string; practice?: string }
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
   * The columns a role may read, where the table holds one that no role may: `SELECT` is then of
   * these alone. Left out, whoever holds the right reads the whole table.
   */
  readableColumns?: string[];
  /**
   * The columns a role may change of a row that is there, where they are not those it may
   * state in a new one: `UPDATE` is then of these alone, and `writableColumns` of `INSERT`.
   */
  updatableColumns?: string[];
  /**
   * The owners whose functions read the table, each with its columns or 'all'. On a table
   * with row security the owner gets a policy that shows every row: the condition of the
   * function is then the wall, so each entry is one line of record 002 point 9. With `within`
   * the policy shows the rows of the firm of the scope alone.
   */
  ownerReads?: { owner: string; columns: string[] | 'all'; within?: 'firm' }[];
  /**
   * The owners whose functions add rows to the table. Each gets the right to insert and a
   * policy that holds the new row to the firm of the scope: whatever the function's body
   * says, it writes for no other firm. Only for a table that holds `firm_id`.
   */
  ownerWrites?: string[];
  /**
   * The owners whose functions add, change and remove rows of the table, of every firm: the
   * conditions of those functions are the wall, as for a reader. Such an owner reads the
   * whole table, no role that logs in holds a right on it, and its kind allows all three.
   */
  ownerChanges?: string[];
  /**
   * The owners whose functions update rows of the table and add and remove none, each with the
   * columns it may write. Such an owner gets a policy that holds the row, before and after, to
   * the firm of the scope: whatever the function's body says, it changes a row of no other
   * firm. Only for a table that holds `firm_id`, of which the owner reads a column.
   */
  ownerUpdates?: { owner: string; columns: string[] }[];
  /** The data class of `04`: C4 is health data. */
  dataClass: 'C1' | 'C2' | 'C3' | 'C4';
  /** With what its rows are erased, or why they are kept. */
  erase: { with: 'patient' | 'practice' | 'firm' } | { kept: string };
  /** Whether the firm's export holds the table, or why not. */
  export: true | { not: string };
  /** Every column of text, JSON or bytes, by what it may hold. */
  text: Record<string, TextKind>;
  /**
   * The triggers of the table, each by its name with its definition as PostgreSQL prints it.
   * The live ones are compared with these, so that none is there, gone or changed unseen.
   */
  triggers?: Record<string, string>;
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

/** The owner of the function that writes audit events (record 005). */
const auditOwner = 'rcm_owner_audit';

/** A list of what an audit event may say, shipped with a release. */
const auditList = {
  ...shipped,
  ownerReads: [{ owner: auditOwner, columns: 'all' }],
  text: { code: 'code' },
} satisfies Partial<Table>;

/**
 * A table of the audit trail. No role that logs in holds a right on it: one function
 * writes it, and its readers come with the viewer and the sealer. Its identifiers can
 * point to a patient, so it is of the class of what they name.
 */
const ofTheTrail = {
  shape: { by: 'none' },
  rights: {},
  ownerWrites: [auditOwner],
  dataClass: 'C4',
  erase: { kept: 'the trail outlives what it names and goes with its retention (FR-P3-052)' },
  export: { not: 'the trail leaves through the audit export, not with the data of the firm' },
} satisfies Partial<Table>;

/**
 * A table that the operator ships by version (record 049). A release step writes it as its
 * owner, and no role that logs in holds a right on it: firms ask the functions that read it.
 */
const ofTheOperator = {
  shape: { by: 'platform', reason: 'content of the operator, the same for every firm' },
  rights: {},
  ownerReads: [{ owner: scopeOwner, columns: 'all' }],
  erase: { kept: 'facts name the version they rest on, and nothing of a customer is in it' },
  export: { not: 'nothing of a firm is in it' },
} satisfies Partial<Table>;

/** The owner of the functions of the queue (record 014). */
const queueOwner = 'rcm_owner_queue';

/**
 * A table of the background work. A step opens a scope without a person, so no role that
 * logs in holds a right here: the functions of one owner are the only door.
 */
const ofTheQueue = {
  shape: { by: 'none' },
  rights: {},
  ownerReads: [{ owner: queueOwner, columns: 'all' }],
  ownerChanges: [queueOwner],
  dataClass: 'C3',
  erase: { with: 'firm' },
  export: { not: 'it is of the working of the server: the work itself is in the tables it wrote' },
} satisfies Partial<Table>;

/** A job: the scope function reads whose it is, for what and for which practices. */
const ofAJob = {
  ...ofTheQueue,
  kind: 'editable',
  ownerReads: [
    { owner: queueOwner, columns: 'all' },
    { owner: scopeOwner, columns: 'all' },
  ],
} satisfies Partial<Table>;

/** A step that waits or has failed. Its subject can be of a patient. */
const envelope = {
  ...ofTheQueue,
  kind: 'technical',
  dataClass: 'C4',
} satisfies Partial<Table>;
const textOfAnEnvelope = {
  class: 'code',
  runtime: 'code',
  step_kind: 'code',
  subject_kind: 'code',
  step_key: 'code',
  lease_hash: 'secret',
  state: 'code',
  failed_code: 'code',
  waits_kind: 'code',
  waits_of: 'code',
  waits_from: 'code',
} as const;

/** The trigger that keeps what never changes of a row, and lets the row be removed. */
const unchangedBy = (table: string, name: string, kept = name): Record<string, string> => ({
  [name]: `CREATE TRIGGER ${name} BEFORE UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION platform.${kept}()`,
});

/** The two triggers of a shipped table: one for its rows, one for the table as a whole. */
const keptBy = (
  table: string,
  kept: string,
  row: string,
  whole: string,
): Record<string, string> => ({
  [row]: `CREATE TRIGGER ${row} BEFORE INSERT OR DELETE OR UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION platform.${kept}()`,
  [whole]: `CREATE TRIGGER ${whole} BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION platform.${kept}()`,
});

/** The owner of the functions of received files (SR-P4-029). */
const filesOwner = 'rcm_owner_files';

/** The owner of the functions that list and end sessions (record 004). */
const sessionOwner = 'rcm_owner_session';

/**
 * The owner of the functions that write who is invited, who holds which role and who may see which
 * practice (record 003).
 */
const accessOwner = 'rcm_owner_access';

/** The owner of the functions that keep a notice for its readers and show it to them (record 014, P5). */
const noticeOwner = 'rcm_owner_notice';

/** The owner of the functions of the short-lived store (record 056). */
const shortOwner = 'rcm_owner_short';

/**
 * A table of notices. No role that logs in holds a right on it: one function adds its rows, of
 * the firm of the scope, and says itself who is told.
 */
const ofNotices = {
  kind: 'editable',
  shape: { by: 'none' },
  rights: {},
  ownerReads: [{ owner: noticeOwner, columns: 'all', within: 'firm' }],
  ownerWrites: [noticeOwner],
  // No ready kind is about a patient. The first whose subject is one's changes this: the notice
  // then goes with the patient (data file 02, 5.2). Their 24 months are kept by a job that does
  // not exist yet.
  erase: { with: 'firm' },
  export: { not: 'what it tells of leaves with the record that it names' },
} satisfies Partial<Table>;

/** A table of files: the functions of one owner are the only door. */
const ofReceivedFiles = {
  kind: 'editable',
  shape: { by: 'none' },
  rights: {},
  ownerReads: [{ owner: filesOwner, columns: 'all' }],
  ownerChanges: [filesOwner],
  dataClass: 'C4',
  erase: { with: 'firm' },
} satisfies Partial<Table>;

/**
 * A table of pages: the same door. The policies of its owner hold every row, read or
 * written, to the firm of the scope, and nothing removes one yet.
 */
const ofPages = {
  shape: { by: 'none' },
  rights: {},
  ownerReads: [{ owner: filesOwner, columns: 'all', within: 'firm' }],
  ownerWrites: [filesOwner],
  erase: { with: 'firm' },
  export: true,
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
  // The three lists that a release makes equal to the catalogue are this one,
  // `audit.action` and `queue.step_kind`: `release-rows.ts` writes them, acting as their
  // owner.
  {
    name: 'platform.operation',
    kind: 'key',
    shape: {
      by: 'platform',
      reason: 'the operations of the product, shipped with a release; no firm has a row in it',
    },
    rights: { rcm_application: ['SELECT'], rcm_emergency: ['SELECT'] },
    // The function that opens a job asks what its purpose needs.
    ownerReads: [{ owner: queueOwner, columns: ['name', 'permissions', 'proof', 'second_person'] }],
    dataClass: 'C2',
    erase: { kept: 'it is shipped with the release and holds nothing of a customer' },
    export: { not: 'nothing of a firm is in it' },
    text: {
      name: 'code',
      permissions: 'code',
      agent_tool_kind: 'code',
      release: 'code',
      proof: 'code',
      second_person: 'code',
    },
  },
  // Data file 04, 2.37 and 2.38.
  {
    ...ofTheOperator,
    name: 'platform.operator_table',
    kind: 'key',
    dataClass: 'C2',
    text: { code: 'code', source: 'code', used_by: 'code' },
  },
  {
    ...ofTheOperator,
    name: 'platform.operator_table_version',
    kind: 'versioned',
    dataClass: 'C2',
    text: { operator_table: 'code', source: 'code', state: 'code' },
    triggers: keptBy(
      'platform.operator_table_version',
      'operator_table_version_kept',
      'version_only_released',
      'version_never_emptied',
    ),
  },
  {
    ...ofTheOperator,
    name: 'platform.holiday_list',
    kind: 'versioned',
    dataClass: 'C1',
    text: { item_key: 'code' },
    triggers: keptBy(
      'platform.holiday_list',
      'holiday_row_kept',
      'list_kept',
      'list_never_emptied',
    ),
  },
  {
    ...ofTheOperator,
    name: 'platform.holiday_list_day',
    kind: 'versioned',
    dataClass: 'C1',
    text: {},
    triggers: keptBy(
      'platform.holiday_list_day',
      'holiday_row_kept',
      'day_kept',
      'day_never_emptied',
    ),
  },
  // The changes that were sent with a key: a change that is sent twice has one effect. Its
  // row and that of its outcome are added once, and nothing the application sends changes
  // or removes either.
  {
    ...ofAFirm,
    name: 'platform.request_key',
    kind: 'fact',
    shape: { by: 'account', column: 'account_id' },
    rights: { rcm_application: ['SELECT', 'INSERT'] },
    writableColumns: ['firm_id', 'account_id', 'key_hash', 'operation', 'input_hash'],
    export: { not: "nothing of the firm's work is in it" },
    text: { key_hash: 'secret', operation: 'code', input_hash: 'secret' },
  },
  {
    ...ofAFirm,
    name: 'platform.request_key_outcome',
    kind: 'fact',
    shape: { by: 'account', column: 'account_id' },
    rights: { rcm_application: ['SELECT', 'INSERT'] },
    writableColumns: ['firm_id', 'account_id', 'key_hash', 'outcome', 'made'],
    export: { not: "nothing of the firm's work is in it" },
    text: { key_hash: 'secret', outcome: 'code', made: 'code' },
  },
  // Data file 01. Nothing writes these yet but a migration and a fixture: the writers come
  // with sign-in and with the access functions, and bring their columns.
  {
    ...ofAFirm,
    name: 'identity.firm',
    kind: 'editable',
    shape: { by: 'tenant' },
    rights: { rcm_application: ['SELECT'] },
    ownerReads: [
      {
        owner: scopeOwner,
        columns: ['id', 'state', 'restricted_administration', 'time_zone', 'idle_limit_minutes'],
      },
      // How long a session of the firm may be idle.
      { owner: sessionOwner, columns: ['id', 'idle_limit_minutes'], within: 'firm' },
      // Whether the firm is still being set up.
      { owner: accessOwner, columns: ['id', 'state'], within: 'firm' },
    ],
    // For the lock of the row alone, as that of an account.
    ownerUpdates: [{ owner: accessOwner, columns: ['version'] }],
    erase: { kept: 'the row stays when the firm is deleted, with its state alone (LD 13/3)' },
    text: { state: 'code', time_zone: 'code' },
    lockPlace: { place: 1, within: 0 },
  },
  {
    ...ofAFirm,
    name: 'identity.practice',
    kind: 'editable',
    shape: { by: 'practice', column: 'id' },
    rights: { rcm_application: ['SELECT'] },
    // The function of audit events and the one that opens a job ask whether a practice is of
    // the scope's firm; the one that opens a step's scope whether it is still worked in.
    ownerReads: [
      { owner: scopeOwner, columns: ['id', 'firm_id', 'state'] },
      { owner: auditOwner, columns: ['id', 'firm_id'] },
      { owner: queueOwner, columns: ['id', 'firm_id'] },
      // Whether a practice that a user is assigned to is of the firm.
      { owner: accessOwner, columns: ['id', 'firm_id'], within: 'firm' },
    ],
    text: { state: 'code' },
    // 1/1 is the place of the firm's own roles.
    lockPlace: { place: 1, within: 2 },
  },
  {
    ...ofAFirm,
    name: 'identity.account',
    kind: 'editable',
    shape: { by: 'account', column: 'id' },
    rights: { rcm_application: ['SELECT'] },
    ownerReads: [
      { owner: scopeOwner, columns: ['id', 'firm_id', 'kind', 'state'] },
      // Whether an account is a user of the firm.
      { owner: sessionOwner, columns: ['id', 'firm_id'], within: 'firm' },
      { owner: accessOwner, columns: ['id', 'firm_id', 'kind', 'state'], within: 'firm' },
      // Whether whoever is told of something is still there.
      { owner: noticeOwner, columns: ['id', 'firm_id', 'kind', 'state'], within: 'firm' },
    ],
    // PostgreSQL asks a right to update for a lock of the row. No function of the owner uses it
    // for anything else: an account is changed by none of them.
    ownerUpdates: [{ owner: accessOwner, columns: ['version'] }],
    text: { kind: 'code', state: 'code' },
    lockPlace: { place: 1, within: 3 },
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
      {
        // Not the hash of the token, nor that of the device.
        owner: sessionOwner,
        columns: [
          'id',
          'firm_id',
          'account_id',
          'started_at',
          'last_activity_at',
          'last_authenticated_at',
          'state',
          'sign_in_method',
          'device_type',
          'approximate_location',
        ],
      },
    ],
    // A session is opened by the owner's one function that adds one.
    ownerWrites: [sessionOwner],
    ownerUpdates: [
      // The time of the last input, by the one function that finds a session by its token.
      { owner: scopeOwner, columns: ['last_activity_at'] },
      { owner: sessionOwner, columns: ['state', 'ended_at', 'end_cause'] },
    ],
    export: { not: 'it is of the working of the server, and its hash is a secret' },
    text: {
      identifier_hash: 'secret',
      state: 'code',
      sign_in_method: 'code',
      source_address: 'person',
      device_type: 'code',
      device_hash: 'secret',
      approximate_location: 'person',
      end_cause: 'code',
    },
    lockPlace: { place: 7, within: 5 },
  },
  {
    ...ofAFirm,
    name: 'identity.passkey',
    kind: 'editable',
    // No role that logs in: whoever signs in proves a passkey to the sign-in program, which
    // reads one through a function (record 004).
    shape: { by: 'none' },
    rights: {},
    ownerReads: [
      // Of every firm: a passkey is found before its firm is known.
      { owner: scopeOwner, columns: ['id', 'firm_id', 'account_id', 'credential_identifier'] },
      {
        owner: sessionOwner,
        columns: [
          ...['id', 'firm_id', 'account_id', 'public_key', 'signature_count', 'backup_eligible'],
          'version',
        ],
        within: 'firm',
      },
    ],
    ownerUpdates: [
      {
        owner: sessionOwner,
        columns: ['signature_count', 'backup_state', 'last_used_at', 'version'],
      },
    ],
    export: { not: 'it is of the working of the server, and proves a person to it alone' },
    text: {
      credential_identifier: 'code',
      public_key: 'code',
      authenticator_model: 'code',
      transports: 'code',
      device_name: 'person',
    },
    // Before the sessions: a sign-in holds the passkey, and then ends a session.
    lockPlace: { place: 7, within: 4 },
  },
  // The short-lived store (record 056). A challenge is there before anybody knows whose it is.
  {
    name: 'short.challenge',
    kind: 'technical',
    shape: { by: 'none' },
    rights: {},
    ownerReads: [{ owner: shortOwner, columns: 'all' }],
    ownerChanges: [shortOwner],
    dataClass: 'C2',
    erase: { kept: 'it names nobody, and is good for 5 minutes' },
    export: { not: 'nothing of a firm is in it' },
    text: { kind: 'code', value_hash: 'secret', pre_session_hash: 'secret' },
  },
  {
    ...shipped,
    name: 'identity.permission_key',
    // Its group is that of the version in force: the release step follows it.
    kind: 'key',
    text: { name: 'code', permission_group: 'code' },
  },
  {
    ...shipped,
    name: 'identity.permission',
    kind: 'versioned',
    // Whether a role that holds it is given by two people alone.
    ownerReads: [
      ...shipped.ownerReads,
      { owner: accessOwner, columns: ['id', 'state', 'second_person'] },
    ],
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
    ownerReads: [...shipped.ownerReads, { owner: accessOwner, columns: ['code', 'side'] }],
    text: { code: 'code', side: 'code' },
  },
  {
    ...shipped,
    name: 'identity.role',
    kind: 'versioned',
    ownerReads: [
      ...shipped.ownerReads,
      { owner: accessOwner, columns: ['id', 'code', 'release', 'state'] },
    ],
    text: { code: 'code', name: 'code', release: 'code', state: 'code' },
  },
  {
    ...shipped,
    name: 'identity.role_permission',
    kind: 'fact',
    // Whether a permission of the role asks for a second person, in its cell.
    ownerReads: [
      ...shipped.ownerReads,
      { owner: accessOwner, columns: ['role_id', 'permission_id', 'second_person'] },
    ],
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
      // For the roles of who acted, in an event.
      {
        owner: auditOwner,
        columns: ['firm_id', 'account_id', 'role_code', 'state'],
        within: 'firm',
      },
      {
        owner: accessOwner,
        columns: ['id', 'firm_id', 'account_id', 'role_code', 'state', 'version'],
        within: 'firm',
      },
      // For who is told of something by their role.
      {
        owner: noticeOwner,
        columns: ['firm_id', 'account_id', 'role_code', 'state'],
        within: 'firm',
      },
    ],
    ownerWrites: [accessOwner],
    ownerUpdates: [{ owner: accessOwner, columns: ['state', 'ended_at', 'version'] }],
    text: {
      account_kind: 'code',
      role_code: 'code',
      role_side: 'code',
      state: 'code',
      catalogue_release: 'code',
    },
  },
  {
    ...ofAFirm,
    name: 'identity.practice_assignment',
    kind: 'editable',
    shape: { by: 'firm', permission: 'practice.assign', practice: 'practice_id' },
    rights: { rcm_application: ['SELECT'] },
    ownerReads: [
      {
        owner: scopeOwner,
        columns: ['firm_id', 'account_id', 'all_practices', 'practice_id', 'state'],
      },
      {
        owner: accessOwner,
        columns: [
          ...['id', 'firm_id', 'account_id', 'all_practices', 'practice_id', 'state', 'version'],
        ],
        within: 'firm',
      },
    ],
    ownerWrites: [accessOwner],
    ownerUpdates: [{ owner: accessOwner, columns: ['state', 'ended_at', 'version'] }],
    text: { account_kind: 'code', state: 'code' },
  },
  // Data file 01. Whom a firm invites, by an address and with a role or none. The hashes of its
  // token and of its code are of the working of the sign-in: no role that logs in reads them.
  {
    ...ofAFirm,
    name: 'identity.invitation',
    kind: 'editable',
    shape: { by: 'firm', permission: 'user.invite' },
    rights: { rcm_application: ['SELECT'] },
    readableColumns: [
      ...['id', 'firm_id', 'email_address', 'account_kind', 'role_code', 'role_side'],
      ...['invited_by', 'invited_at', 'attempts', 'expires_at', 'state', 'account_id', 'version'],
    ],
    ownerReads: [
      {
        // Neither of the hashes.
        owner: accessOwner,
        columns: [
          ...['id', 'firm_id', 'email_address', 'state', 'expires_at', 'invited_at', 'version'],
        ],
        within: 'firm',
      },
      // Whether a token is that of an invitation of any firm.
      { owner: scopeOwner, columns: ['token_hash'] },
    ],
    ownerWrites: [accessOwner],
    ownerUpdates: [
      {
        owner: accessOwner,
        columns: ['state', 'token_hash', 'code_hash', 'attempts', 'expires_at', 'version'],
      },
    ],
    text: {
      email_address: 'person',
      account_kind: 'code',
      role_code: 'code',
      role_side: 'code',
      state: 'code',
      token_hash: 'secret',
      code_hash: 'secret',
    },
  },
  {
    ...ofAFirm,
    name: 'identity.location_setting',
    kind: 'versioned',
    shape: { by: 'firm', permission: 'firm.location.manage', practice: 'practice_id' },
    rights: { rcm_application: ['SELECT'] },
    ownerReads: [
      {
        owner: scopeOwner,
        columns: ['firm_id', 'level', 'practice_id', 'matter', 'allowed', 'state'],
      },
    ],
    text: { level: 'code', matter: 'code', state: 'code' },
  },
  // Data file 01, 2.39 and 2.40, and the queue (record 014).
  {
    ...ofAJob,
    name: 'identity.job',
    // The function of audit events asks of an event's job whose it is, and nothing more.
    ownerReads: [
      ...ofAJob.ownerReads,
      { owner: auditOwner, columns: ['id', 'firm_id', 'started_by'] },
    ],
    text: { purpose: 'code', step: 'code', progress: 'code', state: 'code', end_cause: 'code' },
    triggers: {
      ...unchangedBy('identity.job', 'job_kept'),
      job_opened:
        'CREATE TRIGGER job_opened BEFORE INSERT ON identity.job FOR EACH ROW EXECUTE FUNCTION platform.job_opened()',
    },
    // The last of a transaction.
    lockPlace: { place: 8, within: 0 },
  },
  {
    ...ofTheQueue,
    name: 'identity.job_practice',
    kind: 'editable',
    ownerReads: [
      { owner: queueOwner, columns: 'all' },
      { owner: scopeOwner, columns: ['firm_id', 'job_id', 'practice_id'] },
    ],
    text: {},
    triggers: {
      ...unchangedBy('identity.job_practice', 'job_practice_kept'),
      job_practice_added:
        'CREATE TRIGGER job_practice_added BEFORE INSERT ON identity.job_practice FOR EACH ROW EXECUTE FUNCTION platform.job_practice_added()',
    },
  },
  {
    ...ofAJob,
    name: 'identity.platform_job',
    text: { purpose: 'code', run_key: 'code', step: 'code', state: 'code' },
    triggers: unchangedBy('identity.platform_job', 'platform_job_kept'),
    lockPlace: { place: 8, within: 1 },
  },
  {
    ...envelope,
    name: 'queue.step',
    // The function that opens the scope of a step finds it here, by the hash of its token.
    ownerReads: [
      { owner: queueOwner, columns: 'all' },
      {
        owner: scopeOwner,
        columns: [
          'id',
          'firm_id',
          'job_id',
          'step_kind',
          'purpose',
          'subject_kind',
          'subject_id',
          'lease_hash',
          'state',
        ],
      },
    ],
    text: { ...textOfAnEnvelope, purpose: 'code' },
    triggers: unchangedBy('queue.step', 'step_kept'),
    // The first of a transaction: the step's own envelope.
    lockPlace: { place: 0, within: 0 },
  },
  {
    ...envelope,
    name: 'queue.platform_step',
    // As the steps of the firms: the function that opens the scope of one finds it here.
    ownerReads: [
      { owner: queueOwner, columns: 'all' },
      {
        owner: scopeOwner,
        columns: [
          'id',
          'firm_id',
          'platform_job_id',
          'step_kind',
          'subject_kind',
          'subject_id',
          'lease_hash',
          'state',
        ],
      },
    ],
    text: textOfAnEnvelope,
    triggers: unchangedBy('queue.platform_step', 'platform_step_kept', 'step_kept'),
    lockPlace: { place: 0, within: 1 },
  },
  { ...ofTheQueue, name: 'queue.turn', kind: 'technical', text: { class: 'code' } },
  // What a kind of step is. Whoever queues one does not choose it: the functions of the
  // queue read it here, and the one that opens a step's scope where its purpose is from.
  {
    name: 'queue.step_kind',
    kind: 'key',
    shape: {
      by: 'platform',
      reason: 'the kinds of step the code can run, shipped with a release; no firm has a row in it',
    },
    rights: {},
    ownerReads: [
      { owner: queueOwner, columns: 'all' },
      { owner: scopeOwner, columns: ['code', 'purpose_from', 'role'] },
    ],
    dataClass: 'C2',
    erase: { kept: 'it is shipped with the release and holds nothing of a customer' },
    export: { not: 'nothing of a firm is in it' },
    text: {
      code: 'code',
      of: 'code',
      class: 'code',
      runtime: 'code',
      role: 'code',
      purpose_from: 'code',
      owner_table: 'code',
      owner_key: 'code',
      release: 'code',
    },
  },
  // Data file 04. A firm's own values for the settings of the catalogue: one row for each
  // value that was ever set, and the newest of a key and its target is in force. A row
  // without a practice is of the firm. Some values and reasons name a person. Who set a
  // value is written by the database: the application may not state it. Erased with the
  // firm, the one answer that is right for every row: no login can remove a practice, and
  // the foreign key refuses to while a row of it is here.
  {
    ...ofAFirm,
    name: 'settings.setting',
    kind: 'fact',
    shape: { by: 'practice', firmRows: true },
    rights: { rcm_application: ['SELECT', 'INSERT'], rcm_emergency: ['SELECT'] },
    writableColumns: [
      'firm_id',
      'key',
      'practice_id',
      'value',
      'version',
      'replaced_version',
      'weakens',
      'reason',
    ],
    text: { key: 'code', value: 'person', reason: 'person', written_by: 'code' },
  },
  // Data file 03. One row for each object in the store: where it is, whose it is, what its
  // bytes were and which key opens it. A row without a practice is of the firm. The owner of
  // an object can be a patient's document. A row is of one object for good: its state and
  // the time of its last check are all that changes.
  {
    ...ofAFirm,
    name: 'files.stored_object',
    kind: 'editable',
    shape: { by: 'practice', firmRows: true },
    rights: { rcm_application: ['SELECT', 'INSERT', 'UPDATE'] },
    writableColumns: [
      'firm_id',
      'practice_id',
      'owner_type',
      'owner_id',
      'object_token',
      'size',
      'content_hash',
      'key_reference',
    ],
    updatableColumns: ['last_checked_at', 'state'],
    // Whose an object is, for the seal of a file, and what opens it for its check.
    ownerReads: [
      {
        owner: filesOwner,
        columns: [
          ...['id', 'firm_id', 'practice_id', 'owner_type', 'owner_id'],
          ...['object_token', 'key_reference', 'content_hash', 'state'],
        ],
      },
    ],
    ownerWrites: [filesOwner],
    // The image of a page whose masks cover more now is discarded with that.
    ownerUpdates: [{ owner: filesOwner, columns: ['state'] }],
    triggers: {
      stored_object_state_guard:
        'CREATE TRIGGER stored_object_state_guard BEFORE UPDATE ON files.stored_object FOR EACH ROW EXECUTE FUNCTION files.stored_object_state_guard()',
    },
    dataClass: 'C4',
    export: { not: 'the bytes leave with the record that owns them' },
    text: {
      owner_type: 'code',
      location: 'code',
      content_hash: 'code',
      wrapped_by: 'code',
      state: 'code',
    },
    lockPlace: { place: 5, within: 9 },
  },
  // Data file 03. An upload in progress, of the one who began it: another user of the firm
  // sees none of it. What has arrived so far and how it ended are all that changes. The
  // owner of received files asks whose it is and whether all of it is there.
  {
    ...ofAFirm,
    name: 'files.upload',
    kind: 'editable',
    shape: { by: 'account', column: 'account_id' },
    rights: { rcm_application: ['SELECT', 'INSERT', 'UPDATE'] },
    writableColumns: ['firm_id', 'account_id', 'practice_id', 'declared_size'],
    updatableColumns: ['bytes_stored', 'state', 'ended_at', 'received_file_id'],
    ownerReads: [{ owner: filesOwner, columns: 'all' }],
    export: { not: 'an upload in progress is of the working of the server' },
    text: { state: 'code' },
    lockPlace: { place: 5, within: 0 },
  },
  // One row for each receipt, which outlives the file: its hash says whether the firm holds
  // the same bytes already.
  {
    ...ofReceivedFiles,
    name: 'files.received_file_live_key',
    export: { not: 'a keyed hash of the working of the server' },
    text: { content_hash: 'secret' },
    lockPlace: { place: 5, within: 1 },
  },
  // A file as it arrived, whole. It is of no practice, because its parts can be of several.
  {
    ...ofReceivedFiles,
    name: 'files.received_file',
    export: { not: 'the sealed file is not exported; its parts are' },
    text: {
      content_hash: 'code',
      file_name: 'patient',
      origin: 'code',
      state: 'code',
      file_kind: 'code',
      reason: 'code',
    },
    lockPlace: { place: 5, within: 2 },
  },
  // A document of a practice, taken from a received file. No role that logs in holds a right
  // on it: which rows a caller sees is what `files.part_visible` says.
  {
    ...ofReceivedFiles,
    name: 'files.part',
    export: true,
    text: {
      file_name: 'patient',
      transfer_trace_number: 'patient',
      origin: 'code',
      state: 'code',
      document_kind: 'code',
      restricted_kind: 'code',
      reason: 'code',
      received_file_hash: 'secret',
      content_hash: 'code',
      byte_ranges: 'code',
      page_range: 'code',
      file_kind: 'code',
    },
    lockPlace: { place: 5, within: 3 },
    triggers: {
      kind_guard:
        'CREATE TRIGGER kind_guard BEFORE UPDATE OF document_kind, restricted_kind ON files.part FOR EACH ROW EXECUTE FUNCTION files.kind_guard()',
    },
  },
  // What a document is and what it concerns, as code proposed it and a person decided it.
  {
    ...ofReceivedFiles,
    name: 'files.classification_and_link',
    export: true,
    text: { subject: 'code', document_kind: 'code', state: 'code' },
    lockPlace: { place: 5, within: 4 },
  },
  // A page of a document, with the size and the version that every drawing of it repeats. Its
  // number, its size and its file never change: what is found on it later does.
  // Whoever holds pages holds their part (5/3) first, then the pages (5/6) in the order of
  // their ids.
  {
    ...ofPages,
    name: 'files.page',
    kind: 'editable',
    ownerUpdates: [
      {
        owner: filesOwner,
        columns: [
          ...['part_id', 'part_page_number', 'page_kind', 'turn_corrected', 'tilt_corrected'],
          ...['drawing_version', 'text_source', 'is_read_once', 'reading_confidence', 'mask_state'],
          ...['restricted_kind', 'is_protected', 'masked_image', 'image_hash'],
          ...['unmasked_destroyed_at', 'version'],
        ],
      },
    ],
    dataClass: 'C4',
    text: {
      page_kind: 'code',
      drawing_version: 'code',
      text_source: 'code',
      mask_state: 'code',
      restricted_kind: 'code',
      image_hash: 'code',
    },
    lockPlace: { place: 5, within: 6 },
  },
  // What is covered of a page, and who said so. Another area is another row. The page is held
  // before a mask of it, so a mask has no place of its own in the lock order.
  {
    ...ofPages,
    name: 'files.page_mask',
    kind: 'versioned',
    ownerUpdates: [
      {
        owner: filesOwner,
        columns: [
          ...['state', 'confirmed_by', 'confirmed_under', 'confirmed_at', 'change_request_id'],
        ],
      },
    ],
    dataClass: 'C3',
    text: { area: 'code', reason: 'code', confirmed_under: 'code', state: 'code' },
    triggers: {
      page_mask_guard:
        'CREATE TRIGGER page_mask_guard BEFORE INSERT OR UPDATE ON files.page_mask FOR EACH ROW EXECUTE FUNCTION files.page_mask_guard()',
    },
  },
  // The text of a document: a version for each reading or correction, which never changes. The
  // words are in the object of a page, and no login reads one of these tables: a page can show
  // what is of a restricted kind. Whoever writes them holds the part and its pages.
  {
    ...ofPages,
    name: 'files.text_version',
    kind: 'fact',
    dataClass: 'C4',
    text: { content_hash: 'secret', made_by: 'code', reader_version: 'code' },
    triggers: {
      text_version_in_force:
        'CREATE TRIGGER text_version_in_force AFTER INSERT ON files.text_version FOR EACH ROW EXECUTE FUNCTION files.text_version_in_force()',
    },
  },
  // Which version is in force: written by the trigger of the versions, and by nothing else.
  {
    ...ofPages,
    name: 'files.text_version_state',
    kind: 'editable',
    ownerUpdates: [{ owner: filesOwner, columns: ['state', 'changed_at'] }],
    dataClass: 'C3',
    text: { state: 'code' },
  },
  {
    ...ofPages,
    name: 'files.text_page',
    kind: 'fact',
    dataClass: 'C4',
    text: { content_hash: 'secret', not_read_areas: 'code', restricted_kind: 'code' },
  },
  {
    ...ofPages,
    name: 'files.text_version_page',
    kind: 'fact',
    dataClass: 'C4',
    text: { raw_picture_hash: 'code' },
  },
  // The words that a person looked at and called right.
  { ...ofPages, name: 'files.confirmed_word', kind: 'fact', dataClass: 'C3', text: {} },
  // What a person has to look at before the text of a document is relied on. A decision holds the
  // page of the flag and then the flag.
  {
    ...ofPages,
    name: 'files.text_flag',
    kind: 'editable',
    ownerUpdates: [
      {
        owner: filesOwner,
        columns: ['decision', 'resolved_by', 'resolved_at', 'state', 'version'],
      },
    ],
    dataClass: 'C3',
    text: {
      region: 'code',
      flag_kind: 'code',
      raised_by: 'code',
      hit_kind: 'code',
      decision: 'code',
      state: 'code',
    },
    lockPlace: { place: 5, within: 7 },
  },
  // How long the firm keeps each kind of document, by version. A version changes in what became
  // of it alone, as its trigger holds: the kind "versioned" lets no owner change a row.
  {
    ...ofReceivedFiles,
    name: 'files.retention_rule',
    dataClass: 'C3',
    export: true,
    text: { document_kind: 'code', state: 'code' },
    triggers: {
      retention_in_force:
        "CREATE CONSTRAINT TRIGGER retention_in_force AFTER UPDATE ON files.retention_rule DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN ((old.state = 'in_force'::text)) EXECUTE FUNCTION files.retention_in_force()",
      retention_guard:
        'CREATE TRIGGER retention_guard BEFORE INSERT OR DELETE OR UPDATE ON files.retention_rule FOR EACH ROW EXECUTE FUNCTION files.retention_guard()',
    },
  },
  // What is held back from erasure, and why.
  {
    ...ofReceivedFiles,
    name: 'files.legal_hold',
    export: true,
    text: { scope_kind: 'code', reason: 'patient', state: 'code' },
    triggers: {
      hold_guard:
        'CREATE TRIGGER hold_guard BEFORE INSERT OR DELETE OR UPDATE ON files.legal_hold FOR EACH ROW EXECUTE FUNCTION files.hold_guard()',
    },
  },
  // A ticket by which one person takes one document away, once. Its hash alone is here.
  {
    ...ofReceivedFiles,
    name: 'files.ticket',
    export: { not: 'a ticket is of the working of the server: its events are in the trail' },
    text: { ticket_hash: 'secret', file_hash: 'secret', purpose: 'code', state: 'code' },
  },
  // What is left of a file that was refused: who sent it, how long it was and a keyed hash.
  {
    name: 'files.refused_file_record',
    kind: 'fact',
    shape: { by: 'none' },
    rights: {},
    ownerReads: [{ owner: filesOwner, columns: 'all' }],
    ownerWrites: [filesOwner],
    dataClass: 'C4',
    erase: { with: 'firm' },
    export: { not: 'a record of the working of the server, of a file that was not kept' },
    text: { content_hash: 'secret', reason: 'code' },
    lockPlace: { place: 5, within: 5 },
  },
  // Why and by whom a document was taken out of use or a failed file was given up, and what it
  // was before. The rows of its receipt and of the document are held before it, so it has no
  // place of its own in the lock order.
  {
    ...ofReceivedFiles,
    name: 'files.removal',
    erase: { kept: 'identifiers, counts and codes only (P4 section 4)' },
    export: true,
    text: { reason_code: 'code', state_before: 'code', state: 'code' },
  },
  // Data file 02, 2.32 and 2.35. What happened that somebody is told of, once for each event, and
  // who is told of it. The columns of the sender, of the chains and of a notice that is closed
  // come with what writes them.
  {
    ...ofNotices,
    name: 'notice.notification',
    dataClass: 'C4',
    text: { kind_code: 'code', subject_type: 'code', source_key: 'code', state: 'code' },
  },
  {
    ...ofNotices,
    name: 'notice.delivery',
    // That its reader opened it, and nothing else of the row.
    ownerUpdates: [{ owner: noticeOwner, columns: ['state', 'opened_at', 'version'] }],
    dataClass: 'C3',
    text: { channel: 'code', state: 'code' },
  },
  // Whom each kind of notice tells, as the releases left it: the release step writes it from the
  // kinds in code, and withdraws a row where another would remove it.
  {
    name: 'notice.kind_recipient',
    kind: 'versioned',
    shape: {
      by: 'platform',
      reason: 'whom each kind of notice tells, shipped with a release; no firm has a row in it',
    },
    rights: {},
    ownerReads: [{ owner: noticeOwner, columns: 'all' }],
    dataClass: 'C2',
    erase: { kept: 'it is shipped with the release and holds nothing of a customer' },
    export: { not: 'nothing of a firm is in it' },
    text: { kind_code: 'code', recipient: 'code', release: 'code', state: 'code' },
  },
  // Data file 02, the audit trail (record 005). The operator's twins come with its roles.
  {
    ...auditList,
    name: 'audit.action',
    kind: 'key',
    text: { code: 'code', class: 'code', detail_keys: 'code' },
    triggers: {
      action_only_grows:
        'CREATE TRIGGER action_only_grows BEFORE DELETE OR UPDATE ON audit.action FOR EACH ROW EXECUTE FUNCTION platform.audit_action_kept()',
      action_never_emptied:
        'CREATE TRIGGER action_never_emptied BEFORE TRUNCATE ON audit.action FOR EACH STATEMENT EXECUTE FUNCTION platform.audit_action_kept()',
    },
  },
  { ...auditList, name: 'audit.record_type', kind: 'key' },
  { ...auditList, name: 'audit.reason_code', kind: 'key' },
  {
    ...ofTheTrail,
    name: 'audit.identity_record',
    kind: 'versioned',
    ownerReads: [
      {
        owner: auditOwner,
        columns: ['firm_id', 'subject_type', 'subject_id', 'internal_identifier'],
      },
    ],
    text: { subject_type: 'code', state: 'code' },
  },
  {
    ...ofTheTrail,
    name: 'audit.event',
    kind: 'fact',
    text: {
      actor_roles: 'code',
      on_behalf: 'code',
      tool: 'code',
      action: 'code',
      record_type: 'code',
      outcome: 'code',
      source_address: 'person',
      country: 'code',
      reason_code: 'code',
      instruction_entry_hash: 'code',
      restricted_entry_hash: 'code',
      content_hash: 'code',
      detail: 'code',
    },
    monthly: { key: 'id' },
  },
  {
    ...ofTheTrail,
    name: 'audit.event_record',
    kind: 'fact',
    text: { record_type: 'code' },
    monthly: { key: 'event_id' },
  },
  { ...ofTheTrail, name: 'audit.event_unsealed', kind: 'key', text: {} },
];
