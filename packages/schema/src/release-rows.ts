import type { Client } from 'pg';
import { openClient, type ConnectionOptions } from './connection.ts';
import { isMigrationLogin, NotTheMigrationLogin, waitForOtherRun } from './migrate.ts';

/** An operation, as the catalogue gives it for `platform.operation`. */
export interface OperationRow {
  name: string;
  permissions: string[];
  agentToolKind: string | null;
}

/** An action, as the catalogue gives it for `audit.action`. */
export interface ActionRow {
  code: string;
  class: string;
  detailKeys: string[];
  retired: boolean;
}

/** The whole of both lists. */
export interface ReleaseRows {
  operations: OperationRow[];
  actions: ActionRow[];
}

/** How many rows were written of each kind, and how many were left as they stood. */
export interface Applied {
  /** An action that got new keys and was retired at once counts as both. */
  actions: { added: number; extended: number; retired: number; left: number };
  operations: { added: number; changed: number; removed: number; left: number };
}

export interface Difference {
  kind:
    | 'operation missing'
    | 'operation differs'
    | 'operation not in the list'
    | 'action missing'
    | 'action differs'
    | 'action not in the list'
    | 'action not retired';
  name: string;
}

/** Nothing was written: the rows would change what old events of the audit trail mean. */
export class RowsRefused extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super(['rows refused:', ...problems].join('\n  '));
    this.problems = problems;
  }
}

/** Nothing was sent: the rows are not of the form that the tables take. It quotes none. */
export class WrongList extends TypeError {}

/** The owner of both tables. Only a role that may act as it writes them. */
const owner = 'rcm_owner_tables';
const mostOperations = 5000;
const mostPermissions = 10;

/** The forms that the checks of the two tables hold a row to. */
const forms = {
  name: /^(?=.{1,80}$)(?!.*__)[a-z][a-z0-9_]{0,31}(?:\.[a-z][a-z0-9_]{0,31}){1,3}$/,
  permission: /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/,
  toolKind: /^(?:read|light_change|work_change)$/,
  code: /^[a-z][a-z0-9_.]{0,62}$/,
  class: /^(?:change|view|list|export|other)$/,
  detailKey: /^[a-z][a-z0-9_]{0,62}$/,
  release: /^[0-9a-f]{7,40}$/,
};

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
    throw new WrongList(`the list names an ${what} twice`);
  }
  return rows;
}

function operationOf({
  name,
  permissions: codes,
  agentToolKind,
}: Record<string, unknown>): OperationRow | string {
  if (!has(forms.name, name)) return 'its name is not area.verb of at most 80 characters';
  const permissions = textsOf(forms.permission, codes);
  if (permissions === null || permissions.length > mostPermissions) {
    return `its permissions are not at most ${String(mostPermissions)} codes, each named once`;
  }
  if (agentToolKind !== null && !has(forms.toolKind, agentToolKind)) {
    return 'its agentToolKind is not null, read, light_change or work_change';
  }
  return { name, permissions, agentToolKind };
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

/**
 * The rows as they were given, once each is of the form that the tables take. The catalogue
 * checks its entries itself; this package cannot see where rows came from.
 */
function checked({ operations, actions }: ReleaseRows): ReleaseRows {
  if (Array.isArray(operations) && operations.length > mostOperations) {
    throw new WrongList(`there are more than ${String(mostOperations)} operations`);
  }
  return {
    operations: rowsOf('operation', operations, operationOf, ({ name }) => name),
    actions: rowsOf('action', actions, actionOf, ({ code }) => code),
  };
}

/** Both lists as the database holds them. */
async function heldRows(client: Client): Promise<ReleaseRows> {
  const { rows: operations } = await client.query<OperationRow>(
    'SELECT name, permissions, agent_tool_kind AS "agentToolKind" FROM platform.operation',
  );
  const { rows: actions } = await client.query<ActionRow>(
    'SELECT code, class, detail_keys AS "detailKeys", retired FROM audit.action',
  );
  return { operations, actions };
}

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
const ofOperations = (wanted: ReleaseRows, held: ReleaseRows) =>
  sideBySide(wanted.operations, held.operations, ({ name }) => name);
const ofActions = (wanted: ReleaseRows, held: ReleaseRows) =>
  sideBySide(wanted.actions, held.actions, ({ code }) => code);

const isSameOperation = (one: OperationRow, other: OperationRow): boolean =>
  one.agentToolKind === other.agentToolKind && one.permissions.join() === other.permissions.join();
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
  ].sort();
}

/**
 * Makes the operations and the audit actions of the database equal to these rows, all of it
 * or none, and says what it did. An operation keeps the release that last changed it. An
 * action is added, gets more detail keys or is retired; anything else is `RowsRefused`.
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
    const problems = problemsOf(wanted, held);
    if (problems.length > 0) throw new RowsRefused(problems);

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
          SET permissions = given.permissions, agent_tool_kind = given."agentToolKind", release = $2
         FROM ${given(operationColumns)}
        WHERE held.name = given.name`,
      [JSON.stringify(changed), release],
    );
    await client.query(
      `INSERT INTO platform.operation (name, permissions, agent_tool_kind, release)
       SELECT name, permissions, "agentToolKind", $2 FROM ${given(operationColumns)}`,
      [JSON.stringify(operations.added), release],
    );
    await client.query('COMMIT');
    return {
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
    };
  } finally {
    await client.end();
  }
}

const operationColumns = 'name text, permissions text[], "agentToolKind" text';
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
  try {
    const { rows: roles } = await client.query(
      "SELECT FROM pg_catalog.pg_roles WHERE rolname = session_user AND (rolsuper OR rolname = 'rcm_migration')",
    );
    if (roles.length === 0) throw new NotTheMigrationLogin();
    // Of one moment: a step that ends in between is seen in both lists or in none.
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query(`SET LOCAL ROLE ${owner}`);
    held = await heldRows(client);
  } finally {
    await client.end();
  }

  const operations = ofOperations(wanted, held);
  const actions = ofActions(wanted, held);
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
  ];
}
