import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import type { Client } from 'pg';
import { renderBootstrap } from '../bootstrap.ts';
import { migrationsFolder } from '../files.ts';
import { migrate } from '../migrate.ts';
import { applyRows, type ReleaseRows, type StepKindRow } from '../release-rows.ts';
import { logins, owners } from '../roles.ts';
import { attempt, connected, inTransaction } from './client.ts';

/** What is asked of the server of a test. */
interface Server {
  createDatabase: () => string;
  sql: (database: string, text: string) => string;
  url: (database: string, role?: string) => string;
}

export const queueOwner = 'rcm_owner_queue';
/** An identifier with a number at its end that a test chooses. */
export const uuid = (n: number): string => `0193a000-0000-7000-8000-${String(n).padStart(12, '0')}`;
/** Firms are 1 and on; a firm's own account and its one job have the identifier of the firm. */
export const firm = (n: number): string => uuid(n);
/** The run of a firm. The run that is of no firm is that of 0. */
export const runOf = (n: number): string => uuid(1000 + n);

const kind = (code: string, more: Partial<StepKindRow> = {}): StepKindRow => ({
  code,
  of: 'firm',
  class: 'bulk',
  runtime: 'node',
  role: 'job_bulk',
  maxCrashes: 5,
  maxFailures: 3,
  purposeFrom: 'job',
  ownerTable: 'sample.page',
  ownerKey: 'page_key',
  ...more,
});
export const release: ReleaseRows = {
  operations: [],
  actions: [
    {
      code: 'setting.change',
      class: 'change',
      detailKeys: ['key', 'version', 'replaced_version', 'weakens'],
      retired: false,
    },
  ],
  stepKinds: [
    kind('sample.kind'),
    kind('sample.other'),
    kind('sample.run_kind', { of: 'platform', role: 'job_platform' }),
  ],
};
export const kinds = ['sample.kind', 'sample.other', 'sample.run_kind'];

/** The one database after a release that the others of a server are copies of. */
const prepared = new WeakMap<Server, { name: Promise<string>; copies: number }>();
async function prepare(server: Server): Promise<string> {
  const database = server.createDatabase();
  server.sql(database, renderBootstrap(owners, logins));
  await migrate({ url: server.url(database, 'rcm_migration'), folder: migrationsFolder });
  await applyRows(server.url(database, 'rcm_migration'), release, 'a1b2c3d');
  return database;
}

/** A database after a release, with so many firms, each with a job and a run. */
export async function madeQueue(server: Server, firms = 2): Promise<string> {
  const first = prepared.get(server) ?? { name: prepare(server), copies: 0 };
  prepared.set(server, first);
  const from = await first.name;
  first.copies += 1;
  const database = `${from}_copy_${String(first.copies)}`;
  // A copy has all but the rights on the database itself: every login may connect to it.
  server.sql('postgres', `CREATE DATABASE ${database} TEMPLATE ${from}`);
  const each = (start: number): string =>
    `(SELECT n, ('0193a000-0000-7000-8000-' || lpad(n::text, 12, '0'))::uuid AS id,
             ('0193a000-0000-7000-8000-' || lpad((1000 + n)::text, 12, '0'))::uuid AS run
        FROM generate_series(${String(start)}, ${String(firms)}) n) AS f`;
  server.sql(
    database,
    `INSERT INTO identity.firm (id, state, restricted_administration, time_zone)
     SELECT id, 'active', false, 'America/New_York' FROM ${each(1)};
     INSERT INTO identity.account (id, firm_id, kind, state) SELECT id, id, 'firm_user', 'active' FROM ${each(1)};
     INSERT INTO identity.job (id, firm_id, started_by, purpose, all_practices, practice_count, practices_resolved, state)
     SELECT id, id, id, 'sample.run', false, 0, false, 'queued' FROM ${each(1)};
     INSERT INTO identity.platform_job (id, purpose, run_key, concerned_firm_id, state, recurring)
     SELECT run, 'metering', sha256(uuid_send(run)), CASE WHEN n > 0 THEN id END, 'queued', false FROM ${each(0)};`,
  );
  return database;
}

interface Step {
  /** The number of its firm; a step of the platform may be of none, which is 0. */
  of: number;
  platform?: boolean;
  /** How many of them, each due one second after the one before. */
  count?: number;
  /** A value of SQL for each column that differs; `n` counts the steps from 1. */
  more?: Record<string, string>;
}

/** Puts ready steps in, due since a day, and returns their identifiers in the order they are due. */
export function put(
  server: Server,
  database: string,
  { of, platform = of === 0, count = 1, more = {} }: Step,
): string[] {
  const row: Record<string, string> = {
    firm_id: of === 0 ? 'NULL' : `'${firm(of)}'`,
    [platform ? 'platform_job_id' : 'job_id']: platform ? `'${runOf(of)}'` : `'${firm(of)}'`,
    class: "'bulk'",
    runtime: "'node'",
    step_kind: platform ? "'sample.run_kind'" : "'sample.kind'",
    subject_kind: "'sample'",
    subject_id: 'uuidv7()',
    priority: '5',
    due_at: "now() - interval '1 day' + n * interval '1 second'",
    crashes: '0',
    failures: '0',
    max_crashes: '5',
    max_failures: '3',
    state: "'ready'",
    ...more,
  };
  return server
    .sql(
      database,
      `INSERT INTO queue.${platform ? 'platform_step' : 'step'} (step_key, ${Object.keys(row).join(', ')})
       SELECT sha256(uuid_send(gen_random_uuid())), ${Object.values(row).join(', ')} FROM generate_series(1, ${String(count)}) n RETURNING id`,
    )
    .split('\n');
}

/** Work as the owner of the queue, whom a superuser becomes here. */
export const asQueue = <T>(url: string, work: (client: Client) => Promise<T>): Promise<T> =>
  connected(url, async (client) => {
    await client.query(`SET ROLE ${queueOwner}`);
    return await work(client);
  });

export interface Taken {
  id: string;
  side: string;
  job: string;
  class: string;
  kind: string;
  token: Buffer;
}
export async function take(
  client: Client,
  {
    of = 'bulk',
    runtime = 'node',
    only = kinds,
    n = 10,
    cap = 100,
  }: { of?: string; runtime?: string; only?: string[]; n?: number; cap?: number } = {},
): Promise<Taken[]> {
  const { rows } = await client.query<Taken>('SELECT * FROM queue.take($1, $2, $3, $4, $5)', [
    of,
    runtime,
    only,
    n,
    cap,
  ]);
  return rows;
}
export async function extend(
  client: Client,
  pairs: { id: string; token: Buffer }[],
): Promise<{ id: string; answer: string }[]> {
  const { rows } = await client.query<{ id: string; answer: string }>(
    'SELECT * FROM queue.extend($1, $2)',
    [pairs.map(({ id }) => id), pairs.map(({ token }) => token)],
  );
  return rows;
}

/** One more job of a firm, by the firm's account, with its practices known: none. */
export const oneMoreJob = (
  server: Server,
  database: string,
  of: number,
  state = 'queued',
): string =>
  server.sql(
    database,
    `INSERT INTO identity.job (firm_id, started_by, purpose, all_practices, practice_count, practices_resolved, state, finished_at, end_cause)
     VALUES ('${firm(of)}', '${firm(of)}', 'sample.run', false, 0, true, '${state}',
             ${['done', 'failed', 'stopped'].includes(state) ? 'now()' : 'NULL'}, ${state === 'stopped' ? "'user_gone'" : 'NULL'})
     RETURNING id`,
  );

/** The login that the kinds above of a firm are registered to. */
export const jobLogin = 'rcm_job_bulk';
/**
 * What the opener of a step answers: the first statement of each transaction of a step. It asks
 * for the login of the session, so the superuser of these tests is that login for the one call.
 */
export async function openStep(
  client: Client,
  { id, token }: { id: string; token: Buffer },
): Promise<string> {
  await client.query(`SET SESSION AUTHORIZATION ${jobLogin}`);
  const { rows } = await client.query<{ answer: string }>(
    'SELECT answer FROM platform.scope_begin_step($1, $2)',
    [id, token],
  );
  await client.query('RESET SESSION AUTHORIZATION');
  return rows[0]?.answer ?? '';
}

/** Rows as they stand, whole, for a comparison of before and after. */
export const rowsOf = (server: Server, database: string, text: string): Record<string, unknown>[] =>
  JSON.parse(
    server.sql(database, `SELECT coalesce(jsonb_agg(r), '[]') FROM (${text}) AS r`),
  ) as Record<string, unknown>[];

/** Until so many sessions of the database wait for another transaction. */
export async function waitingFor(server: Server, database: string, count = 1): Promise<void> {
  await connected(server.url('postgres'), async (client) => {
    const started = Date.now();
    for (;;) {
      const { rows } = await client.query<{ count: number }>(
        `SELECT count(*)::integer AS count FROM pg_stat_activity
          WHERE datname = $1 AND wait_event_type = 'Lock'`,
        [database],
      );
      if (rows[0]?.count === count) return;
      assert.ok(Date.now() - started < 8000, 'nobody waits for the lock');
      await pause(10);
    }
  });
}

/** Whether a row can be locked now by somebody else. */
export const canLock = (
  server: Server,
  database: string,
  table: string,
  id: string,
  clause = 'NO KEY UPDATE',
): Promise<boolean> =>
  connected(server.url(database), (client) =>
    inTransaction(
      client,
      async () =>
        (await attempt(client, `SELECT FROM ${table} WHERE id = '${id}' FOR ${clause} NOWAIT`)) ===
        1,
    ),
  );

/** How often the transaction has read each table and index of the queue and of its jobs. */
export async function readsOf(client: Client): Promise<Record<string, number>> {
  const { rows } = await client.query<{ name: string; count: number }>(
    `SELECT c.relname AS name, pg_stat_get_xact_numscans(c.oid)::integer AS count
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname IN ('queue', 'identity') AND c.relkind IN ('r', 'i')
        AND pg_stat_get_xact_numscans(c.oid) > 0`,
  );
  return Object.fromEntries(rows.map(({ name, count }) => [name, count]));
}

/** One more run of the platform, of the firm with this number or of none, which is 0. */
export const oneMoreRun = (
  server: Server,
  database: string,
  of: number,
  {
    state = 'queued',
    purpose = 'metering',
    recurring = false,
  }: { state?: string; purpose?: string; recurring?: boolean } = {},
): string =>
  server.sql(
    database,
    `INSERT INTO identity.platform_job (purpose, run_key, concerned_firm_id, state, recurring, finished_at)
     VALUES ('${purpose}', sha256(uuid_send(gen_random_uuid())), ${of === 0 ? 'NULL' : `'${firm(of)}'`}, '${state}', ${String(recurring)},
             ${['done', 'failed', 'stopped'].includes(state) ? 'now()' : 'NULL'}) RETURNING id`,
  );

export interface LeasedRun {
  id: string;
  job: string;
  token: Buffer;
}
/**
 * A run of the platform with one step whose lease is out, as a take would leave them. It is
 * of the firm with this number, or of none, which is 0.
 */
export function leasedRun(
  server: Server,
  database: string,
  {
    of = 1,
    purpose = 'metering',
    state = 'queued',
    leaseUntil = "now() + interval '90 seconds'",
  }: { of?: number; purpose?: string; state?: string; leaseUntil?: string } = {},
): LeasedRun {
  const token = randomBytes(32);
  const job = oneMoreRun(server, database, of, { state, purpose });
  const [id = ''] = put(server, database, {
    of,
    platform: true,
    more: {
      platform_job_id: `'${job}'`,
      crashes: '1',
      lease_until: leaseUntil,
      lease_hash: `sha256('\\x${token.toString('hex')}')`,
    },
  });
  return { id, job, token };
}

/** What the opener of a platform step answers, in one row whatever it is. */
export interface RunAnswer {
  answer: string;
  step_id: string | null;
  job_id: string | null;
  kind: string | null;
  subject_kind: string | null;
  subject_id: string | null;
  purpose: string | null;
  firm_id: string | null;
  firm_state: string | null;
  restricted_administration: boolean | null;
}
export async function openRun(
  client: Client,
  { id, token }: { id: string | null; token: Buffer | null },
): Promise<RunAnswer> {
  const { rows } = await client.query<RunAnswer>(
    'SELECT * FROM platform.scope_begin_platform_step($1, $2)',
    [id, token],
  );
  const [row] = rows;
  if (row === undefined || rows.length !== 1) throw new Error('the opener answers in one row');
  return row;
}
