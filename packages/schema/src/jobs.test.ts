import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { startServer } from '@rcm/test-db';
import type { Client, DatabaseError } from 'pg';
import { renderBootstrap } from './bootstrap.ts';
import { catalogueDifferences } from './check-catalogue.ts';
import { renderDeployment } from './deployment.ts';
import { migrationsFolder, readExceptions } from './files.ts';
import { migrate } from './migrate.ts';
import { logins, owners } from './roles.ts';
import { tables } from './tables.ts';
import { connected, inTransaction } from './test-support/client.ts';
import { beforeTimeZones } from './test-support/samples.ts';

const server = startServer();
after(() => {
  server.stop();
});

const queueOwner = 'rcm_owner_queue';
const six = [
  'identity.job',
  'identity.job_practice',
  'identity.platform_job',
  'queue.step',
  'queue.platform_step',
  'queue.turn',
] as const;
type Name = (typeof six)[number];

const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;
const [firmA, firmB] = [uuid('0a'), uuid('0b')];
const [a1, a2, b1] = [uuid('a1'), uuid('a2'), uuid('b1')];
const [userA, otherA, userB] = [uuid('c1'), uuid('c2'), uuid('c3')];
const [jobA, laterA, jobB] = [uuid('d1'), uuid('d2'), uuid('d3')];
/** The run of a firm, the run of the other one, and one that concerns no firm. */
const [runA, runB, run] = [uuid('e1'), uuid('e2'), uuid('e3')];
const nowhere = uuid('ff');

/** 32 bytes, each the given one, as PostgreSQL reads them. */
const bytes = (one: string, count = 32): string => `\\x${one.repeat(count)}`;
const noon = '2027-01-04T12:00:00Z';
const later = '2027-01-04T13:00:00Z';

const envelope = {
  class: 'normal',
  runtime: 'none',
  step_kind: 'sample.kind',
  subject_kind: 'sample',
  subject_id: uuid('51'),
  step_key: bytes('01'),
  priority: 5,
  due_at: noon,
  crashes: 0,
  failures: 0,
  max_crashes: 5,
  max_failures: 3,
  state: 'ready',
};
/** One right row of each table. */
const right: Record<Name, Record<string, unknown>> = {
  'identity.job': {
    firm_id: firmA,
    started_by: userA,
    purpose: 'sample.run',
    all_practices: false,
    practice_count: 0,
    practices_resolved: false,
    state: 'queued',
  },
  'identity.job_practice': { firm_id: firmA, job_id: jobA, practice_id: a1 },
  'identity.platform_job': {
    purpose: 'metering',
    run_key: bytes('09'),
    state: 'queued',
    recurring: false,
  },
  'queue.step': { ...envelope, firm_id: firmA, job_id: jobA },
  'queue.platform_step': {
    ...envelope,
    step_kind: 'sample.run_kind',
    firm_id: firmA,
    platform_job_id: runA,
  },
  'queue.turn': { class: 'normal', firm_id: firmA, served_at: noon },
};

const insertion = (table: Name, row: object): { text: string; values: unknown[] } => {
  const names = Object.keys(row);
  return {
    text: `INSERT INTO ${table} (${names.join(', ')})
           VALUES (${names.map((_, index) => `$${String(index + 1)}`).join(', ')})`,
    values: Object.values(row),
  };
};

const people = `
INSERT INTO identity.firm (id, state, restricted_administration, time_zone)
VALUES ('${firmA}', 'active', false, 'America/New_York'), ('${firmB}', 'active', false, 'America/New_York');
INSERT INTO identity.practice (id, firm_id, state)
VALUES ('${a1}', '${firmA}', 'active'), ('${a2}', '${firmA}', 'active'), ('${b1}', '${firmB}', 'active');
INSERT INTO identity.account (id, firm_id, kind, state)
VALUES ('${userA}', '${firmA}', 'firm_user', 'active'), ('${otherA}', '${firmA}', 'firm_user', 'active'),
       ('${userB}', '${firmB}', 'firm_user', 'active');`;
const work = `
INSERT INTO identity.job
  (id, firm_id, started_by, purpose, all_practices, practice_count, practices_resolved, state)
VALUES ('${jobA}', '${firmA}', '${userA}', 'sample.run', false, 0, false, 'queued'),
       ('${laterA}', '${firmA}', '${userA}', 'sample.run', false, 0, false, 'queued'),
       ('${jobB}', '${firmB}', '${userB}', 'sample.run', false, 0, false, 'queued');
INSERT INTO identity.platform_job (id, purpose, run_key, concerned_firm_id, state, recurring)
VALUES ('${runA}', 'deletion', '${bytes('0a')}', '${firmA}', 'queued', false),
       ('${runB}', 'deletion', '${bytes('0b')}', '${firmB}', 'queued', false),
       ('${run}', 'metering', '${bytes('0c')}', NULL, 'queued', true);
INSERT INTO queue.step_kind (code, of, class, runtime, role, max_crashes, max_failures,
                             purpose_from, owner_table, owner_key, release)
VALUES ('sample.kind', 'firm', 'normal', 'none', 'job_normal', 5, 3, 'job', 'sample.page', 'page_key', 'a1b2c3d'),
       ('sample.own_kind', 'firm', 'normal', 'none', 'job_normal', 5, 3, 'step', 'sample.page', 'page_key', 'a1b2c3d'),
       ('sample.run_kind', 'platform', 'normal', 'none', 'job_platform', 5, 3, 'job', 'sample.page', 'page_key', 'a1b2c3d');`;

async function made(): Promise<string> {
  const database = server.createDatabase();
  server.sql(database, renderBootstrap(owners, logins));
  await migrate({ url: server.url(database, 'rcm_migration'), folder: migrationsFolder });
  server.sql(database, `${people}\n${work}`);
  return database;
}

let shared: string;
before(async () => {
  shared = await made();
});

/** The rows a statement reached, or its refusal: the code and which rule or column it names. */
type Told = (
  statement: string | { text: string; values: unknown[] },
  ...values: unknown[]
) => Promise<number | string>;
const teller =
  (client: Client): Told =>
  async (statement, ...values) => {
    await client.query('SAVEPOINT told');
    try {
      const { rowCount } = await client.query(
        typeof statement === 'string' ? { text: statement, values } : statement,
      );
      await client.query('RELEASE told');
      return rowCount ?? 0;
    } catch (error) {
      await client.query('ROLLBACK TO told');
      const { code = 'no code', constraint, column } = error as DatabaseError;
      return [code, constraint ?? column].filter((part) => part !== undefined).join(' ');
    }
  };

/** Work as the owner of the queue, through the migration login: the one that can become it. */
const asQueue = <T>(database: string, work: (client: Client) => Promise<T>): Promise<T> =>
  connected(server.url(database, 'rcm_migration'), async (client) => {
    await client.query(`SET ROLE ${queueOwner}`);
    return await work(client);
  });
/** The same in one transaction that is undone. */
const tried = (work: (told: Told, client: Client) => Promise<void>): Promise<void> =>
  asQueue(shared, (client) => inTransaction(client, () => work(teller(client), client)));

/** And as a superuser, whom no trigger refuses: what then refuses is a check or a reference. */
const triedPastTriggers: typeof tried = (work) =>
  connected(server.url(shared), (client) =>
    inTransaction(client, () => work(teller(client), client)),
  );

const neverChanged = '23001';
const notPermitted = '42501';

test('jobs: the migration goes on an empty database and on one of the release before [ADR-041]', async () => {
  const ofThis = '20261228010000_job_and_queue.sql';
  const names = readdirSync(migrationsFolder);
  assert.ok(names.includes(ofThis));
  assert.deepEqual(await catalogueDifferences(server.url(shared)), []);

  const folder = mkdtempSync(join(tmpdir(), 'jobs-'));
  try {
    for (const name of names.filter((one) => one < ofThis)) {
      if (name.endsWith('.sql')) copyFileSync(join(migrationsFolder, name), join(folder, name));
    }
    writeFileSync(
      join(folder, 'exceptions.json'),
      JSON.stringify(readExceptions(migrationsFolder).filter(({ file }) => file < ofThis)),
    );
    const database = server.createDatabase();
    const withoutTheQueue = owners.filter(({ name }) => name !== queueOwner);
    assert.equal(withoutTheQueue.length, 8);
    server.sql(database, renderBootstrap(withoutTheQueue, logins));
    const url = server.url(database, 'rcm_migration');
    const earlier = tables.filter(({ name }) => !(six as readonly string[]).includes(name));
    await migrate({ url, folder, tables: earlier });
    server.sql(database, beforeTimeZones(people));
    // The release: the roles first, then what is new.
    server.sql(database, renderBootstrap(owners, logins));
    await migrate({ url, folder: migrationsFolder });
    assert.deepEqual(await catalogueDifferences(server.url(database)), []);
    server.sql(database, work);
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test('jobs: no login reads or writes any of the six, by a query or in the catalogue [ADR-014, SR-P2-021]', async () => {
  assert.deepEqual(
    logins.map(({ name }) => name),
    [
      'rcm_migration',
      'rcm_application',
      'rcm_resolve',
      'rcm_sign_in',
      'rcm_emergency',
      'rcm_queue',
      'rcm_job_interactive',
      'rcm_job_normal',
      'rcm_job_bulk',
    ],
  );
  for (const { name: login } of logins) {
    await connected(server.url(shared, login), async (client) => {
      await client.query('SET default_transaction_read_only = off');
      await inTransaction(client, async () => {
        const told = teller(client);
        for (const table of six) {
          const column = Object.keys(right[table])[0] ?? '';
          for (const statement of [
            `SELECT FROM ${table}`,
            `INSERT INTO ${table} DEFAULT VALUES`,
            `UPDATE ${table} SET ${column} = ${column}`,
            `DELETE FROM ${table}`,
            `TRUNCATE ${table}`,
          ]) {
            assert.equal(await told(statement), notPermitted, `${login}: ${statement}`);
          }
        }
      });
    });
  }
  // Who holds what, a right on one column and one of PUBLIC among them, with its owner left out.
  const list = six.map((name) => `'${name}'::regclass`).join(', ');
  const held = server.sql(
    shared,
    `SELECT DISTINCT c.oid::regclass || ' ' || coalesce(g.rolname, 'PUBLIC') || ' ' || a.privilege_type
       FROM pg_class c
      CROSS JOIN LATERAL (
            SELECT * FROM aclexplode(c.relacl)
            UNION ALL
            SELECT x.* FROM pg_attribute t, aclexplode(t.attacl) x WHERE t.attrelid = c.oid) a
       LEFT JOIN pg_roles g ON g.oid = a.grantee
      WHERE c.oid IN (${list}) AND a.grantee <> c.relowner ORDER BY 1`,
  );
  assert.deepEqual(
    held.split('\n').sort(),
    [
      ...six.flatMap((table) =>
        ['SELECT', 'INSERT', 'UPDATE', 'DELETE'].map((one) => `${table} ${queueOwner} ${one}`),
      ),
      'identity.job rcm_owner_audit SELECT',
      'identity.job rcm_owner_scope SELECT',
      'identity.job_practice rcm_owner_scope SELECT',
      'identity.platform_job rcm_owner_scope SELECT',
      'queue.platform_step rcm_owner_scope SELECT',
      'queue.step rcm_owner_scope SELECT',
    ].sort(),
  );
  // No view stands on them, nothing that is made later comes with a right on it, and in the
  // schema of the queue the application finds functions, and nobody makes anything.
  assert.equal(
    server.sql(
      shared,
      `SELECT count(*) FROM pg_depend d JOIN pg_rewrite r ON r.oid = d.objid
        WHERE d.classid = 'pg_rewrite'::regclass AND d.refobjid IN (${list})`,
    ),
    '0',
  );
  assert.equal(
    server.sql(shared, "SELECT count(*) FROM pg_default_acl WHERE defaclobjtype <> 'f'"),
    '0',
  );
  assert.equal(
    server.sql(
      shared,
      `SELECT string_agg(a.grantee::regrole || ' ' || a.privilege_type, ', ' ORDER BY a.grantee::regrole::text)
         FROM pg_namespace n, aclexplode(n.nspacl) a
        WHERE n.nspname = 'queue' AND a.grantee <> n.nspowner`,
    ),
    [
      'rcm_application',
      'rcm_job_bulk',
      'rcm_job_interactive',
      'rcm_job_normal',
      queueOwner,
      'rcm_owner_scope',
      'rcm_queue',
    ]
      .map((name) => `${name} USAGE`)
      .join(', '),
  );
});

test('jobs: the owner of the queue cannot log in, is in no role, and only the migration login becomes it [ADR-003]', async () => {
  await assert.rejects(
    connected(server.url(shared, queueOwner), () => Promise.resolve()),
    { code: '28000' },
  );
  assert.equal(
    server.sql(
      shared,
      `SELECT member::regrole || ' in ' || roleid::regrole, admin_option, inherit_option, set_option
         FROM pg_auth_members WHERE '${queueOwner}'::regrole IN (member, roleid)`,
    ),
    `rcm_migration in ${queueOwner}|f|f|t`,
  );
  // It sees every firm: what its functions ask for is the wall (record 002).
  await tried(async (told) => {
    assert.equal(await told('SELECT FROM identity.job'), 3);
    assert.equal(await told('SELECT FROM identity.platform_job'), 3);
    // And the rest of a firm is closed to it.
    assert.equal(await told('SELECT FROM identity.account'), notPermitted);
    assert.equal(await told('SELECT FROM platform.scope_key'), notPermitted);
    for (const table of six) assert.equal(await told(`TRUNCATE ${table}`), notPermitted, table);
  });
});

test('jobs: the login files of the deployment do not know the owner of the queue [ADR-003]', () => {
  const product = { name: 'rcm', logins, release: { map: 'release', user: 'rcm_release' } };
  for (const [name, text] of Object.entries(renderDeployment([product]))) {
    assert.doesNotMatch(text, /owner/, name);
  }
});

/** Each wrong row: what differs from the right one, and the answer. */
type Cases = [object, number | string][];
async function taken(table: Name, cases: Cases, asWhom = tried): Promise<void> {
  await asWhom(async (told, client) => {
    for (const [more, answer] of cases) {
      assert.equal(
        await told(insertion(table, { ...right[table], ...more })),
        answer,
        `${table} ${JSON.stringify(more)}`,
      );
      // Each case stands alone.
      await client.query('ROLLBACK; BEGIN');
    }
  });
}
const missing = (table: Name, optional: string[] = []): Cases =>
  Object.keys(right[table])
    .filter((column) => !optional.includes(column))
    .map((column) => [{ [column]: null }, `23502 ${column}`]);
/** An instant that means nothing: without an end, or of another age. */
const zero = '00000000-0000-0000-0000-000000000000';
const strange = ['infinity', '-infinity', '1999-12-31T23:59:59Z', '2100-01-01T00:00:00Z'];
const allowed = ['2000-01-01T00:00:00Z', '2099-12-31T23:59:59Z'];

/** What both kinds of job hold of their end. */
const ends = (table: string): Cases => [
  ...['queued', 'running'].flatMap((state): Cases => [
    [{ state }, 1],
    [{ state, finished_at: noon }, `23514 ${table}_finished`],
  ]),
  ...['done', 'failed'].flatMap((state): Cases => [
    [{ state }, `23514 ${table}_finished`],
    [{ state, finished_at: noon }, 1],
  ]),
  [{ state: 'ended' }, `23514 ${table}_state`],
  ...strange.map((at): [object, string] => [{ created_at: at }, `23514 ${table}_created_at`]),
  ...allowed.map((at): [object, number] => [{ created_at: at }, 1]),
  ...strange.map((at): [object, string] => [
    { state: 'done', finished_at: at },
    `23514 ${table}_finished_at`,
  ]),
  ...allowed.map((at): [object, number] => [{ state: 'done', finished_at: at }, 1]),
  [{ step: '' }, `23514 ${table}_step`],
  [{ step: 'é'.repeat(80) }, 1],
  [{ step: 'é'.repeat(81) }, `23514 ${table}_step`],
];

test('jobs: a job takes a right row and no other [FR-P2-067, SR-P2-012]', async () => {
  const longest = `${'a'.repeat(32)}.${'b'.repeat(20)}.${'c'.repeat(9)}`;
  assert.equal(longest.length, 63);
  await taken(
    'identity.job',
    [
      [{}, 1],
      ...missing('identity.job'),
      [{ firm_id: nowhere }, '23503 job_firm_id_fkey'],
      // A colleague, nobody, and a person of another firm.
      [{ started_by: otherA }, 1],
      [{ started_by: nowhere }, '23503 job_started_by'],
      [{ started_by: userB }, '23503 job_started_by'],
      // Of the form of an operation's name. That the operation exists is asked when a job is
      // opened: a job lives longer than an operation may.
      [{ purpose: 'area.sub_area.verb.more' }, 1],
      [{ purpose: longest }, 1],
      ...[
        `${longest}c`,
        '',
        'sample',
        'Sample.run',
        'sample.run\n',
        'sample..run',
        'sample.run__now',
        'a.b.c.d.e',
        `a.${'b'.repeat(33)}`,
        'sample.1run',
      ].map((purpose): [object, string] => [{ purpose }, '23514 job_purpose']),
      [{ practice_count: -1 }, '23514 job_practice_count'],
      [{ practice_count: 100_000 }, 1],
      [{ practice_count: 100_001 }, '23514 job_practice_count'],
      ...ends('job'),
      [{ progress: '{"done": 1, "to_do": 2}' }, 1],
      [{ progress: '[1]' }, '23514 job_progress'],
      [{ progress: '"text"' }, '23514 job_progress'],
      [{ progress: 'null' }, '23514 job_progress'],
      // Counts by kind, or of what is done and to do of a kind, and no word of anything.
      [{ progress: '{}' }, 1],
      [{ progress: '{"done": 3}' }, 1],
      [{ progress: '{"claims": {"done": 3, "to_do": 7}}' }, 1],
      [{ progress: '{"claims": {"done": 3}, "lines": 12}' }, 1],
      [{ progress: '{"claims": {}}' }, 1],
      [{ progress: `{"${'a'.repeat(63)}": {"b_2": 3, "${'c'.repeat(63)}": 7}}` }, 1],
      ...[
        '{"note": "some words"}',
        '{"done": 3, "note": "some words"}',
        '{"done": true}',
        '{"done": null}',
        '{"done": [1]}',
        '{"done": ["some words"]}',
        '{"done": []}',
        '{"claims": {"note": "some words"}}',
        '{"claims": {"done": 3, "note": "some words"}}',
        '{"claims": {"done": false}}',
        '{"claims": {"done": null}}',
        '{"claims": {"done": [1]}}',
        '{"claims": {"lines": {"done": 3}}}',
        '{"claims": {"lines": {}}}',
        // A kind is named by a code: its name is no place for words either.
        '{"some words": 1}',
        '{"done": 3, "some words": 1}',
        '{"Done": 1}',
        '{"done\\n": 1}',
        '{"1st": 1}',
        '{"": 1}',
        `{"${'a'.repeat(64)}": 1}`,
        '{"some words": {"done": 3}}',
        '{"some words": {}}',
        '{"claims": {"Done": 3}}',
        '{"claims": {"done": 3, "some words": 1}}',
        '{"claims": {"done\\n": 3}}',
        `{"claims": {"${'a'.repeat(64)}": 3}}`,
        '7',
        'true',
        '[]',
        '[{"done": 3}]',
      ].map((progress): [object, string] => [{ progress }, '23514 job_progress']),
      // As PostgreSQL prints it: {"a": …} is seven bytes and the number.
      [{ progress: `{"a": ${'1'.repeat(3993)}}` }, 1],
      [{ progress: `{"a": ${'1'.repeat(3994)}}` }, '23514 job_progress'],
      // A cause belongs to a job that was stopped, and such a job has one.
      ...['user_gone', 'right_gone', 'practice_archived', 'import_reversed', 'firm_closed'].map(
        (end_cause): [object, number] => [{ state: 'stopped', finished_at: noon, end_cause }, 1],
      ),
      [{ state: 'stopped', end_cause: 'user_gone' }, '23514 job_finished'],
      [{ state: 'stopped', finished_at: noon }, '23514 job_end_cause_of_stopped'],
      [
        { state: 'failed', finished_at: noon, end_cause: 'user_gone' },
        '23514 job_end_cause_of_stopped',
      ],
      [{ end_cause: 'user_gone' }, '23514 job_end_cause_of_stopped'],
      [{ state: 'stopped', finished_at: noon, end_cause: 'tired' }, '23514 job_end_cause'],
      [{ takes_over_id: jobA }, 1],
      [{ takes_over_id: jobB }, '23503 job_takes_over'],
      [{ takes_over_id: nowhere }, '23503 job_takes_over'],
      [{ id: nowhere, takes_over_id: nowhere }, '23514 job_takes_over_itself'],
      [{ id: jobA }, '23505 job_pkey'],
    ],
    triedPastTriggers,
  );
});

test('jobs: a job begins queued, with practices that are not known yet [SR-P2-038]', async () => {
  await taken('identity.job', [
    [{}, 1],
    [{ all_practices: true, takes_over_id: jobA }, 1],
    [{ practices_resolved: true }, neverChanged],
    [{ practices_resolved: true, practice_count: 5 }, neverChanged],
    [{ practice_count: 1 }, neverChanged],
    [{ state: 'running' }, neverChanged],
    ...['done', 'failed'].map((state): [object, string] => [
      { state, finished_at: noon },
      neverChanged,
    ]),
    [{ state: 'stopped', finished_at: noon, end_cause: 'user_gone' }, neverChanged],
  ]);
  // Opened, its practices, and then they are known.
  await tried(async (told) => {
    const id = uuid('d8');
    const change = changer(told, 'identity.job', id);
    assert.equal(await told(insertion('identity.job', { ...right['identity.job'], id })), 1);
    for (const practice_id of [a1, a2]) {
      assert.equal(
        await told(insertion('identity.job_practice', { firm_id: firmA, job_id: id, practice_id })),
        1,
      );
    }
    assert.equal(await change({ practice_count: 2, practices_resolved: true }), 1);
    assert.equal(await change({ state: 'running' }), 1);
  });
});

test('jobs: a practice of a job is of the firm of the job [SR-P2-012]', async () => {
  await taken('identity.job_practice', [
    [{}, 1],
    ...missing('identity.job_practice'),
    [{ practice_id: b1 }, '23503 job_practice_practice'],
    [{ practice_id: nowhere }, '23503 job_practice_practice'],
    [{ job_id: jobB }, '23503 job_practice_job'],
    [{ job_id: nowhere }, '23503 job_practice_job'],
    [{ firm_id: firmB, practice_id: b1 }, '23503 job_practice_job'],
  ]);
  await tried(async (told) => {
    const row = insertion('identity.job_practice', right['identity.job_practice']);
    assert.equal(await told(row), 1);
    assert.equal(await told(row), '23505 job_practice_pkey');
  });
});

/** The runs of data file 01, 2.40. */
const twelve = [
  'find_due_jobs',
  'audit_sealing',
  'identity_expiry',
  'notices_and_timers',
  'module_expiries',
  'summaries_and_money_check',
  'count_affected_claims',
  'deletion',
  'reapply_deletions',
  'rescan_files',
  'metering',
  'health_check',
];

test('jobs: a platform job is one of twelve runs, and a run is there once [FR-P2-070, SR-P2-037]', async () => {
  await taken('identity.platform_job', [
    ...missing('identity.platform_job'),
    ...twelve.map((purpose): [object, number] => [{ purpose }, 1]),
    [{ purpose: 'sample.run' }, '23514 platform_job_purpose'],
    [{ purpose: '' }, '23514 platform_job_purpose'],
    [{ run_key: bytes('09', 31) }, '23514 platform_job_run_key'],
    [{ run_key: bytes('09', 33) }, '23514 platform_job_run_key'],
    // The key of the run of a firm, whichever firm the new one concerns.
    [{ run_key: bytes('0a') }, '23505 platform_job_run_key_key'],
    [{ run_key: bytes('0a'), concerned_firm_id: firmB }, '23505 platform_job_run_key_key'],
    [{ concerned_firm_id: firmB }, 1],
    [{ concerned_firm_id: nowhere }, '23503 platform_job_concerned_firm_id_fkey'],
    // The zeros stand for "no firm" where a step refers to its job.
    [{ concerned_firm_id: zero }, '23514 platform_job_concerned_firm'],
    ...ends('platform_job'),
    [{ state: 'stopped', finished_at: noon }, 1],
    [{ state: 'stopped' }, '23514 platform_job_finished'],
  ]);
});

const failedOnce = { state: 'failed', failed_code: 'failures_used_up', failed_at: noon };

/** What an envelope holds, of a firm's job and of a platform job alike. */
const envelopes = (table: 'step' | 'platform_step'): Cases => [
  [{}, 1],
  ...missing(`queue.${table}`, ['firm_id']),
  ...['interactive', 'normal', 'bulk', 'import', 'reading'].map((one): [object, number] => [
    { class: one },
    1,
  ]),
  [{ class: 'urgent' }, `23514 ${table}_class`],
  [{ runtime: 'none' }, 1],
  [{ runtime: 'node' }, 1],
  [{ runtime: 'python' }, 1],
  [{ runtime: 'ruby' }, `23514 ${table}_runtime`],
  // A failed step is kept when its kind is gone; a waiting one has a kind of its side.
  [{ step_kind: 'other.kind' }, `23503 ${table}_waits_for_kind`],
  ...['step_kind', 'subject_kind'].flatMap((column): Cases => [
    [{ ...failedOnce, [column]: 'a' }, 1],
    [{ ...failedOnce, [column]: `a${'_.9'.repeat(20)}zz` }, 1],
    ...[`a${'z'.repeat(63)}`, '', 'Kind', '1kind', 'a kind', 'kind\n'].map(
      (text): [object, string] => [{ [column]: text }, `23514 ${table}_${column}`],
    ),
  ]),
  [{ step_key: bytes('01', 31) }, `23514 ${table}_step_key`],
  [{ step_key: bytes('01', 33) }, `23514 ${table}_step_key`],
  [{ priority: 0 }, 1],
  [{ priority: 9 }, 1],
  [{ priority: -1 }, `23514 ${table}_priority`],
  [{ priority: 10 }, `23514 ${table}_priority`],
  ...['due_at', 'enqueued_at'].flatMap((column): Cases => [
    ...strange.map((at): [object, string] => [{ [column]: at }, `23514 ${table}_${column}`]),
    ...allowed.map((at): [object, number] => [{ [column]: at }, 1]),
  ]),
  ...['crashes', 'failures'].flatMap((column): Cases => [
    [{ [column]: 2, [`max_${column}`]: 2 }, 1],
    [{ [column]: 3, [`max_${column}`]: 2 }, `23514 ${table}_${column}`],
    [{ [column]: -1 }, `23514 ${table}_${column}`],
    [{ [`max_${column}`]: 1 }, 1],
    [{ [`max_${column}`]: 20 }, 1],
    [{ [`max_${column}`]: 0 }, `23514 ${table}_max_${column}`],
    [{ [`max_${column}`]: 21 }, `23514 ${table}_max_${column}`],
  ]),
  // A lease is its end and the hash of its token, or it is none.
  [{ lease_until: noon, lease_hash: bytes('02') }, 1],
  [{ lease_until: noon }, `23514 ${table}_lease`],
  [{ lease_hash: bytes('02') }, `23514 ${table}_lease`],
  [{ lease_until: noon, lease_hash: bytes('02', 31) }, `23514 ${table}_lease_hash`],
  [{ lease_until: noon, lease_hash: bytes('02', 33) }, `23514 ${table}_lease_hash`],
  ...strange.map((at): [object, string] => [
    { lease_until: at, lease_hash: bytes('02') },
    `23514 ${table}_lease_until`,
  ]),
  // A failed one says why and since when, and a waiting one says neither.
  [{ state: 'failed', failed_code: 'failures_used_up', failed_at: noon }, 1],
  [{ state: 'failed', failed_at: noon }, `23514 ${table}_failed_with_code`],
  [{ state: 'failed', failed_code: 'failures_used_up' }, `23514 ${table}_failed_with_instant`],
  [{ failed_code: 'failures_used_up' }, `23514 ${table}_failed_with_code`],
  [{ failed_at: noon }, `23514 ${table}_failed_with_instant`],
  // And it is in nobody's hands.
  [
    {
      state: 'failed',
      failed_code: 'failures_used_up',
      failed_at: noon,
      lease_until: noon,
      lease_hash: bytes('02'),
    },
    `23514 ${table}_failed_without_lease`,
  ],
  [{ state: 'done' }, `23514 ${table}_state`],
  ...['No_answer', 'no answer', '', `a${'b'.repeat(63)}`, 'no.answer'].map(
    (failed_code): [object, string] => [
      { state: 'failed', failed_code, failed_at: noon },
      `23514 ${table}_failed_code`,
    ],
  ),
  ...strange.map((at): [object, string] => [
    { state: 'failed', failed_code: 'failures_used_up', failed_at: at },
    `23514 ${table}_failed_at`,
  ]),
];

test('jobs: the list of the platform runs is these twelve and no thirteenth [FR-P2-070]', () => {
  const definition = server.sql(
    shared,
    `SELECT pg_get_constraintdef(oid) FROM pg_constraint
      WHERE conrelid = 'identity.platform_job'::regclass AND conname = 'platform_job_purpose'`,
  );
  assert.equal(
    definition,
    `CHECK ((purpose = ANY (ARRAY[${twelve.map((one) => `'${one}'::text`).join(', ')}])))`,
  );
});

test('queue: a step takes a right row and no other, and is of the firm of its job [ADR-014, SR-P2-012]', async () => {
  await taken('queue.step', [
    ...envelopes('step'),
    [{ firm_id: null }, '23502 firm_id'],
    [{ firm_id: nowhere }, '23503 step_firm_id_fkey'],
    [{ job_id: jobB }, '23503 step_job'],
    [{ firm_id: firmB }, '23503 step_job'],
    [{ firm_id: firmB, job_id: jobB }, 1],
    [{ job_id: nowhere }, '23503 step_job'],
    [{ job_id: runA }, '23503 step_job'],
    // A step names a purpose where its kind says so, and nowhere else.
    [{ step_kind: 'sample.own_kind', purpose: 'sample.other' }, 1],
    [{ step_kind: 'sample.own_kind' }, '23503 step_waits_for_kind'],
    [{ purpose: 'sample.other' }, '23503 step_waits_for_kind'],
    [{ purpose: 'other' }, '23514 step_purpose'],
    [{ purpose: 'sample.other__run' }, '23514 step_purpose'],
    [{ purpose: 'sample.other\n' }, '23514 step_purpose'],
    [{ purpose: `a.${'b'.repeat(30)}.${'c'.repeat(30)}.${'d'.repeat(17)}` }, '23514 step_purpose'],
  ]);
  await tried(async (told) => {
    const add = (more: object): Promise<number | string> =>
      told(insertion('queue.step', { ...right['queue.step'], ...more }));
    assert.equal(await add({}), 1);
    assert.equal(await add({}), '23505 step_key_of_job');
    assert.equal(await add({ class: 'bulk', due_at: later }), '23505 step_key_of_job');
    assert.equal(await add({ step_key: bytes('02') }), 1);
    // The same key under another job of the firm, and in another firm.
    assert.equal(await add({ job_id: laterA }), 1);
    assert.equal(await add({ firm_id: firmB, job_id: jobB }), 1);
  });
});

test('queue: a platform step is of the firm its job concerns, and of none where that has none [ADR-014, SR-P2-037]', async () => {
  const ofNone = { firm_id: null, platform_job_id: run };
  await taken('queue.platform_step', [
    ...envelopes('platform_step'),
    [ofNone, 1],
    [{ firm_id: firmB, platform_job_id: runB }, 1],
    // A firm under a job without one, another firm than the job's, and none under a job of a firm.
    [{ platform_job_id: run }, '23503 platform_step_job'],
    [{ firm_id: firmB }, '23503 platform_step_job'],
    [{ firm_id: null }, '23503 platform_step_job'],
    [{ platform_job_id: nowhere }, '23503 platform_step_job'],
    [{ platform_job_id: jobA }, '23503 platform_step_job'],
    [{ firm_id: nowhere }, '23503 platform_step_firm_id_fkey'],
    [{ firm_id: zero }, '23514 platform_step_firm'],
    [{ firm_id: zero, platform_job_id: run }, '23514 platform_step_firm'],
  ]);
  await tried(async (told) => {
    const add = (more: object): Promise<number | string> =>
      told(insertion('queue.platform_step', { ...right['queue.platform_step'], ...more }));
    const again = '23505 platform_step_key_of_job';
    assert.equal(await add({}), 1);
    assert.equal(await add({}), again);
    assert.equal(await add(ofNone), 1);
    assert.equal(await add(ofNone), again);
    assert.equal(await add({ ...ofNone, step_key: bytes('02') }), 1);
    assert.equal(await add({ firm_id: firmB, platform_job_id: runB }), 1);
  });
});

test('queue: a turn is one row for each class and firm [ADR-014]', async () => {
  await taken('queue.turn', [
    ...missing('queue.turn', ['firm_id']),
    [{ class: 'urgent' }, '23514 turn_class'],
    [{ firm_id: nowhere }, '23503 turn_firm_id_fkey'],
    ...strange.map((at): [object, string] => [{ served_at: at }, '23514 turn_served_at']),
  ]);
  await tried(async (told) => {
    assert.equal(await told(insertion('queue.turn', right['queue.turn'])), 1);
    assert.equal(await told(insertion('queue.turn', right['queue.turn'])), '23505 turn_party');
    for (const more of [{ class: 'bulk' }, { firm_id: firmB }]) {
      assert.equal(await told(insertion('queue.turn', { ...right['queue.turn'], ...more })), 1);
    }
    assert.equal(await told('UPDATE queue.turn SET served_at = $1', later), 3);
  });
});

/** Changes one row by the given columns, in a transaction that is undone. */
const changer =
  (told: Told, table: Name, id: string) =>
  (change: Record<string, unknown>): Promise<number | string> => {
    const names = Object.keys(change);
    return told(
      `UPDATE ${table} SET ${names.map((name, index) => `${name} = $${String(index + 2)}`).join(', ')}
        WHERE id = $1`,
      id,
      ...Object.values(change),
    );
  };
/** The columns of a table that its triggers must keep, as the database lists them. */
const columnsOf = (table: Name): string[] =>
  server
    .sql(
      shared,
      `SELECT attname FROM pg_attribute
        WHERE attrelid = '${table}'::regclass AND attnum > 0 AND attgenerated = '' ORDER BY attnum`,
    )
    .split('\n');

const states = ['queued', 'running', 'done', 'failed', 'stopped'];
/** Whether a job may go from one state to the other. */
const goes: Record<string, string[]> = {
  queued: ['queued', 'running', 'done', 'failed', 'stopped'],
  running: ['running', 'done', 'failed', 'stopped'],
  done: [],
  failed: [],
  stopped: [],
};
const isFinished = (state: string): boolean => (goes[state] ?? []).length === 0;

test('jobs: the firm, the starter, the purpose and the practices of a job never change [SR-P2-038]', async () => {
  const other: Record<string, unknown> = {
    id: nowhere,
    firm_id: firmB,
    started_by: otherA,
    purpose: 'sample.other',
    all_practices: true,
    takes_over_id: laterA,
    created_at: noon,
  };
  const free = {
    practice_count: 2,
    practices_resolved: true,
    step: 'reading',
    progress: '{"done": 1}',
    state: 'stopped',
    end_cause: 'user_gone',
    finished_at: noon,
  };
  assert.deepEqual(
    [...Object.keys(other), ...Object.keys(free)].sort(),
    columnsOf('identity.job').sort(),
  );
  await tried(async (told) => {
    const change = changer(told, 'identity.job', jobA);
    for (const [column, value] of Object.entries(other)) {
      assert.equal(await change({ [column]: value }), neverChanged, column);
      // Beside a change that is allowed too.
      assert.equal(await change({ [column]: value, step: 'x' }), neverChanged, column);
    }
    // To another firm with a person of that firm: no reference is broken, and it is refused.
    assert.equal(await change({ firm_id: firmB, started_by: userB }), neverChanged);
    // A value put back in place is no change.
    assert.equal(await change({ purpose: 'sample.run', state: 'queued' }), 1);

    // The practices become known once, with their number.
    const add = (practice_id: string): Promise<number | string> =>
      told(insertion('identity.job_practice', { ...right['identity.job_practice'], practice_id }));
    assert.equal(await change({ practice_count: 1 }), neverChanged);
    assert.equal(await add(a1), 1);
    assert.equal(await add(a2), 1);
    // The number is that of the rows, neither less nor more.
    for (const practice_count of [0, 1, 3]) {
      assert.equal(await change({ practice_count, practices_resolved: true }), neverChanged);
    }
    assert.equal(await change({ practices_resolved: true }), neverChanged);
    assert.equal(await change({ practice_count: 2, practices_resolved: true }), 1);
    assert.equal(await change({ practice_count: 3 }), neverChanged);
    assert.equal(await change({ practices_resolved: false }), neverChanged);
    assert.equal(await change({ practice_count: 3, practices_resolved: true }), neverChanged);

    assert.equal(await change({ step: 'reading', progress: '{"done": 1}' }), 1);
    assert.equal(await change({ step: null, progress: null, state: 'running' }), 1);
    assert.equal(await change({ state: 'stopped', end_cause: 'user_gone', finished_at: noon }), 1);

    // No practice of a job is exchanged for another.
    for (const statement of [
      `UPDATE identity.job_practice SET practice_id = '${a2}'`,
      `UPDATE identity.job_practice SET job_id = '${laterA}'`,
      `UPDATE identity.job_practice SET firm_id = '${firmB}'`,
      'UPDATE identity.job_practice SET practice_id = practice_id',
    ]) {
      assert.equal(await told(statement), neverChanged, statement);
    }
  });
});

test('jobs: a job is never widened: no practice is added once they are known, or after its end [SR-P2-038]', async () => {
  const practice = (more: object = {}): { text: string; values: unknown[] } =>
    insertion('identity.job_practice', { ...right['identity.job_practice'], ...more });
  // Known, and the job runs: one is taken away, and another does not come in its place.
  await tried(async (told, client) => {
    const change = changer(told, 'identity.job', jobA);
    await client.query(practice());
    assert.equal(
      await change({ practice_count: 1, practices_resolved: true, state: 'running' }),
      1,
    );
    assert.equal(await told(practice({ practice_id: a2 })), neverChanged);
    assert.equal(await told('DELETE FROM identity.job_practice'), 1);
    assert.equal(await told(practice({ practice_id: a2 })), neverChanged);
    assert.equal(await told(practice()), neverChanged);
    // Another job of the firm, whose practices are not known yet, is not held by this one.
    assert.equal(await told(practice({ job_id: laterA })), 1);
  });
  // Ended before they were known.
  for (const state of ['done', 'failed', 'stopped']) {
    await tried(async (told) => {
      const end_cause = state === 'stopped' ? 'user_gone' : null;
      const change = changer(told, 'identity.job', jobA);
      assert.equal(await change({ state, finished_at: noon, end_cause }), 1);
      assert.equal(await told(practice()), neverChanged, state);
    });
  }
  // No practice is known as none, and that is final too.
  await tried(async (told) => {
    const change = changer(told, 'identity.job', jobA);
    assert.equal(await change({ practice_count: 1, practices_resolved: true }), neverChanged);
    assert.equal(await change({ practices_resolved: true }), 1);
    assert.equal(await told(practice()), neverChanged);
  });
  // The practices of another job do not count.
  await tried(async (told, client) => {
    await client.query(practice({ job_id: laterA }));
    const change = changer(told, 'identity.job', jobA);
    assert.equal(await change({ practice_count: 1, practices_resolved: true }), neverChanged);
  });
});

test('jobs: a job goes from queued to running to one end, and a finished one never changes [SR-P2-038]', async () => {
  for (const [table, withCause] of [
    ['identity.job', true],
    ['identity.platform_job', false],
  ] as const) {
    const at = (state: string, finished = noon): Record<string, unknown> => ({
      state,
      finished_at: isFinished(state) ? finished : null,
      ...(withCause ? { end_cause: state === 'stopped' ? 'right_gone' : null } : {}),
    });
    let seen = 0;
    for (const from of states) {
      for (const to of states) {
        await tried(async (told, client) => {
          await client.query(insertion(table, { ...right[table], id: nowhere }));
          const change = changer(told, table, nowhere);
          if (from !== 'queued') assert.equal(await change(at(from)), 1);
          const answer = (goes[from] ?? []).includes(to) ? 1 : neverChanged;
          assert.equal(await change(at(to)), answer, `${table}: ${from} to ${to}`);
          if (isFinished(from)) {
            assert.equal(
              await change({ step: 'after its end' }),
              neverChanged,
              `${table}: ${from}`,
            );
            assert.equal(await change({ finished_at: later }), neverChanged, `${table}: ${from}`);
          }
        });
        seen += 1;
      }
    }
    assert.equal(seen, 25);
  }
});

test('jobs: a platform job keeps its purpose, its key and its firm [SR-P2-038, FR-P2-070]', async () => {
  const other = {
    id: nowhere,
    purpose: 'health_check',
    run_key: bytes('77'),
    concerned_firm_id: firmB,
    recurring: true,
    created_at: noon,
  };
  assert.deepEqual(
    [...Object.keys(other), 'step', 'state', 'finished_at'].sort(),
    columnsOf('identity.platform_job').sort(),
  );
  await tried(async (told) => {
    const change = changer(told, 'identity.platform_job', runA);
    for (const [column, value] of Object.entries(other)) {
      assert.equal(await change({ [column]: value, step: 'x' }), neverChanged, column);
    }
    assert.equal(await change({ concerned_firm_id: null }), neverChanged);
    assert.equal(await change({ step: 'counting', state: 'running' }), 1);
    assert.equal(await change({ state: 'done', finished_at: noon }), 1);
  });
});

test('queue: a step keeps all but its due time, its counts, its lease and its failure [ADR-014, SR-P2-038]', async () => {
  const kept = {
    id: nowhere,
    class: 'bulk',
    runtime: 'python',
    step_kind: 'other.kind',
    subject_kind: 'other',
    subject_id: uuid('52'),
    step_key: bytes('77'),
    priority: 0,
    enqueued_at: noon,
    max_crashes: 20,
    max_failures: 20,
  };
  const free: Record<string, unknown>[] = [
    { due_at: later },
    { crashes: 1 },
    { failures: 1 },
    { lease_until: later, lease_hash: bytes('02') },
    { lease_until: null, lease_hash: null },
    { crashes: 0, failures: 0 },
    { state: 'failed', failed_code: 'failures_used_up', failed_at: noon },
  ];
  for (const [table, own] of [
    ['queue.step', { firm_id: firmB, job_id: laterA, purpose: 'sample.other' }],
    ['queue.platform_step', { firm_id: null, platform_job_id: runB }],
  ] as const) {
    assert.deepEqual(
      [...Object.keys({ ...kept, ...own }), ...new Set(free.flatMap(Object.keys))].sort(),
      columnsOf(table).sort(),
      table,
    );
    const id = uuid('f1');
    await tried(async (told, client) => {
      await client.query(insertion(table, { ...right[table], id }));
      const change = changer(told, table, id);
      for (const [column, value] of Object.entries({ ...kept, ...own })) {
        assert.equal(await change({ [column]: value }), neverChanged, `${table}: ${column}`);
        assert.equal(await change({ [column]: value, crashes: 1 }), neverChanged, column);
      }
      for (const one of free) assert.equal(await change(one), 1, JSON.stringify(one));
      // What failed waits for a person: nothing of it changes, and it is not made ready again.
      for (const one of [
        { state: 'ready', failed_code: null, failed_at: null },
        { failed_at: later },
        { failed_code: 'other' },
        { crashes: 1 },
        { failures: 1 },
        { due_at: noon },
        { lease_until: later, lease_hash: bytes('02') },
        { state: 'failed' },
      ]) {
        assert.equal(await change(one), neverChanged, `${table} ${JSON.stringify(one)}`);
      }
    });
    await tried(async (told, client) => {
      await client.query(
        insertion(table, { ...right[table], id, lease_until: later, lease_hash: bytes('02') }),
      );
      const change = changer(told, table, id);
      const failed = { state: 'failed', failed_code: 'failures_used_up', failed_at: noon };
      const constraint = `${table.slice('queue.'.length)}_failed_without_lease`;
      assert.equal(await change(failed), `23514 ${constraint}`);
      assert.equal(await change({ ...failed, lease_until: null, lease_hash: null }), 1);
    });
  }
  // The purpose of a step of an agent's run, which its scope is derived from.
  await tried(async (told, client) => {
    const id = uuid('f1');
    await client.query(
      insertion('queue.step', {
        ...right['queue.step'],
        id,
        step_kind: 'sample.own_kind',
        purpose: 'sample.run',
      }),
    );
    const change = changer(told, 'queue.step', id);
    assert.equal(await change({ purpose: 'sample.other' }), neverChanged);
    assert.equal(await change({ purpose: null }), neverChanged);
  });
});

test('jobs: a superuser can repair what the triggers keep [SR-P2-038]', async () => {
  await connected(server.url(shared), (client) =>
    inTransaction(client, async () => {
      const told = teller(client);
      await client.query(insertion('identity.job_practice', right['identity.job_practice']));
      for (const table of ['queue.step', 'queue.platform_step'] as const) {
        await client.query(insertion(table, right[table]));
        assert.equal(await told(`UPDATE ${table} SET priority = 1`), 1);
      }
      assert.equal(await told(`UPDATE identity.job_practice SET practice_id = '${a2}'`), 1);
      assert.equal(await told("UPDATE identity.job SET purpose = 'sample.other'"), 3);
      assert.equal(
        await told('UPDATE identity.job SET practices_resolved = true, practice_count = 7'),
        3,
      );
      assert.equal(
        await told(insertion('identity.job_practice', right['identity.job_practice'])),
        1,
      );
      assert.equal(await told("UPDATE identity.platform_job SET purpose = 'metering'"), 3);
    }),
  );
});

/**
 * Two changes of one database by two connections: the first is not committed yet when the
 * second is sent, and the second must wait for it. Gives what the second is told in the end.
 */
async function oneAfterTheOther(
  database: string,
  first: { text: string; values: unknown[] },
  second: { text: string; values: unknown[] },
): Promise<number | string | undefined> {
  return asQueue(database, (one) =>
    asQueue(database, async (two) => {
      await one.query('BEGIN');
      await one.query(first);
      const told = two.query(second).then(
        ({ rowCount }) => rowCount ?? 0,
        (error: unknown) => (error as DatabaseError).code,
      );
      const waits = `SELECT count(*) FROM pg_stat_activity
                      WHERE datname = '${database}' AND wait_event_type = 'Lock'`;
      const started = Date.now();
      while (server.sql('postgres', waits) !== '1') {
        assert.ok(Date.now() - started < 1500, 'the second did not wait for the first');
        await pause(10);
      }
      await one.query('COMMIT');
      return told;
    }),
  );
}

test('jobs: of two ends at once one stands and the other is refused [SR-P2-038]', async () => {
  const database = await made();
  const ends = (state: string): { text: string; values: unknown[] } => ({
    text: 'UPDATE identity.job SET state = $1, finished_at = $2 WHERE id = $3',
    values: [state, noon, jobA],
  });
  assert.equal(await oneAfterTheOther(database, ends('done'), ends('failed')), neverChanged);
  assert.equal(server.sql(database, `SELECT state FROM identity.job WHERE id = '${jobA}'`), 'done');
});

test('jobs: a practice that is added while the practices become known is counted or refused [SR-P2-038]', async () => {
  const database = await made();
  const adds = (job_id: string): { text: string; values: unknown[] } =>
    insertion('identity.job_practice', { ...right['identity.job_practice'], job_id });
  const resolves = (id: string, count: number): { text: string; values: unknown[] } => ({
    text: 'UPDATE identity.job SET practices_resolved = true, practice_count = $1 WHERE id = $2',
    values: [count, id],
  });
  const held = (id: string): string =>
    server.sql(
      database,
      `SELECT practices_resolved, practice_count,
              (SELECT count(*) FROM identity.job_practice WHERE job_id = j.id)
         FROM identity.job j WHERE id = '${id}'`,
    );
  // The practice first: the count waits for it and must hold it.
  assert.equal(await oneAfterTheOther(database, adds(jobA), resolves(jobA, 0)), neverChanged);
  assert.equal(held(jobA), 'f|0|1');
  server.sql(database, 'DELETE FROM identity.job_practice');
  assert.equal(await oneAfterTheOther(database, adds(jobA), resolves(jobA, 1)), 1);
  assert.equal(held(jobA), 't|1|1');
  // The count first: the practice waits for it and comes too late.
  assert.equal(await oneAfterTheOther(database, resolves(laterA, 0), adds(laterA)), neverChanged);
  assert.equal(held(laterA), 't|0|0');
});

test('jobs: rows go in their order: practices, steps, the job; none is held back by a trigger [ADR-014]', async () => {
  await tried(async (told, client) => {
    const remove = (table: Name, rest = ''): Promise<number | string> =>
      told(`DELETE FROM ${table} ${rest}`);
    for (const table of [
      'identity.job_practice',
      'queue.step',
      'queue.platform_step',
      'queue.turn',
    ] as const) {
      await client.query(insertion(table, right[table]));
    }
    const job = `WHERE id = '${jobA}'`;
    assert.equal(await remove('identity.job', job), '23503 job_practice_job');
    assert.equal(await remove('identity.job_practice'), 1);
    assert.equal(await remove('identity.job', job), '23503 step_job');
    // An envelope goes at its finish, whatever its state.
    assert.equal(await told('UPDATE queue.step SET crashes = 1'), 1);
    assert.equal(await remove('queue.step'), 1);
    // A finished job goes like any other, and not before the one that took it over.
    assert.equal(
      await told(`UPDATE identity.job SET state = 'done', finished_at = '${noon}' ${job}`),
      1,
    );
    const heir = uuid('d9');
    await client.query(
      insertion('identity.job', { ...right['identity.job'], id: heir, takes_over_id: jobA }),
    );
    assert.equal(await remove('identity.job', job), '23503 job_takes_over');
    assert.equal(await remove('identity.job', `WHERE id = '${heir}'`), 1);
    assert.equal(await remove('identity.job', job), 1);

    const ofRun = `WHERE id = '${runA}'`;
    assert.equal(await remove('identity.platform_job', ofRun), '23503 platform_step_job');
    assert.equal(await remove('queue.platform_step'), 1);
    assert.equal(await remove('identity.platform_job', ofRun), 1);
    assert.equal(await remove('queue.turn'), 1);
  });
});

test('jobs: a firm with a job, a step or a turn is not removed, and nothing goes by itself [ADR-014]', async () => {
  const database = await made();
  const firm = uuid('0c');
  server.sql(
    database,
    `INSERT INTO identity.firm (id, state, restricted_administration, time_zone) VALUES ('${firm}', 'active', false, 'America/New_York')`,
  );
  await connected(server.url(database), (client) =>
    inTransaction(client, async () => {
      const told = teller(client);
      const removal = `DELETE FROM identity.firm WHERE id = '${firm}'`;
      await client.query(insertion('queue.turn', { ...right['queue.turn'], firm_id: firm }));
      assert.equal(await told(removal), '23503 turn_firm_id_fkey');
      await client.query('DELETE FROM queue.turn');
      await client.query(
        insertion('identity.platform_job', {
          ...right['identity.platform_job'],
          concerned_firm_id: firm,
        }),
      );
      assert.equal(await told(removal), '23503 platform_job_concerned_firm_id_fkey');
      await client.query(`DELETE FROM identity.platform_job WHERE concerned_firm_id = '${firm}'`);
      const user = uuid('c9');
      await client.query(
        `INSERT INTO identity.account (id, firm_id, kind, state)
         VALUES ('${user}', '${firm}', 'firm_user', 'active')`,
      );
      await client.query(
        insertion('identity.job', { ...right['identity.job'], firm_id: firm, started_by: user }),
      );
      assert.match(String(await told(removal)), /^23503 /);
      // No reference to or from the six changes or removes a row by itself.
      const { rows } = await client.query<{ conname: string }>(
        `SELECT conname FROM pg_constraint
          WHERE contype = 'f' AND conrelid = ANY ($1::regclass[]) AND confdeltype <> 'a'`,
        [[...six]],
      );
      assert.deepEqual(rows, []);
      await client.query('DELETE FROM identity.job WHERE firm_id = $1', [firm]);
      await client.query('DELETE FROM identity.account WHERE firm_id = $1', [firm]);
      assert.equal(await told(removal), 1);
    }),
  );
});

test('jobs: a job has no practice, one, or five hundred [FR-P2-067]', async () => {
  await connected(server.url(shared), (client) =>
    inTransaction(client, async () => {
      await client.query(
        `INSERT INTO identity.practice (firm_id, state) SELECT $1, 'active' FROM generate_series(1, 498)`,
        [firmA],
      );
      await client.query(`SET LOCAL ROLE ${queueOwner}`);
      const told = teller(client);
      assert.equal(await told('SELECT FROM identity.job_practice'), 0);
      assert.equal(
        await told(insertion('identity.job_practice', right['identity.job_practice'])),
        1,
      );
      await client.query('RESET ROLE');
      await client.query(
        `INSERT INTO identity.job_practice (firm_id, job_id, practice_id)
         SELECT firm_id, $2, id FROM identity.practice WHERE firm_id = $1`,
        [firmA, laterA],
      );
      await client.query(`SET LOCAL ROLE ${queueOwner}`);
      const change = changer(told, 'identity.job', laterA);
      assert.equal(await change({ practice_count: 500, practices_resolved: true }), 1);
      assert.equal(await told('SELECT FROM identity.job_practice WHERE job_id = $1', laterA), 500);
    }),
  );
});

interface Plan {
  'Node Type': string;
  'Index Name'?: string;
  'Index Cond'?: string;
  'Shared Hit Blocks': number;
  'Shared Read Blocks': number;
  Plans?: Plan[];
}
const nodes = (plan: Plan): Plan[] => [plan, ...(plan.Plans ?? []).flatMap(nodes)];

test('queue: the next steps of a firm are read from the index, with 100,000 waiting [ADR-014]', async () => {
  const database = await made();
  // 100,000 of one firm in the class "bulk" and 3,000 of both firms in every class, a
  // third of each class for each runtime.
  const columns = `class, runtime, step_kind, subject_kind, subject_id, step_key, priority, due_at,
                   crashes, failures, max_crashes, max_failures, state, firm_id`;
  const values = (of: string, key: string, kind = 'sample.kind'): string =>
    `${of}, (ARRAY['none','node','python'])[1 + n % 3], '${kind}', 'sample', uuidv7(),
     sha256(('${key}' || n)::bytea), n % 10, timestamptz '${noon}' + n * interval '1 second', 0, 0, 5, 3, 'ready'`;
  const classes = "(ARRAY['interactive','normal','bulk','import','reading'])[1 + n % 5]";
  server.sql(
    database,
    [
      ...[
        ["'bulk'", 'x', firmA, jobA, 100_000],
        [classes, 'y', firmA, jobA, 3000],
        [classes, 'z', firmB, jobB, 3000],
      ].map(
        ([of, key, firm, job, count]) => `INSERT INTO queue.step (${columns}, job_id)
          SELECT ${values(String(of), String(key))}, '${String(firm)}', '${String(job)}' FROM generate_series(1, ${String(count)}) n;`,
      ),
      ...[
        [firmA, runA],
        [firmB, runB],
      ].map(
        ([firm, job]) => `INSERT INTO queue.platform_step (${columns}, platform_job_id)
          SELECT ${values(classes, 'p', 'sample.run_kind')}, '${String(firm)}', '${String(job)}' FROM generate_series(1, 5000) n;`,
      ),
      'ANALYZE queue.step; ANALYZE queue.platform_step;',
    ].join('\n'),
  );
  // The columns in the order of the record: what is asked for by its value, then the order.
  assert.equal(
    server.sql(
      database,
      `SELECT pg_get_indexdef(i) FROM unnest('{queue.step_ready,queue.platform_step_ready}'::regclass[]) i`,
    ),
    ['step', 'platform_step']
      .map(
        (table) =>
          `CREATE INDEX ${table}_ready ON queue.${table} USING btree (class, runtime, firm_id, priority, due_at) WHERE (state = 'ready'::text)`,
      )
      .join('\n'),
  );
  await asQueue(database, async (client) => {
    for (const [table, index] of [
      ['queue.step', 'step_ready'],
      ['queue.platform_step', 'platform_step_ready'],
    ] as const) {
      for (const firm of [firmA, firmB]) {
        for (const runtime of ['none', 'node', 'python']) {
          const { rows } = await client.query<{ 'QUERY PLAN': { Plan: Plan }[] }>(
            `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON)
             SELECT id FROM ${table}
              WHERE state = 'ready' AND class = 'bulk' AND runtime = '${runtime}' AND firm_id = '${firm}'
                AND due_at <= '2027-06-01' AND (lease_until IS NULL OR lease_until <= '${noon}')
              ORDER BY priority, due_at LIMIT 20`,
          );
          const plan = rows[0]?.['QUERY PLAN'][0]?.Plan;
          assert.ok(plan);
          const all = nodes(plan);
          const what = `${table} ${firm} ${runtime}: ${JSON.stringify(plan)}`;
          // The index gives the order too: nothing is sorted and nothing else is read.
          assert.deepEqual(
            all.map((node) => node['Node Type']),
            ['Limit', 'Index Scan'],
            what,
          );
          assert.equal(all[1]?.['Index Name'], index, what);
          for (const column of ['class', 'runtime', 'firm_id']) {
            assert.ok(all[1]['Index Cond']?.includes(column), `${column}: ${what}`);
          }
          assert.ok(plan['Shared Hit Blocks'] + plan['Shared Read Blocks'] < 100, what);
        }
      }
    }
  });
});

test('jobs: what a job and a practice are removed by is found through an index [ADR-014]', async () => {
  const database = await made();
  // 20,000 jobs, a tenth of them each taken over from the one before; 200 of them with 200
  // of the firm's practices.
  server.sql(
    database,
    `INSERT INTO identity.practice (firm_id, state) SELECT '${firmA}', 'active' FROM generate_series(1, 200);
     CREATE TEMP TABLE made AS SELECT n, uuidv7() AS id FROM generate_series(1, 20000) n;
     INSERT INTO identity.job
       (id, firm_id, started_by, purpose, all_practices, practice_count, practices_resolved, state, takes_over_id)
     SELECT m.id, '${firmA}', '${userA}', 'sample.run', false, 0, false, 'queued', o.id
       FROM made m LEFT JOIN made o ON o.n = m.n - 1 AND m.n % 10 = 0 ORDER BY m.n;
     INSERT INTO identity.job_practice (firm_id, job_id, practice_id)
     SELECT '${firmA}', m.id, p.id FROM made m, identity.practice p
      WHERE m.n <= 200 AND p.firm_id = '${firmA}' AND p.id NOT IN ('${a1}', '${a2}');
     ANALYZE identity.job; ANALYZE identity.job_practice;`,
  );
  await connected(server.url(database), async (client) => {
    // What the reference asks when a row goes, as PostgreSQL asks it.
    for (const [table, column, index] of [
      ['identity.job', 'takes_over_id', 'job_taken_over'],
      ['identity.job_practice', 'practice_id', 'job_practice_of_practice'],
    ] as const) {
      const { rows } = await client.query<{ 'QUERY PLAN': { Plan: Plan }[] }>(
        `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON)
         SELECT 1 FROM ONLY ${table} x WHERE '${firmA}' = firm_id AND '${a1}' = ${column}`,
      );
      const plan = rows[0]?.['QUERY PLAN'][0]?.Plan;
      assert.ok(plan);
      const what = `${table}: ${JSON.stringify(plan)}`;
      assert.match(plan['Node Type'], /^Index (?:Only )?Scan$/, what);
      assert.equal(plan['Index Name'], index, what);
    }
    // And the removals themselves: the index is asked, and neither table is read through.
    for (const [removal, index] of [
      [`DELETE FROM identity.job WHERE id = '${jobA}'`, 'identity.job_taken_over'],
      [`DELETE FROM identity.practice WHERE id = '${a1}'`, 'identity.job_practice_of_practice'],
    ] as const) {
      await inTransaction(client, async () => {
        assert.equal((await client.query(removal)).rowCount, 1);
        const { rows } = await client.query(
          `SELECT pg_stat_get_xact_numscans('${index}'::regclass) > 0 AS asked,
                  pg_stat_get_xact_numscans('identity.job'::regclass)::integer AS jobs,
                  pg_stat_get_xact_numscans('identity.job_practice'::regclass)::integer AS practices`,
        );
        assert.deepEqual(rows, [{ asked: true, jobs: 0, practices: 0 }], removal);
      });
    }
  });
});

test('catalogue: a trigger of the jobs or the queue that is switched off, gone or changed is reported [SR-P2-038, ADR-005]', async () => {
  const kept: [Name, string][] = [
    ['identity.job', 'job_kept'],
    ['identity.job', 'job_opened'],
    ['identity.job_practice', 'job_practice_kept'],
    ['identity.job_practice', 'job_practice_added'],
    ['identity.platform_job', 'platform_job_kept'],
    ['queue.step', 'step_kept'],
    ['queue.platform_step', 'platform_step_kept'],
  ];
  // A turn is a row that its owner only counts with: nothing of it is kept.
  assert.deepEqual(
    tables
      .filter(({ name }) => (six as readonly string[]).includes(name))
      .flatMap(({ name, triggers = {} }) => Object.keys(triggers).map((one) => [name, one])),
    kept,
  );
  const database = await made();
  const asTables = (sql: string): string =>
    server.sql(database, `SET ROLE rcm_owner_tables;\n${sql}`);
  const told = (): Promise<string[]> => catalogueDifferences(server.url(database));
  for (const [table, trigger] of kept) {
    asTables(`ALTER TABLE ${table} DISABLE TRIGGER ${trigger}`);
  }
  assert.deepEqual(
    await told(),
    kept.map(([table, trigger]) => `${table}: the trigger ${trigger} is switched off`).sort(),
  );
  for (const [table, trigger] of kept) {
    asTables(`ALTER TABLE ${table} ENABLE TRIGGER ${trigger}; DROP TRIGGER ${trigger} ON ${table}`);
  }
  assert.deepEqual(
    await told(),
    kept
      .map(
        ([table, one]) =>
          `${table}: the trigger ${one} is declared in tables.ts and not in the database`,
      )
      .sort(),
  );
  // The same name with a condition that never holds.
  for (const [table, trigger] of kept) {
    const name = trigger === 'platform_step_kept' ? 'step_kept' : trigger;
    asTables(
      `CREATE TRIGGER ${trigger} ${['job_opened', 'job_practice_added'].includes(trigger) ? 'BEFORE INSERT' : 'BEFORE UPDATE'} ON ${table} FOR EACH ROW WHEN (false)
         EXECUTE FUNCTION platform.${name}()`,
    );
  }
  assert.deepEqual(
    await told(),
    kept
      .map(([table, one]) => `${table}: the trigger ${one} is not the one that tables.ts declares`)
      .sort(),
  );
  // And a function that lets everything pass, under its own name.
  const other = await made();
  for (const name of [
    'job_kept',
    'job_opened',
    'job_practice_added',
    'job_practice_kept',
    'platform_job_kept',
    'step_kept',
  ]) {
    server.sql(
      other,
      `SET ROLE rcm_owner_tables;
       CREATE OR REPLACE FUNCTION platform.${name}() RETURNS trigger LANGUAGE plpgsql
         SET search_path = pg_catalog, pg_temp AS 'BEGIN RETURN NEW; END'`,
    );
  }
  assert.deepEqual(await catalogueDifferences(server.url(other)), [
    'platform.job_kept(): its definition is not the one in function-bodies.json',
    'platform.job_opened(): its definition is not the one in function-bodies.json',
    'platform.job_practice_added(): its definition is not the one in function-bodies.json',
    'platform.job_practice_kept(): its definition is not the one in function-bodies.json',
    'platform.platform_job_kept(): its definition is not the one in function-bodies.json',
    'platform.step_kept(): its definition is not the one in function-bodies.json',
  ]);
});

test('locks: the envelope of a step comes first, the rows of a firm keep their order, a job comes last [ADR-055]', () => {
  const placed = tables.flatMap(({ name, lockPlace }) =>
    lockPlace === undefined ? [] : [{ name, ...lockPlace }],
  );
  assert.deepEqual(
    placed
      .sort((a, b) => a.place - b.place || a.within - b.within)
      .map(({ name, place, within }) => `${String(place)}/${String(within)} ${name}`),
    [
      '0/0 queue.step',
      '0/1 queue.platform_step',
      '1/0 identity.firm',
      '1/2 identity.practice',
      '1/3 identity.account',
      '5/0 files.upload',
      '5/1 files.received_file_live_key',
      '5/2 files.received_file',
      '5/3 files.part',
      '5/4 files.classification_and_link',
      '5/5 files.refused_file_record',
      '5/6 files.page',
      '5/7 files.text_flag',
      '5/9 files.stored_object',
      '7/4 identity.passkey',
      '7/5 identity.session',
      '8/0 identity.job',
      '8/1 identity.platform_job',
    ],
  );
});
