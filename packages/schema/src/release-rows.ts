import { DatabaseError, type Client } from 'pg';
import { openClient, type ConnectionOptions } from './connection.ts';
import { isMigrationLogin, NotTheMigrationLogin, waitForOtherRun } from './migrate.ts';

/** An operation, as the catalogue gives it for `platform.operation`. */
export interface OperationRow {
  name: string;
  permissions: string[];
  agentToolKind: string | null;
  /** What it asks for besides a permission. Null or left out: not known, which opens no job. */
  proof?: string | null;
  secondPerson?: string | null;
}

/** An action, as the catalogue gives it for `audit.action`. */
export interface ActionRow {
  code: string;
  class: string;
  detailKeys: string[];
  retired: boolean;
}

/** A kind of step, as the catalogue gives it for `queue.step_kind`. */
export interface StepKindRow {
  code: string;
  of: string;
  class: string;
  runtime: string;
  role: string;
  maxCrashes: number;
  maxFailures: number;
  purposeFrom: string;
  ownerTable: string;
  ownerKey: string;
}

/** A permission, as the catalogue gives it for `identity.permission`. */
export interface PermissionRow {
  name: string;
  group: string;
  dataClass: string;
  grantable: string;
  agent: boolean;
  /** Whether a role that holds it is given by two people alone. */
  secondPerson: boolean;
  allows: string;
}

/** A role that no firm changes, as the catalogue gives it for `identity.role`. */
export interface RoleRow {
  code: string;
  side: string;
  name: string;
}

/** That a role holds a permission, and how far it reaches then. */
export interface RoleCellRow {
  role: string;
  permission: string;
  mark: string;
  secondPerson: boolean;
}

/** The permissions of the product, its roles and what each role holds. */
export interface AccessRows {
  permissions: readonly Readonly<PermissionRow>[];
  roles: readonly Readonly<RoleRow>[];
  cells: readonly Readonly<RoleCellRow>[];
}

/** That a ready kind of notice tells a recipient, for `notice.kind_recipient`. */
export interface RecipientRow {
  kind: string;
  /** The place of the rule in its kind, from 1. */
  rule: number;
  recipient: string;
  /** What the rule asks beside that. No row can say it, so one that asks is refused. */
  chain: string | null;
  only: string | null;
}

/**
 * The recipients that `platform.notice_raise` works out itself. A kind that tells another one
 * cannot be ready: the slice that teaches the function a code adds it here.
 */
export const recipientsKnown: readonly string[] = Object.freeze([
  'user',
  'other_firm_administrators',
  'firm_administrators',
  'compliance_reviewers',
]);

/** The whole of the lists. */
export interface ReleaseRows {
  operations: OperationRow[];
  actions: ActionRow[];
  stepKinds: StepKindRow[];
  /**
   * Left out by a test that seeds permissions of its own: their tables are then left alone,
   * and nobody asks whether an operation names one. A release always brings them.
   */
  access?: AccessRows;
  /** Whom the ready kinds of notice tell. Left out like those above, and brought by a release. */
  recipients?: readonly Readonly<RecipientRow>[];
}

/** How many rows were written of each kind, and how many were left as they stood. */
export interface Applied {
  /** An action that got new keys and was retired at once counts as both. */
  actions: { added: number; extended: number; retired: number; left: number };
  operations: { added: number; changed: number; removed: number; left: number };
  stepKinds: { added: number; changed: number; removed: number; left: number };
  /** Only where the lists were given. What was replaced or withdrawn is still there. */
  access?: {
    permissions: { added: number; replaced: number; withdrawn: number; left: number };
    roles: { added: number; replaced: number; left: number };
  };
  /** Only where the list was given. What was withdrawn is still there. */
  recipients?: { added: number; withdrawn: number; left: number };
}

export interface Difference {
  kind:
    | 'operation missing'
    | 'operation differs'
    | 'operation not in the list'
    | 'action missing'
    | 'action differs'
    | 'action not in the list'
    | 'action not retired'
    | 'step kind missing'
    | 'step kind differs'
    | 'step kind not in the list'
    | 'permission missing'
    | 'permission differs'
    | 'permission not in the list'
    | 'permission key differs'
    | 'permission key not in the list'
    | 'role missing'
    | 'role differs'
    | 'role not in the list'
    | 'role cell missing'
    | 'role cell differs'
    | 'role cell not in the list'
    | 'role cell not in force'
    | 'operation names no permission'
    | 'notice recipient missing'
    | 'notice recipient not in the list';
  /**
   * A cell is named by its role and its permission, what an operation names by both, and a
   * recipient by its kind of notice, the rule and its code.
   */
  name: string;
}

/**
 * Nothing was written: the rows would change what old events of the audit trail mean, or
 * take away the kind of a step that waits.
 */
export class RowsRefused extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super(['rows refused:', ...problems].join('\n  '));
    this.problems = problems;
  }
}

/** Nothing was sent: the rows are not of the form that the tables take. It quotes none. */
export class WrongList extends TypeError {}

/** The owner of the tables. Only a role that may act as it writes them. */
const owner = 'rcm_owner_tables';
/** The one owner that sees the steps of every firm and of none (record 014). */
const queueOwner = 'rcm_owner_queue';
const mostOperations = 5000;
const mostPermissions = 10;
/** How many crashes, or failures, a kind of step may allow; and the most rules of a kind of notice. */
const mostTries = 20;

/** The forms that the checks of the tables hold a row to. */
const forms = {
  name: /^(?=.{1,63}$)(?!.*__)[a-z][a-z0-9_]{0,31}(?:\.[a-z][a-z0-9_]{0,31}){1,3}$/,
  permission: /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/,
  toolKind: /^(?:read|light_change|work_change)$/,
  asked: /^none$/,
  code: /^[a-z][a-z0-9_.]{0,62}$/,
  class: /^(?:change|view|list|export|other)$/,
  detailKey: /^[a-z][a-z0-9_]{0,62}$/,
  of: /^(?:firm|platform)$/,
  stepClass: /^(?:interactive|normal|bulk|import|reading)$/,
  runtime: /^(?:none|node|python)$/,
  role: /^(?:job_interactive|job_normal|job_platform|job_bulk|import)$/,
  purposeFrom: /^(?:job|step)$/,
  table: /^[a-z][a-z0-9_]{0,62}\.[a-z][a-z0-9_]{0,62}$/,
  column: /^[a-z][a-z0-9_]{0,62}$/,
  release: /^[0-9a-f]{7,40}$/,
  permissionName: /^(?=.{1,80}$)[a-z][a-z_]*(?:\.[a-z][a-z_]*)+$/,
  group:
    /^(?:own|read|work|quality|approval|take_out|settings|administration|compliance|client|operator)$/,
  dataClass: /^.{1,10}$/,
  grantable: /^(?:yes|role_only|no)$/,
  allows: /^.{1,600}$/,
  roleCode: /^[a-z_]{1,40}$/,
  side: /^(?:firm|client|operator)$/,
  roleName: /^.{1,80}$/,
  noticeKind: /^NT-[0-9]{2,3}$/,
  recipient: /^[a-z_]{1,63}$/,
};
/** The marks that a role of each side may hold a permission with. */
const marksOf = new Map([
  ['firm', /^(?:own|team|assigned|assigned_listed_kinds|firm|emergency_grant)$/],
  ['client', /^(?:own|assigned|manager_preset)$/],
  ['operator', /^(?:own|platform|support_grant)$/],
]);

const has = (form: RegExp, value: unknown): value is string =>
  typeof value === 'string' && form.test(value);

/** The texts of a list, each of the form and none twice; null for anything else. */
function textsOf(form: RegExp, held: unknown): string[] | null {
  if (!Array.isArray(held)) return null;
  const texts = Array.from(held as unknown[]).filter((text) => has(form, text));
  return texts.length === held.length && new Set(texts).size === texts.length ? texts : null;
}

/** A copy of the rows of one list. It throws at the first that is wrong, and names its place. */
function rowsOf<Row>(
  what: string,
  held: unknown,
  /** Gives the row, or which rule it breaks. */
  read: (row: Record<string, unknown>) => Row | string,
  nameOf: (row: Row) => string,
): Row[] {
  if (!Array.isArray(held)) throw new WrongList(`there is no list of ${what}s`);
  const rows = Array.from(held as unknown[], (given, index) => {
    const place = `${what} ${String(index + 1)}`;
    if (typeof given !== 'object' || given === null) throw new WrongList(`${place} is not a row`);
    const row = read(given as Record<string, unknown>);
    if (typeof row === 'string') throw new WrongList(`${place}: ${row}`);
    return row;
  });
  if (new Set(rows.map(nameOf)).size < rows.length) {
    const article = /^[aeiou]/.test(what) ? 'an' : 'a';
    throw new WrongList(`the list names ${article} ${what} twice`);
  }
  return rows;
}

function operationOf({
  name,
  permissions: codes,
  agentToolKind,
  proof = null,
  secondPerson = null,
}: Record<string, unknown>): Required<OperationRow> | string {
  if (!has(forms.name, name)) return 'its name is not area.verb of at most 63 characters';
  const permissions = textsOf(forms.permission, codes);
  if (permissions === null || permissions.length > mostPermissions) {
    return `its permissions are not at most ${String(mostPermissions)} codes, each named once`;
  }
  if (agentToolKind !== null && !has(forms.toolKind, agentToolKind)) {
    return 'its agentToolKind is not null, read, light_change or work_change';
  }
  if (proof !== null && !has(forms.asked, proof)) return 'its proof is not null or none';
  if (secondPerson !== null && !has(forms.asked, secondPerson)) {
    return 'its secondPerson is not null or none';
  }
  return { name, permissions, agentToolKind, proof, secondPerson };
}

function actionOf({
  code,
  class: kind,
  detailKeys: keys,
  retired,
}: Record<string, unknown>): ActionRow | string {
  if (!has(forms.code, code)) {
    return 'its code is not of small letters, digits, dots and underscores, at most 63';
  }
  if (!has(forms.class, kind)) return 'its class is not change, view, list, export or other';
  const detailKeys = textsOf(forms.detailKey, keys);
  if (detailKeys === null) {
    return 'its detailKeys are not keys of at most 63 characters, each named once';
  }
  if (typeof retired !== 'boolean') return 'its retired is not a yes or no';
  return { code, class: kind, detailKeys, retired };
}

const isTries = (value: unknown): value is number =>
  Number.isInteger(value) && Number(value) >= 1 && Number(value) <= mostTries;

function stepKindOf({
  code,
  of,
  class: kind,
  runtime,
  role,
  maxCrashes,
  maxFailures,
  purposeFrom,
  ownerTable,
  ownerKey,
}: Record<string, unknown>): StepKindRow | string {
  if (!has(forms.code, code)) {
    return 'its code is not of small letters, digits, dots and underscores, at most 63';
  }
  if (!has(forms.of, of)) return 'its of is not firm or platform';
  if (!has(forms.stepClass, kind)) {
    return 'its class is not interactive, normal, bulk, import or reading';
  }
  if (!has(forms.runtime, runtime)) return 'its runtime is not none, node or python';
  if (!has(forms.role, role)) {
    return 'its role is not job_interactive, job_normal, job_platform, job_bulk or import';
  }
  const notTries = `is not a whole number from 1 to ${String(mostTries)}`;
  if (!isTries(maxCrashes)) return `its maxCrashes ${notTries}`;
  if (!isTries(maxFailures)) return `its maxFailures ${notTries}`;
  if (!has(forms.purposeFrom, purposeFrom)) return 'its purposeFrom is not job or step';
  if (!has(forms.table, ownerTable)) {
    return 'its ownerTable is not the name of a table with its schema';
  }
  if (!has(forms.column, ownerKey)) return 'its ownerKey is not the name of a column';
  if (
    (of === 'platform') !== (role === 'job_platform') ||
    (of === 'platform' && purposeFrom === 'step') ||
    (kind === 'import') !== (role === 'import') ||
    (kind === 'reading' && runtime === 'none')
  ) {
    return 'its fields do not go together';
  }
  return {
    ...{ code, of, class: kind, runtime, role, maxCrashes, maxFailures, purposeFrom },
    ...{ ownerTable, ownerKey },
  };
}

function permissionOf({
  name,
  group,
  dataClass,
  grantable,
  agent,
  secondPerson,
  allows,
}: Record<string, unknown>): PermissionRow | string {
  if (!has(forms.permissionName, name)) {
    return 'its name is not of small letters and underscores in parts, at most 80';
  }
  if (!has(forms.group, group)) return 'its group is not on the list';
  if (!has(forms.dataClass, dataClass)) return 'its dataClass is not of 1 to 10 characters';
  if (!has(forms.grantable, grantable)) return 'its grantable is not yes, role_only or no';
  if (typeof agent !== 'boolean') return 'its agent is not a yes or no';
  if (typeof secondPerson !== 'boolean') return 'its secondPerson is not a yes or no';
  if (!has(forms.allows, allows)) return 'its allows is not of 1 to 600 characters';
  return { name, group, dataClass, grantable, agent, secondPerson, allows };
}

function roleOf({ code, side, name }: Record<string, unknown>): RoleRow | string {
  if (!has(forms.roleCode, code)) {
    return 'its code is not of small letters and underscores, at most 40';
  }
  if (!has(forms.side, side)) return 'its side is not firm, client or operator';
  if (!has(forms.roleName, name)) return 'its name is not of 1 to 80 characters';
  return { code, side, name };
}

/**
 * What a rule asks beside its recipient cannot be told by a row, and a recipient that the
 * database cannot find would be told nothing: a kind with either is not ready.
 */
function recipientOf({
  kind,
  rule,
  recipient,
  chain,
  only,
}: Record<string, unknown>): RecipientRow | string {
  if (!has(forms.noticeKind, kind)) return 'its kind is not a code such as NT-01';
  if (!isTries(rule)) return `its rule is not a whole number from 1 to ${String(mostTries)}`;
  if (!has(forms.recipient, recipient)) return 'its recipient is not a code';
  if (!recipientsKnown.includes(recipient)) {
    return `${kind} tells ${recipient}, whom the database cannot work out yet`;
  }
  if (chain !== null) return `${kind} has a chain, which nothing runs yet`;
  if (only !== null) {
    return `${kind} tells ${recipient} in one case alone, which the database cannot tell yet`;
  }
  return { kind, rule, recipient, chain, only };
}
const recipientName = ({ kind, rule, recipient }: RecipientRow): string =>
  `${kind} ${String(rule)} ${recipient}`;

/** How a cell is named: its role and its permission. */
const cellName = ({ role, permission }: RoleCellRow): string => `${role} ${permission}`;

/** The three lists that belong together, each cell of a role and a permission of the others. */
function accessOf(given: unknown): AccessRows {
  if (typeof given !== 'object' || given === null) {
    throw new WrongList('there are no lists of permissions and roles');
  }
  const lists = given as Record<string, unknown>;
  const permissions = rowsOf('permission', lists.permissions, permissionOf, ({ name }) => name);
  const roles = rowsOf('role', lists.roles, roleOf, ({ code }) => code);
  const names = new Set(permissions.map(({ name }) => name));
  const sideOf = new Map(roles.map(({ code, side }) => [code, side]));
  const cellOf = ({
    role,
    permission,
    mark,
    secondPerson,
  }: Record<string, unknown>): RoleCellRow | string => {
    const side = typeof role === 'string' ? sideOf.get(role) : undefined;
    if (typeof role !== 'string' || side === undefined) return 'its role is not on the list';
    if (typeof permission !== 'string' || !names.has(permission)) {
      return 'its permission is not on the list';
    }
    const marks = marksOf.get(side);
    if (marks === undefined || !has(marks, mark)) {
      return 'its mark is none that a role of its side holds';
    }
    if (typeof secondPerson !== 'boolean') return 'its secondPerson is not a yes or no';
    return { role, permission, mark, secondPerson };
  };
  return { permissions, roles, cells: rowsOf('cell', lists.cells, cellOf, cellName) };
}

/**
 * The rows as they were given, once each is of the form that the tables take. The catalogue
 * checks its entries itself; this package cannot see where rows came from.
 */
function checked({ operations, actions, stepKinds, access, recipients }: ReleaseRows): ReleaseRows {
  if (Array.isArray(operations) && operations.length > mostOperations) {
    throw new WrongList(`there are more than ${String(mostOperations)} operations`);
  }
  return {
    operations: rowsOf('operation', operations, operationOf, ({ name }) => name),
    actions: rowsOf('action', actions, actionOf, ({ code }) => code),
    stepKinds: rowsOf('step kind', stepKinds, stepKindOf, ({ code }) => code),
    ...(access === undefined ? {} : { access: accessOf(access) }),
    ...(recipients === undefined
      ? {}
      : { recipients: rowsOf('notice recipient', recipients, recipientOf, recipientName) }),
  };
}

/** The lists as the database holds them. */
async function heldRows(client: Client): Promise<ReleaseRows> {
  const { rows: operations } = await client.query<OperationRow>(
    `SELECT name, permissions, agent_tool_kind AS "agentToolKind", proof,
            second_person AS "secondPerson"
       FROM platform.operation`,
  );
  const { rows: actions } = await client.query<ActionRow>(
    'SELECT code, class, detail_keys AS "detailKeys", retired FROM audit.action',
  );
  const { rows: stepKinds } = await client.query<StepKindRow>(
    `SELECT code, of, class, runtime, role, max_crashes AS "maxCrashes",
            max_failures AS "maxFailures", purpose_from AS "purposeFrom",
            owner_table AS "ownerTable", owner_key AS "ownerKey"
       FROM queue.step_kind`,
  );
  return { operations, actions, stepKinds };
}

/** Whom the kinds of notice tell now, as the database holds it. */
async function heldRecipients(client: Client): Promise<RecipientRow[]> {
  const { rows } = await client.query<RecipientRow>(
    `SELECT kind_code AS kind, rule_no AS rule, recipient, NULL AS chain, NULL AS only
       FROM notice.kind_recipient WHERE state = 'in_force'`,
  );
  return rows;
}
const ofRecipients = (wanted: readonly RecipientRow[], held: RecipientRow[]) =>
  sideBySide([...wanted], held, recipientName);

/** Brings them in, as the owner of the table: what goes is withdrawn, and no row is removed. */
async function applyRecipients(
  client: Client,
  wanted: readonly RecipientRow[],
  release: string,
): Promise<NonNullable<Applied['recipients']>> {
  const { added, gone, both } = ofRecipients(wanted, await heldRecipients(client));
  const columns = 'kind text, rule smallint, recipient text';
  await client.query(
    `UPDATE notice.kind_recipient AS held SET state = 'withdrawn'
       FROM ${given(columns)}
      WHERE held.state = 'in_force' AND held.kind_code = given.kind AND held.rule_no = given.rule
        AND held.recipient = given.recipient`,
    [JSON.stringify(gone)],
  );
  await client.query(
    `INSERT INTO notice.kind_recipient (kind_code, rule_no, recipient, release, state)
     SELECT kind, rule, recipient, $2, 'in_force' FROM ${given(columns)}`,
    [JSON.stringify(added), release],
  );
  return { added: added.length, withdrawn: gone.length, left: both.length };
}

/** A permission with the widest mark that any role of a firm has for it (FR-P2-022). */
interface MeasuredPermission extends PermissionRow {
  widest: string | null;
}
/** The permissions and roles in force as the database holds them. */
interface HeldAccess {
  /** With whether any version ever had the name. */
  keys: { name: string; group: string; isUsed: boolean }[];
  permissions: MeasuredPermission[];
  /** Every role there ever was, and its name where a version is in force. */
  roles: { code: string; side: string; name: string | null }[];
  cells: (RoleCellRow & { isInForce: boolean })[];
}

async function heldAccess(client: Client): Promise<HeldAccess> {
  const { rows: keys } = await client.query<HeldAccess['keys'][number]>(
    `SELECT name, permission_group AS "group",
            EXISTS (SELECT FROM identity.permission AS p WHERE p.name = k.name) AS "isUsed"
       FROM identity.permission_key AS k`,
  );
  const { rows: permissions } = await client.query<MeasuredPermission>(
    `SELECT name, permission_group AS "group", data_class AS "dataClass", grantable, agent, allows,
            second_person AS "secondPerson", widest_scope AS widest
       FROM identity.permission WHERE state = 'in_force'`,
  );
  const { rows: roles } = await client.query<HeldAccess['roles'][number]>(
    `SELECT k.code, k.side, r.name
       FROM identity.role_key AS k
       LEFT JOIN identity.role AS r ON r.code = k.code AND r.state = 'in_force'`,
  );
  const { rows: cells } = await client.query<HeldAccess['cells'][number]>(
    `SELECT r.code AS role, p.name AS permission, c.scope_mark AS mark,
            c.second_person AS "secondPerson", p.state = 'in_force' AS "isInForce"
       FROM identity.role AS r
       JOIN identity.role_permission AS c ON c.role_id = r.id
       JOIN identity.permission AS p ON p.id = c.permission_id
      WHERE r.state = 'in_force'
      -- Of two cells for two versions of one permission, the one in force is read last.
      ORDER BY p.state = 'in_force'`,
  );
  return { keys, permissions, roles, cells };
}

/** The marks that a role made by a firm may have, from the narrowest to the widest. */
const widths = ['own', 'team', 'assigned', 'firm'];
/** The permissions with their widths. Of listed kinds alone is still of assigned practices. */
function measured({ permissions, roles, cells }: AccessRows): MeasuredPermission[] {
  const ofFirms = new Set(roles.filter(({ side }) => side === 'firm').map(({ code }) => code));
  const widthOf = new Map<string, number>();
  for (const { role, permission, mark } of cells) {
    if (!ofFirms.has(role)) continue;
    const width = widths.indexOf(mark === 'assigned_listed_kinds' ? 'assigned' : mark);
    widthOf.set(permission, Math.max(width, widthOf.get(permission) ?? -1));
  }
  return permissions.map((row) => ({
    ...row,
    widest: widths[widthOf.get(row.name) ?? -1] ?? null,
  }));
}

const isSamePermission = (one: MeasuredPermission, other: MeasuredPermission): boolean =>
  one.group === other.group &&
  one.dataClass === other.dataClass &&
  one.grantable === other.grantable &&
  one.agent === other.agent &&
  one.secondPerson === other.secondPerson &&
  one.allows === other.allows &&
  one.widest === other.widest;

/** The rows of one list beside those of the other, by their names. */
function sideBySide<Row>(
  wanted: Row[],
  held: Row[],
  nameOf: (row: Row) => string,
): { added: Row[]; gone: Row[]; both: { row: Row; old: Row }[] } {
  const oldByName = new Map(held.map((row) => [nameOf(row), row]));
  const names = new Set(wanted.map(nameOf));
  return {
    added: wanted.filter((row) => !oldByName.has(nameOf(row))),
    gone: held.filter((row) => !names.has(nameOf(row))),
    both: wanted.flatMap((row) => {
      const old = oldByName.get(nameOf(row));
      return old === undefined ? [] : [{ row, old }];
    }),
  };
}

/** How the version of a role that is in force differs from the lists, if one is. */
function roleApart(role: RoleRow, wanted: AccessRows, held: HeldAccess): Difference[] {
  const old = held.roles.find(({ code }) => code === role.code);
  if (old === undefined || old.name === null) return [{ kind: 'role missing', name: role.code }];
  const ofRole = <Cell extends RoleCellRow>(cells: readonly Cell[]): Cell[] =>
    cells.filter((cell) => cell.role === role.code);
  const heldCells = ofRole(held.cells);
  const cells = sideBySide<RoleCellRow>(ofRole(wanted.cells), heldCells, cellName);
  const others = cells.both.filter(
    ({ row, old: cell }) => row.mark !== cell.mark || row.secondPerson !== cell.secondPerson,
  );
  const named = (kind: Difference['kind'], found: RoleCellRow[]): Difference[] =>
    found.map((cell) => ({ kind, name: cellName(cell) }));
  return [
    ...(role.name === old.name && role.side === old.side
      ? []
      : [{ kind: 'role differs', name: role.code } as const]),
    ...named('role cell missing', cells.added),
    ...named(
      'role cell differs',
      others.map(({ row }) => row),
    ),
    ...named('role cell not in the list', cells.gone),
    ...named(
      'role cell not in force',
      heldCells.filter(({ isInForce }) => !isInForce),
    ),
  ];
}

/** Where the permissions and roles in force differ from the lists. */
function accessApart(wanted: AccessRows, held: HeldAccess) {
  const { added, gone, both } = sideBySide(measured(wanted), held.permissions, ({ name }) => name);
  const groupOf = new Map(wanted.permissions.map(({ name, group }) => [name, group]));
  return {
    added,
    gone,
    changed: both.filter(({ row, old }) => !isSamePermission(row, old)).map(({ row }) => row),
    regrouped: held.keys.filter(({ name, group }) => (groupOf.get(name) ?? group) !== group),
    unusedKeys: held.keys.filter(({ name, isUsed }) => !isUsed && !groupOf.has(name)),
    roles: wanted.roles.map((role) => ({ role, apart: roleApart(role, wanted, held) })),
    otherRoles: held.roles.filter(({ code }) => !wanted.roles.some((role) => role.code === code)),
  };
}

/** The codes that an operation asks for and that are no permission of the list. */
const unknownCodes = ({ operations, access }: ReleaseRows): { name: string; code: string }[] => {
  if (access === undefined) return [];
  const known = new Set(access.permissions.map(({ name }) => name));
  return operations.flatMap(({ name, permissions }) =>
    permissions.filter((code) => !known.has(code)).map((code) => ({ name, code })),
  );
};

/** Every difference between the lists and the tables of permissions and roles. */
function accessDifferences(wanted: AccessRows, held: HeldAccess): Difference[] {
  const { added, changed, gone, regrouped, unusedKeys, roles, otherRoles } = accessApart(
    wanted,
    held,
  );
  const named = (kind: Difference['kind'], rows: { name: string }[]): Difference[] =>
    rows.map(({ name }) => ({ kind, name }));
  return [
    ...named('permission missing', added),
    ...named('permission differs', changed),
    ...named('permission not in the list', gone),
    ...named('permission key differs', regrouped),
    ...named('permission key not in the list', unusedKeys),
    ...roles.flatMap(({ apart }) => apart),
    ...otherRoles.map(({ code }) => ({ kind: 'role not in the list', name: code }) as const),
  ];
}

const ofOperations = (wanted: ReleaseRows, held: ReleaseRows) =>
  sideBySide(wanted.operations, held.operations, ({ name }) => name);
const ofActions = (wanted: ReleaseRows, held: ReleaseRows) =>
  sideBySide(wanted.actions, held.actions, ({ code }) => code);

const ofStepKinds = (wanted: ReleaseRows, held: ReleaseRows) =>
  sideBySide(wanted.stepKinds, held.stepKinds, ({ code }) => code);

const isSameOperation = (one: OperationRow, other: OperationRow): boolean =>
  one.agentToolKind === other.agentToolKind &&
  one.proof === other.proof &&
  one.secondPerson === other.secondPerson &&
  one.permissions.join() === other.permissions.join();
const isSameKind = (one: StepKindRow, other: StepKindRow): boolean =>
  one.of === other.of &&
  one.class === other.class &&
  one.runtime === other.runtime &&
  one.role === other.role &&
  one.maxCrashes === other.maxCrashes &&
  one.maxFailures === other.maxFailures &&
  one.purposeFrom === other.purposeFrom &&
  one.ownerTable === other.ownerTable &&
  one.ownerKey === other.ownerKey;
/** The keys of the first that the second does not have. Their order says nothing. */
const keysMissing = (one: ActionRow, other: ActionRow): string[] =>
  one.detailKeys.filter((key) => !other.detailKeys.includes(key));

/** What an action of the database may not become: the events that carry it stay as they are. */
function problemsOf(wanted: ReleaseRows, held: ReleaseRows): string[] {
  const { gone, both } = ofActions(wanted, held);
  const said = ({ code }: ActionRow, text: string): string => `action ${code}: ${text}`;
  return [
    ...gone.map((old) =>
      said(old, 'it is not on the list any more: declare it with retired: true'),
    ),
    ...both.flatMap(({ row, old }) => [
      ...(row.class === old.class
        ? []
        : [
            said(
              row,
              'it is of another class than before: give what it means now a code of its own',
            ),
          ]),
      ...keysMissing(old, row).map((key) =>
        said(row, `its detail key ${key} is gone: old events hold it, so leave it on the list`),
      ),
      ...(old.retired && !row.retired
        ? [said(row, 'it was retired and is in use again: give what is new a code of its own')]
        : []),
    ]),
  ];
}

/** What the lists of permissions and roles may not become: grants name a role and its side. */
function accessProblems(wanted: AccessRows, held: HeldAccess): string[] {
  const roles = sideBySide<RoleRow>(
    [...wanted.roles],
    held.roles.map(({ code, side }) => ({ code, side, name: code })),
    ({ code }) => code,
  );
  return [
    ...roles.gone.map(
      ({ code }) =>
        `role ${code}: it is not on the list any more: grants name it, so leave it there`,
    ),
    ...roles.both
      .filter(({ row, old }) => row.side !== old.side)
      .map(
        ({ row }) =>
          `role ${row.code}: it is of another side than before: give what is new a code of its own`,
      ),
  ];
}

/**
 * Brings the permissions and roles in, as the owner of their tables. A row in force is never
 * changed: what is new or changed is a version more, and the one before it is replaced, or
 * withdrawn when the list has no such permission. A role points at versions of permissions,
 * so it has a new version of its own also when a permission that it holds has one.
 */
async function applyAccess(
  client: Client,
  wanted: AccessRows,
  held: HeldAccess,
  release: string,
): Promise<NonNullable<Applied['access']>> {
  const { added, changed, gone, regrouped, roles } = accessApart(wanted, held);
  const written = [...added, ...changed];
  const hasNew = new Set(written.map(({ name }) => name));
  const newRoles = roles.filter(
    ({ role, apart }) =>
      apart.length > 0 ||
      wanted.cells.some((cell) => cell.role === role.code && hasNew.has(cell.permission)),
  );
  const isFirst = ({ apart }: (typeof roles)[number]): boolean =>
    apart.some(({ kind }) => kind === 'role missing');
  const codes = new Set(newRoles.map(({ role }) => role.code));

  await client.query(
    `INSERT INTO identity.permission_key (name, permission_group)
     SELECT name, "group" FROM ${given('name text, "group" text')}
     ON CONFLICT (name) DO NOTHING`,
    [JSON.stringify(added)],
  );
  const keys = new Set(regrouped.map(({ name }) => name));
  await client.query(
    `UPDATE identity.permission_key AS held SET permission_group = given."group"
       FROM ${given('name text, "group" text')} WHERE held.name = given.name`,
    [JSON.stringify(wanted.permissions.filter(({ name }) => keys.has(name)))],
  );
  for (const [state, rows] of [
    ['replaced', changed],
    ['withdrawn', gone],
  ] as const) {
    await client.query(
      `UPDATE identity.permission SET state = $2
        WHERE state = 'in_force' AND name = ANY ($1::text[])`,
      [rows.map(({ name }) => name), state],
    );
  }
  await client.query(
    `INSERT INTO identity.permission
            (name, version, allows, permission_group, data_class, grantable, widest_scope, agent, second_person, release, state)
     SELECT name, (SELECT coalesce(max(old.version), 0) + 1 FROM identity.permission AS old
                    WHERE old.name = given.name),
            allows, "group", "dataClass", grantable, widest, agent, "secondPerson", $2, 'in_force'
       FROM ${given('name text, allows text, "group" text, "dataClass" text, grantable text, widest text, agent boolean, "secondPerson" boolean')}`,
    [JSON.stringify(written), release],
  );

  const roleColumns = 'code text, side text, name text';
  const rolesGiven = JSON.stringify(newRoles.map(({ role }) => role));
  await client.query(
    `INSERT INTO identity.role_key (code, side) SELECT code, side FROM ${given(roleColumns)}
     ON CONFLICT (code) DO NOTHING`,
    [rolesGiven],
  );
  await client.query(
    `UPDATE identity.role SET state = 'replaced' WHERE state = 'in_force' AND code = ANY ($1::text[])`,
    [[...codes]],
  );
  await client.query(
    `INSERT INTO identity.role (code, name, version, release, state)
     SELECT code, name, (SELECT coalesce(max(old.version), 0) + 1 FROM identity.role AS old
                          WHERE old.code = given.code), $2, 'in_force'
       FROM ${given(roleColumns)}`,
    [rolesGiven, release],
  );
  await client.query(
    `INSERT INTO identity.role_permission (role_id, permission_id, scope_mark, second_person)
     SELECT r.id, p.id, given.mark, given."secondPerson"
       FROM ${given('role text, permission text, mark text, "secondPerson" boolean')}
       JOIN identity.role AS r ON r.code = given.role AND r.state = 'in_force'
       JOIN identity.permission AS p ON p.name = given.permission AND p.state = 'in_force'`,
    [JSON.stringify(wanted.cells.filter(({ role }) => codes.has(role)))],
  );
  const first = newRoles.filter(isFirst).length;
  return {
    permissions: {
      added: added.length,
      replaced: changed.length,
      withdrawn: gone.length,
      left: wanted.permissions.length - written.length,
    },
    roles: {
      added: first,
      replaced: newRoles.length - first,
      left: roles.length - newRoles.length,
    },
  };
}

/**
 * The kinds that a step still waits for, or runs as, and that these rows would take away,
 * turn from a firm's into the platform's, or give their purpose from elsewhere: that step
 * could not be run any more, or not for what it was queued for. A failed step waits for
 * nothing. The steps are read as the owner of the queue: to the owner of the
 * tables, row security shows none, and it would not say so. A step that is not committed
 * yet is not seen here: its reference refuses the change of the kind.
 */
async function waitingProblems(
  client: Client,
  wanted: ReleaseRows,
  held: ReleaseRows,
): Promise<string[]> {
  const { gone, both } = ofStepKinds(wanted, held);
  /** What is wrong with each kind if a step of it waits. */
  const wrong = new Map<string, string[]>([
    ...gone.map(({ code }): [string, string[]] => [code, ['it is not on the list any more']]),
    ...both.map(({ row, old }): [string, string[]] => [
      row.code,
      (['of', 'purposeFrom'] as const)
        .filter((field) => row[field] !== old[field])
        .map((field) => `its ${field} is another than before`),
    ]),
  ]);
  const codes = [...wrong].filter(([, texts]) => texts.length > 0).map(([code]) => code);
  if (codes.length === 0) return [];
  await client.query(`SET LOCAL ROLE ${queueOwner}`);
  const { rows } = await client.query<{ code: string; steps: string }>(
    `SELECT step_kind AS code, count(*) AS steps
       FROM (SELECT step_kind FROM queue.step WHERE state = 'ready'
             UNION ALL
             SELECT step_kind FROM queue.platform_step WHERE state = 'ready') AS waiting
      WHERE step_kind = ANY ($1::text[])
      GROUP BY step_kind`,
    [codes],
  );
  await client.query(`SET LOCAL ROLE ${owner}`);
  const isGone = new Set(gone.map(({ code }) => code));
  return rows.flatMap(({ code, steps }) => {
    const waiting = steps === '1' ? '1 step waits' : `${steps} steps wait`;
    const advice = isGone.has(code)
      ? 'keep it until none waits'
      : 'give what is new a code of its own';
    return (wrong.get(code) ?? []).map(
      (text) => `step kind ${code}: ${text} and ${waiting}: ${advice}`,
    );
  });
}

/** The references by which a step that waits holds its kind. */
const holding = ['step_waits_for_kind', 'platform_step_waits_for_kind'];
const holdsItsKind = (error: unknown): boolean =>
  error instanceof DatabaseError &&
  error.code === '23503' &&
  holding.includes(error.constraint ?? '');

/**
 * Makes the operations, the audit actions, the step kinds and, where they are given, the
 * permissions and roles, and whom the kinds of notice tell, equal in the database to these rows,
 * all of it or none, and says what it did. An operation or a kind keeps the release that last
 * changed it. An action is added, gets more detail keys or is retired; anything
 * else is `RowsRefused`, and so is a kind that goes, or changes its
 * side or where its purpose is from, while a step waits.
 * Only the migration login takes this step, and never beside a migration run.
 */
export async function applyRows(
  url: string,
  rows: ReleaseRows,
  release: string,
  { waitForRunMs = 10 * 60_000, ...connection }: ConnectionOptions & { waitForRunMs?: number } = {},
): Promise<Applied> {
  const wanted = checked(rows);
  if (!has(forms.release, release)) throw new TypeError('the release is not the hash of a commit');
  const client = await openClient(url, connection);
  // Whatever ends this before its COMMIT ends the connection, and with it all it wrote.
  try {
    if (!(await isMigrationLogin(client))) throw new NotTheMigrationLogin();
    await waitForOtherRun(client, waitForRunMs);
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE ${owner}`);
    const held = await heldRows(client);
    const access =
      wanted.access === undefined
        ? undefined
        : { wanted: wanted.access, held: await heldAccess(client) };
    const problems = [
      ...unknownCodes(wanted).map(
        ({ name, code }) =>
          `operation ${name}: it asks for ${code}, which is no permission of the list`,
      ),
      ...(access === undefined ? [] : accessProblems(access.wanted, access.held)),
      ...problemsOf(wanted, held),
      ...(await waitingProblems(client, wanted, held)),
    ];
    if (problems.length > 0) throw new RowsRefused(problems.sort());
    const broughtIn = {
      ...(access !== undefined && {
        access: await applyAccess(client, access.wanted, access.held, release),
      }),
      ...(wanted.recipients !== undefined && {
        recipients: await applyRecipients(client, wanted.recipients, release),
      }),
    };

    const actions = ofActions(wanted, held);
    const extended = actions.both.filter(({ row, old }) => keysMissing(row, old).length > 0);
    const retired = actions.both.filter(({ row, old }) => row.retired && !old.retired);
    const touched = [...new Set([...extended, ...retired])].map(({ row }) => row);
    await client.query(
      `INSERT INTO audit.action (code, class, detail_keys, retired)
       SELECT code, class, "detailKeys", retired FROM ${given('code text, class text, "detailKeys" text[], retired boolean')}`,
      [JSON.stringify(actions.added)],
    );
    await client.query(
      `UPDATE audit.action AS held SET detail_keys = given."detailKeys", retired = given.retired
         FROM ${given('code text, "detailKeys" text[], retired boolean')}
        WHERE held.code = given.code`,
      [JSON.stringify(touched)],
    );

    const operations = ofOperations(wanted, held);
    const changed = operations.both
      .filter(({ row, old }) => !isSameOperation(row, old))
      .map(({ row }) => row);
    await client.query('DELETE FROM platform.operation WHERE name = ANY ($1::text[])', [
      operations.gone.map(({ name }) => name),
    ]);
    await client.query(
      `UPDATE platform.operation AS held
          SET permissions = given.permissions, agent_tool_kind = given."agentToolKind",
              proof = given.proof, second_person = given."secondPerson", release = $2
         FROM ${given(operationColumns)}
        WHERE held.name = given.name`,
      [JSON.stringify(changed), release],
    );
    await client.query(
      `INSERT INTO platform.operation (name, permissions, agent_tool_kind, proof, second_person, release)
       SELECT name, permissions, "agentToolKind", proof, "secondPerson", $2 FROM ${given(operationColumns)}`,
      [JSON.stringify(operations.added), release],
    );

    const stepKinds = ofStepKinds(wanted, held);
    const otherKinds = stepKinds.both
      .filter(({ row, old }) => !isSameKind(row, old))
      .map(({ row }) => row);
    await client.query('DELETE FROM queue.step_kind WHERE code = ANY ($1::text[])', [
      stepKinds.gone.map(({ code }) => code),
    ]);
    await client.query(
      `UPDATE queue.step_kind AS held
          SET of = given.of, class = given.class, runtime = given.runtime, role = given.role,
              max_crashes = given."maxCrashes", max_failures = given."maxFailures",
              purpose_from = given."purposeFrom", owner_table = given."ownerTable",
              owner_key = given."ownerKey", release = $2
         FROM ${given(stepKindColumns)}
        WHERE held.code = given.code`,
      [JSON.stringify(otherKinds), release],
    );
    await client.query(
      `INSERT INTO queue.step_kind (code, of, class, runtime, role, max_crashes, max_failures,
                                    purpose_from, owner_table, owner_key, release)
       SELECT code, of, class, runtime, role, "maxCrashes", "maxFailures",
              "purposeFrom", "ownerTable", "ownerKey", $2
         FROM ${given(stepKindColumns)}`,
      [JSON.stringify(stepKinds.added), release],
    );
    await client.query('COMMIT');
    return {
      ...broughtIn,
      actions: {
        added: actions.added.length,
        extended: extended.length,
        retired: retired.length,
        left: actions.both.length - touched.length,
      },
      operations: {
        added: operations.added.length,
        changed: changed.length,
        removed: operations.gone.length,
        left: operations.both.length - changed.length,
      },
      stepKinds: {
        added: stepKinds.added.length,
        changed: otherKinds.length,
        removed: stepKinds.gone.length,
        left: stepKinds.both.length - otherKinds.length,
      },
    };
  } catch (error) {
    if (!holdsItsKind(error)) throw error;
    throw new RowsRefused([
      'step kinds: while this ran, a step was queued of a kind that goes, or changes its side or where its purpose is from: run it again to read which',
    ]);
  } finally {
    await client.end();
  }
}

const operationColumns =
  'name text, permissions text[], "agentToolKind" text, proof text, "secondPerson" text';
const stepKindColumns =
  'code text, of text, class text, runtime text, role text, "maxCrashes" smallint, "maxFailures" smallint, "purposeFrom" text, "ownerTable" text, "ownerKey" text';
/** The rows of the first parameter, under the names that they have here. */
const given = (columns: string): string =>
  `pg_catalog.jsonb_to_recordset($1::jsonb) AS given (${columns})`;

/**
 * Names every way in which the database differs from these rows, sorted, and changes
 * nothing. It reads as the migration login or as a superuser.
 */
export async function rowDifferences(
  url: string,
  rows: ReleaseRows,
  connection: ConnectionOptions = {},
): Promise<Difference[]> {
  const wanted = checked(rows);
  const client = await openClient(url, connection);
  let held: ReleaseRows;
  let apart: Difference[] = [];
  try {
    const { rows: roles } = await client.query(
      "SELECT FROM pg_catalog.pg_roles WHERE rolname = session_user AND (rolsuper OR rolname = 'rcm_migration')",
    );
    if (roles.length === 0) throw new NotTheMigrationLogin();
    // Of one moment: a step that ends in between is seen in every list or in none.
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query(`SET LOCAL ROLE ${owner}`);
    held = await heldRows(client);
    if (wanted.access !== undefined) {
      apart = accessDifferences(wanted.access, await heldAccess(client));
    }
    if (wanted.recipients !== undefined) {
      const { added, gone } = ofRecipients(wanted.recipients, await heldRecipients(client));
      apart.push(
        ...added.map(
          (row) => ({ kind: 'notice recipient missing', name: recipientName(row) }) as const,
        ),
        ...gone.map(
          (row) =>
            ({ kind: 'notice recipient not in the list', name: recipientName(row) }) as const,
        ),
      );
    }
  } finally {
    await client.end();
  }

  const operations = ofOperations(wanted, held);
  const actions = ofActions(wanted, held);
  const stepKinds = ofStepKinds(wanted, held);
  const named = (kind: Difference['kind'], names: string[]): Difference[] =>
    names.sort().map((name) => ({ kind, name }));
  const differs = ({ row, old }: { row: ActionRow; old: ActionRow }): boolean =>
    row.class !== old.class ||
    keysMissing(row, old).length + keysMissing(old, row).length > 0 ||
    (old.retired && !row.retired);
  return [
    ...named(
      'action differs',
      actions.both.filter(differs).map(({ row }) => row.code),
    ),
    ...named(
      'action missing',
      actions.added.map(({ code }) => code),
    ),
    ...named(
      'action not in the list',
      actions.gone.map(({ code }) => code),
    ),
    ...named(
      'action not retired',
      actions.both.filter(({ row, old }) => row.retired && !old.retired).map(({ row }) => row.code),
    ),
    ...named(
      'operation differs',
      operations.both
        .filter(({ row, old }) => !isSameOperation(row, old))
        .map(({ row }) => row.name),
    ),
    ...named(
      'operation missing',
      operations.added.map(({ name }) => name),
    ),
    ...named(
      'operation not in the list',
      operations.gone.map(({ name }) => name),
    ),
    ...named(
      'operation names no permission',
      unknownCodes(wanted).map(({ name, code }) => `${name} ${code}`),
    ),
    ...named(
      'step kind differs',
      stepKinds.both.filter(({ row, old }) => !isSameKind(row, old)).map(({ row }) => row.code),
    ),
    ...named(
      'step kind missing',
      stepKinds.added.map(({ code }) => code),
    ),
    ...named(
      'step kind not in the list',
      stepKinds.gone.map(({ code }) => code),
    ),
    ...apart.sort((one, other) =>
      `${one.kind} ${one.name}` < `${other.kind} ${other.name}` ? -1 : 1,
    ),
  ];
}
