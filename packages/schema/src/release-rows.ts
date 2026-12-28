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

/** The whole of the three lists. */
export interface ReleaseRows {
  operations: OperationRow[];
  actions: ActionRow[];
  stepKinds: StepKindRow[];
}

/** How many rows were written of each kind, and how many were left as they stood. */
export interface Applied {
  /** An action that got new keys and was retired at once counts as both. */
  actions: { added: number; extended: number; retired: number; left: number };
  operations: { added: number; changed: number; removed: number; left: number };
  stepKinds: { added: number; changed: number; removed: number; left: number };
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
    | 'step kind not in the list';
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

/** The owner of the three tables. Only a role that may act as it writes them. */
const owner = 'rcm_owner_tables';
/** The one owner that sees the steps of every firm and of none (record 014). */
const queueOwner = 'rcm_owner_queue';
const mostOperations = 5000;
const mostPermissions = 10;
/** How many crashes, or failures, a kind of step may allow. */
const mostTries = 20;

/** The forms that the checks of the three tables hold a row to. */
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
    throw new WrongList(`the list names ${what === 'step kind' ? 'a' : 'an'} ${what} twice`);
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

/**
 * The rows as they were given, once each is of the form that the tables take. The catalogue
 * checks its entries itself; this package cannot see where rows came from.
 */
function checked({ operations, actions, stepKinds }: ReleaseRows): ReleaseRows {
  if (Array.isArray(operations) && operations.length > mostOperations) {
    throw new WrongList(`there are more than ${String(mostOperations)} operations`);
  }
  return {
    operations: rowsOf('operation', operations, operationOf, ({ name }) => name),
    actions: rowsOf('action', actions, actionOf, ({ code }) => code),
    stepKinds: rowsOf('step kind', stepKinds, stepKindOf, ({ code }) => code),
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
 * Makes the operations, the audit actions and the step kinds of the database equal to these
 * rows, all of it or none, and says what it did. An operation or a kind keeps the release
 * that last changed it. An action is added, gets more detail keys or is retired; anything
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
    const problems = [
      ...problemsOf(wanted, held),
      ...(await waitingProblems(client, wanted, held)),
    ];
    if (problems.length > 0) throw new RowsRefused(problems.sort());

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
  try {
    const { rows: roles } = await client.query(
      "SELECT FROM pg_catalog.pg_roles WHERE rolname = session_user AND (rolsuper OR rolname = 'rcm_migration')",
    );
    if (roles.length === 0) throw new NotTheMigrationLogin();
    // Of one moment: a step that ends in between is seen in every list or in none.
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query(`SET LOCAL ROLE ${owner}`);
    held = await heldRows(client);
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
  ];
}
