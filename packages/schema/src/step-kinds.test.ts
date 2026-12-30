import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { startServer } from '@rcm/test-db';
import type { DatabaseError } from 'pg';
import { renderBootstrap } from './bootstrap.ts';
import { catalogueDifferences } from './check-catalogue.ts';
import { migrationsFolder, readExceptions } from './files.ts';
import { migrate, NotTheMigrationLogin } from './migrate.ts';
import {
  applyRows,
  rowDifferences,
  RowsRefused,
  type ReleaseRows,
  type StepKindRow,
} from './release-rows.ts';
import { logins, owners } from './roles.ts';
import { attempt, connected, inTransaction } from './test-support/client.ts';
import { beforeTimeZones, shippedActions } from './test-support/samples.ts';

const server = startServer();
after(() => {
  server.stop();
});

const table = 'queue.step_kind';
const queueOwner = 'rcm_owner_queue';
const [first, second, third] = ['aaaaaaa', 'bbbbbbb', 'ccccccc'];

const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;
const [firmA, firmB, userA, userB] = [uuid('0a'), uuid('0b'), uuid('c1'), uuid('c2')];
const [jobA, jobB, runA, run] = [uuid('d1'), uuid('d2'), uuid('e1'), uuid('e2')];

/** Two firms with a job each, a run of the platform for the first and one that is of no firm. */
const work = `
INSERT INTO identity.firm (id, state, restricted_administration, time_zone)
VALUES ('${firmA}', 'active', false, 'America/New_York'), ('${firmB}', 'active', false, 'America/New_York');
INSERT INTO identity.account (id, firm_id, kind, state)
VALUES ('${userA}', '${firmA}', 'firm_user', 'active'), ('${userB}', '${firmB}', 'firm_user', 'active');
INSERT INTO identity.job
  (id, firm_id, started_by, purpose, all_practices, practice_count, practices_resolved, state)
VALUES ('${jobA}', '${firmA}', '${userA}', 'sample.run', false, 0, false, 'queued'),
       ('${jobB}', '${firmB}', '${userB}', 'sample.run', false, 0, false, 'queued');
INSERT INTO identity.platform_job (id, purpose, run_key, concerned_firm_id, state, recurring)
VALUES ('${runA}', 'deletion', '\\x${'0a'.repeat(32)}', '${firmA}', 'queued', false),
       ('${run}', 'metering', '\\x${'0b'.repeat(32)}', NULL, 'queued', true);`;

/** A database after a release, with work to queue steps for. */
async function made(): Promise<string> {
  const database = server.createDatabase();
  server.sql(database, renderBootstrap(owners, logins));
  await migrate({ url: server.url(database, 'rcm_migration'), folder: migrationsFolder });
  server.sql(database, work);
  return database;
}
let shared: string;
before(async () => {
  shared = await made();
});
const asMigration = (database: string): string => server.url(database, 'rcm_migration');

const kind = (code: string, more: Partial<StepKindRow> = {}): StepKindRow => ({
  code,
  of: 'firm',
  class: 'normal',
  runtime: 'none',
  role: 'job_normal',
  maxCrashes: 5,
  maxFailures: 3,
  purposeFrom: 'job',
  ownerTable: 'sample.page',
  ownerKey: 'page_key',
  ...more,
});
const ofPlatform = { of: 'platform', role: 'job_platform' };
/** The rows of a release with these kinds, and the action that a migration ships. */
const withKinds = (...stepKinds: StepKindRow[]): ReleaseRows => ({
  operations: [],
  actions: [...shippedActions],
  stepKinds,
});

/** The kinds as they stand, each with the transaction that wrote it. */
const held = (database: string): string[] =>
  server
    .sql(database, `SELECT xmin, k::text FROM ${table} AS k ORDER BY code`)
    .split('\n')
    .filter((line) => line !== '');
const listed = (database: string): string[] =>
  held(database).map((line) => line.slice(line.indexOf('|') + 1));
/** All that a step of a release writes. */
const everything = (database: string): string[] => [
  ...held(database),
  server.sql(database, 'SELECT xmin, t::text FROM platform.operation AS t ORDER BY name'),
  server.sql(database, 'SELECT xmin, t::text FROM audit.action AS t ORDER BY code'),
];

/** A step that a superuser queues: no function does yet. */
interface Queued {
  id: string;
  of?: string;
  failed?: boolean;
  leased?: boolean;
  purpose?: string;
}
const queue = (database: string, code: string, ...steps: Queued[]): void => {
  for (const { id, of = jobA, failed = false, leased = false, purpose } of steps) {
    const [into, column, firm] = {
      [jobA]: ['queue.step', 'job_id', `'${firmA}'`],
      [jobB]: ['queue.step', 'job_id', `'${firmB}'`],
      [runA]: ['queue.platform_step', 'platform_job_id', `'${firmA}'`],
      [run]: ['queue.platform_step', 'platform_job_id', 'NULL'],
    }[of] as [string, string, string];
    server.sql(
      database,
      `INSERT INTO ${into}
         (id, firm_id, ${column}, class, runtime, step_kind, subject_kind, subject_id, step_key,
          priority, due_at, crashes, failures, max_crashes, max_failures, state,
          failed_code, failed_at, lease_until, lease_hash${purpose === undefined ? '' : ', purpose'})
       VALUES ('${uuid(id)}', ${firm}, '${of}', 'normal', 'none', '${code}', 'sample', '${uuid('51')}',
               '\\x${id.repeat(32)}', 5, '2027-01-04T12:00:00Z', 0, 0, 5, 3,
               ${failed ? "'failed', 'failures_used_up', '2027-01-04T13:00:00Z'" : "'ready', NULL, NULL"},
               ${leased ? `'2027-01-04T12:01:30Z', '\\x${'0c'.repeat(32)}'` : 'NULL, NULL'}${purpose === undefined ? '' : `, '${purpose}'`})`,
    );
  }
};
const finish = (database: string, id: string): string =>
  server.sql(
    database,
    `DELETE FROM queue.step WHERE id = '${uuid(id)}'; DELETE FROM queue.platform_step WHERE id = '${uuid(id)}'`,
  );

const refusedWith =
  (...problems: string[]) =>
  (error: unknown): boolean => {
    assert.ok(error instanceof RowsRefused, String(error));
    assert.deepEqual(error.problems, problems);
    return true;
  };

const notPermitted = '42501';

test('step kinds: no login holds a right on the list, and the owner of the queue reads it [ADR-014, ADR-003]', async () => {
  assert.deepEqual(await catalogueDifferences(server.url(shared)), []);
  const statements = [
    `SELECT FROM ${table}`,
    `INSERT INTO ${table} DEFAULT VALUES`,
    `UPDATE ${table} SET class = 'bulk'`,
    `DELETE FROM ${table}`,
    `TRUNCATE ${table}`,
  ];
  const answers = (login: string, role = login): Promise<(string | number)[]> =>
    connected(server.url(shared, login), (client) =>
      inTransaction(client, async () => {
        await client.query('SET TRANSACTION READ WRITE');
        if (role !== login) await client.query(`SET LOCAL ROLE ${role}`);
        const given: (string | number)[] = [];
        for (const sql of statements) given.push(await attempt(client, sql));
        return given;
      }),
    );
  const [asked, ...written] = statements.map(() => notPermitted);
  for (const { name } of logins) assert.deepEqual(await answers(name), [asked, ...written], name);
  assert.deepEqual(await answers('rcm_migration', queueOwner), [0, ...written]);
  // Who holds what, a right on one column and one of PUBLIC among them, with its owner left out.
  assert.equal(
    server.sql(
      shared,
      `SELECT coalesce(g.rolname, 'PUBLIC') || ' ' || a.privilege_type
         FROM pg_class c
        CROSS JOIN LATERAL (
              SELECT * FROM aclexplode(c.relacl)
              UNION ALL
              SELECT x.* FROM pg_attribute t, aclexplode(t.attacl) x WHERE t.attrelid = c.oid) a
         LEFT JOIN pg_roles g ON g.oid = a.grantee
        WHERE c.oid = '${table}'::regclass AND a.grantee <> c.relowner`,
    ),
    // The owner of the scope reads three columns, and each is a right of its own.
    [queueOwner, ...Array<string>(3).fill('rcm_owner_scope')]
      .map((name) => `${name} SELECT`)
      .join('\n'),
  );
  // And a right that somebody gives by hand is reported.
  const opened = await made();
  server.sql(opened, `GRANT SELECT ON ${table} TO rcm_application`);
  assert.notDeepEqual(await catalogueDifferences(server.url(opened)), []);
});

const right = {
  code: 'sample.kind',
  of: 'firm',
  class: 'normal',
  runtime: 'none',
  role: 'job_normal',
  max_crashes: 5,
  max_failures: 3,
  purpose_from: 'job',
  owner_table: 'sample.page',
  owner_key: 'page_key',
  release: 'a1b2c3d',
};
/** Tries rows as a superuser, whom no right refuses, and gives each number of rows or refusal. */
const triedRows = (
  work: (add: (more: object) => Promise<string | number>) => Promise<void>,
): Promise<void> =>
  connected(server.url(shared), (client) =>
    inTransaction(client, () =>
      work(async (more) => {
        const row = { ...right, ...more };
        await client.query('SAVEPOINT tried');
        try {
          const { rowCount } = await client.query(
            `INSERT INTO ${table} (${Object.keys(row).join(', ')})
             VALUES (${Object.keys(row)
               .map((_, index) => `$${String(index + 1)}`)
               .join(', ')})`,
            Object.values(row),
          );
          return rowCount ?? 0;
        } catch (error) {
          const { code, constraint, column } = error as DatabaseError;
          return `${String(code)} ${constraint ?? column ?? ''}`;
        } finally {
          await client.query('ROLLBACK TO tried');
        }
      }),
    ),
  );

test('step kinds: the table takes a right row and no other [ADR-014]', async () => {
  const long = `a${'b'.repeat(62)}`;
  const against = (rule: string): string => `23514 step_kind_${rule}`;
  await triedRows(async (add) => {
    const rows: [object, string | number][] = [
      [{}, 1],
      [{ code: 'a' }, 1],
      [{ code: 'a.b_1.c' }, 1],
      [{ code: long }, 1],
      ...['', 'Sample.kind', '1a', `${long}b`, 'a b', 'a\n'].map((code): [object, string] => [
        { code },
        against('code'),
      ]),
      [{ of: 'both' }, against('of')],
      [{ class: 'other' }, against('class')],
      [{ runtime: 'ruby' }, against('runtime')],
      [{ role: 'job_reading' }, against('role')],
      [{ purpose_from: 'caller' }, against('purpose_from')],
      ...['max_crashes', 'max_failures'].flatMap((column): [object, string | number][] => [
        [{ [column]: 1 }, 1],
        [{ [column]: 20 }, 1],
        [{ [column]: 0 }, against(column)],
        [{ [column]: 21 }, against(column)],
      ]),
      [{ owner_table: `${long}.${long}` }, 1],
      ...['page', 'a.b.c', 'Sample.page', 'sample.', '', `sample.${long}b`, 'a.b\n'].map(
        (name): [object, string] => [{ owner_table: name }, against('owner_table')],
      ),
      [{ owner_key: long }, 1],
      ...['a.b', 'Key', '', `${long}b`, 'a\n'].map((name): [object, string] => [
        { owner_key: name },
        against('owner_key'),
      ]),
      [{ release: 'a'.repeat(40) }, 1],
      ...['dev', 'a1b2c3', 'A1B2C3D', 'a'.repeat(41)].map((release): [object, string] => [
        { release },
        against('release'),
      ]),
      ...Object.keys(right).map((column): [object, string] => [
        { [column]: null },
        `23502 ${column}`,
      ]),
    ];
    for (const [row, answer] of rows) assert.equal(await add(row), answer, JSON.stringify(row));
  });
  // A code is there once.
  const database = await made();
  await applyRows(asMigration(database), withKinds(kind('sample.kind')), first);
  assert.throws(
    () => server.sql(database, `INSERT INTO ${table} SELECT * FROM ${table}`),
    /step_kind_pkey/,
  );
});

test('step kinds: the table and the step refuse what does not go together, in every combination [ADR-014]', async () => {
  const nowhere = 'postgres://rcm_migration@127.0.0.1:1/nothing';
  let [taken, refused] = [0, 0];
  await triedRows(async (add) => {
    for (const side of ['firm', 'platform']) {
      for (const role of ['job_interactive', 'job_normal', 'job_platform', 'job_bulk', 'import']) {
        for (const kindClass of ['interactive', 'normal', 'bulk', 'import', 'reading']) {
          for (const runtime of ['none', 'node', 'python']) {
            for (const purposeFrom of ['job', 'step']) {
              const isRight =
                (side === 'platform'
                  ? role === 'job_platform' && purposeFrom === 'job'
                  : role !== 'job_platform') &&
                (role === 'import' ? kindClass === 'import' : kindClass !== 'import') &&
                !(kindClass === 'reading' && runtime === 'none');
              const row = { of: side, role, class: kindClass, runtime };
              const answer = await add({ ...row, purpose_from: purposeFrom });
              assert.equal(answer === 1, isRight, JSON.stringify({ ...row, purposeFrom }));
              if (!isRight) assert.match(String(answer), /^23514 step_kind_/);
              // The step refuses the same before it asks the database.
              const given = withKinds(kind('sample.kind', { ...row, purposeFrom }));
              await assert.rejects(
                rowDifferences(nowhere, given),
                isRight
                  ? /could not be reached/
                  : { message: 'step kind 1: its fields do not go together' },
              );
              if (isRight) taken += 1;
              else refused += 1;
            }
          }
        }
      }
    }
  });
  // By hand: 3 roles, 3 classes in 3 runtimes and reading in 2, each with 2 purposes; the
  // role import in its class; and the platform, with one purpose.
  assert.equal(taken, 3 * (3 * 3 + 2) * 2 + 3 * 2 + (3 * 3 + 2));
  assert.equal(taken + refused, 300);
});

test('step kinds: after the step the database holds the list of kinds, and nothing else [ADR-014]', async () => {
  const database = await made();
  const url = asMigration(database);
  const kinds = [
    kind('sample.page', { class: 'reading', runtime: 'python' }),
    kind('sample.seal', ofPlatform),
    kind('sample.gone'),
    kind('sample.agent', { class: 'interactive', role: 'job_interactive', purposeFrom: 'step' }),
  ];
  assert.deepEqual(await applyRows(url, withKinds(...kinds), first), {
    actions: { added: 0, extended: 0, retired: 0, left: 4 },
    operations: { added: 0, changed: 0, removed: 0, left: 0 },
    stepKinds: { added: 4, changed: 0, removed: 0, left: 0 },
  });
  assert.deepEqual(listed(database), [
    '(sample.agent,firm,interactive,none,job_interactive,5,3,step,sample.page,page_key,aaaaaaa)',
    '(sample.gone,firm,normal,none,job_normal,5,3,job,sample.page,page_key,aaaaaaa)',
    '(sample.page,firm,reading,python,job_normal,5,3,job,sample.page,page_key,aaaaaaa)',
    '(sample.seal,platform,normal,none,job_platform,5,3,job,sample.page,page_key,aaaaaaa)',
  ]);
  assert.deepEqual(await rowDifferences(url, withKinds(...kinds)), []);
  // A second run changes nothing, not even the release or the row's transaction.
  const before = held(database);
  assert.deepEqual((await applyRows(url, withKinds(...kinds.toReversed()), second)).stepKinds, {
    ...{ added: 0, changed: 0, removed: 0, left: 4 },
  });
  assert.deepEqual(held(database), before);

  // One new, one of another role and class, one gone, two as they were.
  const next = [
    ...kinds.filter(({ code }) => code !== 'sample.gone' && code !== 'sample.agent'),
    kind('sample.agent', { class: 'bulk', role: 'job_bulk', purposeFrom: 'step' }),
    kind('sample.new'),
  ];
  assert.deepEqual((await applyRows(url, withKinds(...next), second)).stepKinds, {
    ...{ added: 1, changed: 1, removed: 1, left: 2 },
  });
  assert.deepEqual(listed(database), [
    '(sample.agent,firm,bulk,none,job_bulk,5,3,step,sample.page,page_key,bbbbbbb)',
    '(sample.new,firm,normal,none,job_normal,5,3,job,sample.page,page_key,bbbbbbb)',
    '(sample.page,firm,reading,python,job_normal,5,3,job,sample.page,page_key,aaaaaaa)',
    '(sample.seal,platform,normal,none,job_platform,5,3,job,sample.page,page_key,aaaaaaa)',
  ]);

  // A kind that comes back may be of the other side, when nothing of it waits.
  const back = kind('sample.gone', { ...ofPlatform, maxCrashes: 1 });
  assert.equal((await applyRows(url, withKinds(...next, back), third)).stepKinds.added, 1);
  assert.equal(
    listed(database)[1],
    '(sample.gone,platform,normal,none,job_platform,1,3,job,sample.page,page_key,ccccccc)',
  );
  // Two hundred, and none.
  const many = Array.from({ length: 200 }, (_, n) => kind(`sample.k${String(n)}`));
  assert.deepEqual((await applyRows(url, withKinds(...many), third)).stepKinds, {
    ...{ added: 200, changed: 0, removed: 5, left: 0 },
  });
  assert.deepEqual(await rowDifferences(url, withKinds(...many)), []);
  assert.equal((await applyRows(url, withKinds(), third)).stepKinds.removed, 200);
  assert.deepEqual(held(database), []);
});

test('step kinds: a change of any field is a difference and is brought in [ADR-014]', async () => {
  const database = await made();
  const url = asMigration(database);
  const start = kind('sample.kind', { class: 'reading', runtime: 'node' });
  const changes: Partial<StepKindRow>[] = [
    ofPlatform,
    { class: 'bulk' },
    { runtime: 'python' },
    { role: 'job_bulk' },
    { maxCrashes: 6 },
    { maxFailures: 4 },
    { purposeFrom: 'step' },
    { ownerTable: 'sample.other' },
    { ownerKey: 'other_key' },
  ];
  assert.deepEqual(
    new Set(changes.flatMap((change) => Object.keys(change))),
    new Set(Object.keys(start).filter((name) => name !== 'code')),
  );
  for (const change of changes) {
    await applyRows(url, withKinds(start), first);
    const wanted = withKinds({ ...start, ...change });
    const what = JSON.stringify(change);
    assert.deepEqual(
      await rowDifferences(url, wanted),
      [{ kind: 'step kind differs', name: 'sample.kind' }],
      what,
    );
    assert.equal((await applyRows(url, wanted, second)).stepKinds.changed, 1, what);
    assert.deepEqual(await rowDifferences(url, wanted), [], what);
    assert.match(listed(database).join(), /,bbbbbbb\)$/, what);
  }
});

test('step kinds: the check names each difference and a row changed by hand, and writes nothing [NFR-OPS]', async () => {
  const database = await made();
  const rows = withKinds(kind('sample.a'), kind('sample.b'), kind('sample.c'));
  await applyRows(asMigration(database), rows, first);
  const other = withKinds(kind('sample.d'), kind('sample.b', { maxFailures: 9 }), kind('sample.a'));
  const before = held(database);
  for (const url of [asMigration(database), server.url(database)]) {
    assert.deepEqual(await rowDifferences(url, rows), []);
    assert.deepEqual(
      await rowDifferences(url, {
        ...other,
        operations: [{ name: 'sample.read', permissions: [], agentToolKind: null }],
      }),
      [
        { kind: 'operation missing', name: 'sample.read' },
        { kind: 'step kind differs', name: 'sample.b' },
        { kind: 'step kind missing', name: 'sample.d' },
        { kind: 'step kind not in the list', name: 'sample.c' },
      ],
    );
  }
  assert.deepEqual(held(database), before);
  server.sql(database, `UPDATE ${table} SET max_crashes = 20 WHERE code = 'sample.c'`);
  assert.deepEqual(await rowDifferences(asMigration(database), rows), [
    { kind: 'step kind differs', name: 'sample.c' },
  ]);
  // Its side alone, which the table does not take while its rule is there.
  await applyRows(asMigration(database), rows, second);
  server.sql(
    database,
    `ALTER TABLE ${table} DROP CONSTRAINT step_kind_of_platform;
     UPDATE ${table} SET of = 'platform' WHERE code = 'sample.a'`,
  );
  assert.deepEqual(await rowDifferences(asMigration(database), rows), [
    { kind: 'step kind differs', name: 'sample.a' },
  ]);
});

test('step kinds: a kind whose step waits is not removed, and nothing of the step is written [ADR-014, LD-188]', async () => {
  const database = await made();
  const url = asMigration(database);
  const [gone, over] = [kind('sample.gone'), kind('sample.over', ofPlatform)];
  await applyRows(url, withKinds(kind('sample.kept'), gone, over), first);
  // A release that would also add an operation, an action and a kind, and change another.
  const next = withKinds(kind('sample.kept', { maxCrashes: 7 }), kind('sample.new'));
  next.operations.push({ name: 'sample.read', permissions: [], agentToolKind: null });
  next.actions.push({ code: 'note.new', class: 'view', detailKeys: [], retired: false });
  const said = (code: string, steps: string): string =>
    `step kind ${code}: it is not on the list any more and ${steps}: keep it until none waits`;

  // Of either firm, of a run that concerns a firm and of one that concerns none, and one
  // that a worker holds: each alone keeps the kind.
  const waiting: [string, Queued][] = [
    ['sample.gone', { id: '01', of: jobA }],
    ['sample.gone', { id: '02', of: jobB }],
    ['sample.over', { id: '03', of: runA }],
    ['sample.over', { id: '04', of: run }],
    ['sample.gone', { id: '05', of: jobB, leased: true }],
  ];
  const before = everything(database);
  for (const [code, step] of waiting) {
    queue(database, code, step);
    await assert.rejects(applyRows(url, next, second), refusedWith(said(code, '1 step waits')));
    assert.deepEqual(everything(database), before);
    finish(database, step.id);
  }
  // Every one is counted. A step of a kind that stays is no reason, and neither is a failed
  // one of a kind that no list knew.
  for (const [code, step] of waiting) queue(database, code, step);
  queue(database, 'sample.kept', { id: '06' });
  queue(database, 'sample.never', { id: '07', failed: true });
  const both = [said('sample.gone', '3 steps wait'), said('sample.over', '2 steps wait')];
  await assert.rejects(applyRows(url, next, second), refusedWith(...both));
  // With what else is wrong, all at once.
  await assert.rejects(
    applyRows(url, { ...next, actions: [] }, second),
    refusedWith(
      'action session.ended_at_limit: it is not on the list any more: declare it with retired: true',
      'action session.sign_in_failed: it is not on the list any more: declare it with retired: true',
      'action session.signed_in: it is not on the list any more: declare it with retired: true',
      'action setting.change: it is not on the list any more: declare it with retired: true',
      ...both,
    ),
  );
  assert.deepEqual(everything(database), before);

  for (const [, { id }] of waiting) finish(database, id);
  assert.deepEqual((await applyRows(url, next, second)).stepKinds, {
    ...{ added: 1, changed: 1, removed: 2, left: 0 },
  });
  assert.deepEqual(await rowDifferences(url, next), []);
});

test('step kinds: a failed step does not keep its kind, and stays when the kind goes [ADR-014, LD-188]', async () => {
  const database = await made();
  const url = asMigration(database);
  await applyRows(url, withKinds(kind('sample.gone'), kind('sample.turned')), first);
  queue(database, 'sample.gone', { id: '01', failed: true }, { id: '02', of: run, failed: true });
  queue(database, 'sample.turned', { id: '03', failed: true });
  const envelopes = (): string =>
    server.sql(
      database,
      `SELECT s::text FROM queue.step AS s ORDER BY id; SELECT s::text FROM queue.platform_step AS s`,
    );
  const before = envelopes();
  assert.equal(before.split('\n').length, 3);
  assert.deepEqual(
    (await applyRows(url, withKinds(kind('sample.turned', ofPlatform)), second)).stepKinds,
    { added: 0, changed: 1, removed: 1, left: 0 },
  );
  assert.equal(envelopes(), before);
});

test('step kinds: a kind whose step waits keeps its side, and may change in all else [ADR-014, LD-188]', async () => {
  const database = await made();
  const url = asMigration(database);
  const start = [kind('sample.firm'), kind('sample.platform', ofPlatform)];
  await applyRows(url, withKinds(...start), first);
  queue(database, 'sample.firm', { id: '01', of: jobB });
  queue(database, 'sample.platform', { id: '02', of: run }, { id: '03', of: runA });
  const before = everything(database);
  await assert.rejects(
    applyRows(url, withKinds(kind('sample.firm', ofPlatform), kind('sample.platform')), second),
    refusedWith(
      'step kind sample.firm: its of is another than before and 1 step waits: give what is new a code of its own',
      'step kind sample.platform: its of is another than before and 2 steps wait: give what is new a code of its own',
    ),
  );
  assert.deepEqual(everything(database), before);
  const changed = [
    kind('sample.firm', { class: 'reading', runtime: 'node', role: 'job_bulk', maxCrashes: 1 }),
    kind('sample.platform', { ...ofPlatform, class: 'bulk', ownerKey: 'id' }),
  ];
  assert.equal((await applyRows(url, withKinds(...changed), second)).stepKinds.changed, 2);
  assert.deepEqual(await rowDifferences(url, withKinds(...changed)), []);
});

test('step kinds: a kind whose step waits keeps where its purpose is from [ADR-014, SR-P2-038]', async () => {
  const database = await made();
  const url = asMigration(database);
  const ofStep = { purposeFrom: 'step' };
  await applyRows(url, withKinds(kind('sample.job'), kind('sample.agent', ofStep)), first);
  const other = [kind('sample.job', ofStep), kind('sample.agent')];
  // Failed steps wait for nothing: both turn, and turn back.
  queue(database, 'sample.job', { id: '01', failed: true });
  queue(database, 'sample.agent', { id: '02', of: jobB, failed: true });
  assert.equal((await applyRows(url, withKinds(...other), second)).stepKinds.changed, 2);
  const start = [kind('sample.job'), kind('sample.agent', ofStep)];
  assert.equal((await applyRows(url, withKinds(...start), first)).stepKinds.changed, 2);

  queue(database, 'sample.job', { id: '03' });
  const own = { purpose: 'sample.run' };
  queue(
    database,
    'sample.agent',
    { id: '04', of: jobB, ...own },
    { id: '05', leased: true, ...own },
  );
  const before = everything(database);
  const told = (code: string, field: string, waiting: string): string =>
    `step kind ${code}: its ${field} is another than before and ${waiting}: give what is new a code of its own`;
  await assert.rejects(
    applyRows(url, withKinds(...other), second),
    refusedWith(
      told('sample.agent', 'purposeFrom', '2 steps wait'),
      told('sample.job', 'purposeFrom', '1 step waits'),
    ),
  );
  // Both fields of one kind, each by its name.
  await assert.rejects(
    applyRows(url, withKinds(kind('sample.job'), kind('sample.agent', ofPlatform)), second),
    refusedWith(
      told('sample.agent', 'of', '2 steps wait'),
      told('sample.agent', 'purposeFrom', '2 steps wait'),
    ),
  );
  assert.deepEqual(everything(database), before);

  // All else may change.
  const changed = [
    kind('sample.job', { class: 'reading', runtime: 'node', role: 'job_bulk', maxCrashes: 1 }),
    kind('sample.agent', { ...ofStep, maxFailures: 1, ownerTable: 'sample.run', ownerKey: 'id' }),
  ];
  assert.equal((await applyRows(url, withKinds(...changed), second)).stepKinds.changed, 2);
  assert.deepEqual(await rowDifferences(url, withKinds(...changed)), []);
});

test('step kinds: nobody but the migration login brings them in [ADR-003]', async () => {
  const database = await made();
  const rows = withKinds(kind('sample.kind'));
  const superuser = server.url(database);
  for (const address of [
    superuser,
    server.url(database, 'rcm_application'),
    server.url(database, 'rcm_emergency'),
    `${asMigration(database)}?options=-c%20role=${queueOwner}`,
  ]) {
    await assert.rejects(applyRows(address, rows, first), NotTheMigrationLogin, address);
  }
  assert.deepEqual(held(database), []);
});

test('step kinds: a step that is cut keeps nothing of the three lists [NFR-OPS]', async () => {
  const database = await made();
  const url = asMigration(database);
  await applyRows(url, withKinds(kind('sample.gone'), kind('sample.kept')), first);
  const next = withKinds(kind('sample.kept', { maxCrashes: 7 }), kind('sample.new'));
  next.operations.push({ name: 'sample.read', permissions: [], agentToolKind: null });
  next.actions.push({ code: 'note.new', class: 'view', detailKeys: [], retired: false });
  const before = everything(database);
  server.sql(
    database,
    `CREATE FUNCTION public.fails() RETURNS trigger LANGUAGE plpgsql
       AS $$ BEGIN RAISE EXCEPTION 'invented' USING ERRCODE = 'ZZ001'; END $$`,
  );
  for (const stage of [
    'TRIGGER stage AFTER DELETE',
    'TRIGGER stage AFTER UPDATE',
    'TRIGGER stage AFTER INSERT',
    // At the very end.
    'CONSTRAINT TRIGGER stage AFTER INSERT',
  ]) {
    const when = stage.startsWith('CONSTRAINT') ? 'DEFERRABLE INITIALLY DEFERRED' : '';
    server.sql(
      database,
      `CREATE ${stage} ON ${table} ${when} FOR EACH ROW EXECUTE FUNCTION public.fails()`,
    );
    await assert.rejects(applyRows(url, next, second), { code: 'ZZ001' }, stage);
    assert.deepEqual(everything(database), before, stage);
    server.sql(database, `DROP TRIGGER stage ON ${table}`);
  }
  assert.equal((await applyRows(url, next, second)).stepKinds.added, 1);
});

test('step kinds: a row of a wrong form is told before anything is sent [ADR-014]', async () => {
  const nowhere = 'postgres://rcm_migration@127.0.0.1:1/nothing';
  const words = 'Kept Out';
  const long = `a${'b'.repeat(62)}`;
  const told = async (rows: unknown, message: string): Promise<void> => {
    const given = { ...withKinds(), stepKinds: rows } as ReleaseRows;
    await assert.rejects(applyRows(nowhere, given, first), { message }, message);
    await assert.rejects(rowDifferences(nowhere, given), TypeError, message);
  };
  const right = kind('sample.kind');
  await told(undefined, 'there is no list of step kinds');
  await told({ length: 0 }, 'there is no list of step kinds');
  await told([right, words], 'step kind 2 is not a row');
  await told([right, right], 'the list names a step kind twice');
  const wrong: [keyof StepKindRow, unknown[], string][] = [
    [
      'code',
      [words, `${long}b`, 'a\n', null],
      'its code is not of small letters, digits, dots and underscores, at most 63',
    ],
    ['of', [words, null], 'its of is not firm or platform'],
    ['class', [words, null], 'its class is not interactive, normal, bulk, import or reading'],
    ['runtime', [words, null], 'its runtime is not none, node or python'],
    [
      'role',
      [words, null],
      'its role is not job_interactive, job_normal, job_platform, job_bulk or import',
    ],
    ['maxCrashes', [0, 21, 1.5, '5', null], 'its maxCrashes is not a whole number from 1 to 20'],
    ['maxFailures', [0, 21, 1.5, '5', null], 'its maxFailures is not a whole number from 1 to 20'],
    ['purposeFrom', [words, null], 'its purposeFrom is not job or step'],
    [
      'ownerTable',
      [words, 'page', 'a.b.c', `a.${long}b`, null],
      'its ownerTable is not the name of a table with its schema',
    ],
    ['ownerKey', [words, 'a.b', `${long}b`, null], 'its ownerKey is not the name of a column'],
  ];
  assert.deepEqual(
    wrong.map(([field]) => field),
    Object.keys(right),
  );
  for (const [field, values, message] of wrong) {
    for (const value of values)
      await told([{ ...right, [field]: value }], `step kind 1: ${message}`);
  }
  // The longest that are right are taken by the table too.
  const rows = withKinds(kind(long, { ownerTable: `${long}.${long}`, ownerKey: long }));
  const database = await made();
  await applyRows(asMigration(database), rows, first);
  assert.deepEqual(await rowDifferences(asMigration(database), rows), []);
});

test('step kinds: a waiting step holds its kind by a reference, and a failed one holds nothing [ADR-014, LD-189]', async () => {
  const database = await made();
  await applyRows(
    asMigration(database),
    withKinds(kind('sample.firm'), kind('sample.platform', ofPlatform)),
    first,
  );
  const [ofStep, ofRun] = [/"step_waits_for_kind"/, /"platform_step_waits_for_kind"/];
  // A kind that is not on the list, and one of the other side.
  for (const code of ['sample.never', 'sample.platform']) {
    assert.throws(() => {
      queue(database, code, { id: '01' });
    }, ofStep);
  }
  for (const code of ['sample.never', 'sample.firm']) {
    assert.throws(() => {
      queue(database, code, { id: '01', of: run });
    }, ofRun);
  }

  queue(database, 'sample.firm', { id: '01' });
  queue(database, 'sample.platform', { id: '02', of: run, leased: true });
  // By hand, and not by the step of a release: nothing is counted here first.
  const removes = (code: string): string => `DELETE FROM ${table} WHERE code = '${code}'`;
  const turns = `BEGIN; ALTER TABLE ${table} DROP CONSTRAINT step_kind_of_platform;
                 UPDATE ${table} SET of = 'platform' WHERE code = 'sample.firm'`;
  assert.throws(() => server.sql(database, removes('sample.firm')), ofStep);
  assert.throws(() => server.sql(database, removes('sample.platform')), ofRun);
  assert.throws(() => server.sql(database, turns), ofStep);

  // The owner of the queue lets go of one by its failure, which the trigger allows.
  await connected(asMigration(database), async (client) => {
    await client.query(`SET ROLE ${queueOwner}`);
    for (const envelopes of ['queue.step', 'queue.platform_step']) {
      const { rows } = await client.query(
        `UPDATE ${envelopes} SET state = 'failed', failed_code = 'failures_used_up', failed_at = now(),
                lease_until = NULL, lease_hash = NULL RETURNING waits_kind, waits_of, waits_from`,
      );
      assert.deepEqual(rows, [{ waits_kind: null, waits_of: null, waits_from: null }]);
    }
  });
  server.sql(database, removes('sample.firm'));
  server.sql(database, removes('sample.platform'));
  assert.deepEqual(held(database), []);
});

/** What a step holds but its job, for a statement of a test. */
const columns = `class, runtime, step_kind, subject_kind, subject_id, step_key, priority, due_at,
                 crashes, failures, max_crashes, max_failures, state`;
const valuesOf = (code: string): string =>
  `'normal', 'none', '${code}', 'sample', uuidv7(), sha256(uuid_send(uuidv7())), 5, now(), 0, 0, 5, 3, 'ready'`;
const addStep = (code: string): string =>
  `INSERT INTO queue.step (firm_id, job_id, ${columns}) SELECT '${firmA}', '${jobA}', ${valuesOf(code)}`;
const addPlatformStep = (code: string): string =>
  `INSERT INTO queue.platform_step (platform_job_id, ${columns}) SELECT '${run}', ${valuesOf(code)}`;

test('step kinds: a step in an open transaction holds its kind: the release waits and is refused [ADR-014, LD-189]', async () => {
  const database = await made();
  const url = asMigration(database);
  const [ofFirm, ofRun] = [kind('sample.firm'), kind('sample.platform', ofPlatform)];
  await applyRows(url, withKinds(ofFirm, ofRun), first);
  const before = everything(database);
  const waits = `SELECT FROM pg_stat_activity
                  WHERE datname = '${database}' AND usename = 'rcm_migration' AND wait_event_type = 'Lock'`;
  for (const [adds, wanted] of [
    [addStep('sample.firm'), withKinds(ofRun)],
    [addPlatformStep('sample.platform'), withKinds(ofFirm)],
    // One that changes its side.
    [addStep('sample.firm'), withKinds(kind('sample.firm', ofPlatform), ofRun)],
    // And one that changes where its purpose is from, and nothing else.
    [addStep('sample.firm'), withKinds(kind('sample.firm', { purposeFrom: 'step' }), ofRun)],
  ] as const) {
    await connected(server.url(database), async (client) => {
      await client.query('BEGIN');
      await client.query(adds);
      const release = applyRows(url, wanted, second).then(
        () => 'done',
        (error: unknown) => error,
      );
      // Asked over one connection: a program that is started for each question takes most of
      // the time in which the release waits.
      await connected(server.url('postgres'), async (watch) => {
        const started = Date.now();
        while ((await watch.query(waits)).rowCount !== 1) {
          assert.ok(Date.now() - started < 1500, 'the release did not wait for the open insert');
          await pause(10);
        }
      });
      await client.query('COMMIT');
      refusedWith(
        'step kinds: while this ran, a step was queued of a kind that goes, or changes its side or where its purpose is from: run it again to read which',
      )(await release);
    });
    assert.deepEqual(everything(database), before);
    await assert.rejects(applyRows(url, wanted, second), /1 step waits/);
    server.sql(database, 'DELETE FROM queue.step; DELETE FROM queue.platform_step');
  }
  // One that is undone holds nothing.
  await connected(server.url(database), (client) =>
    inTransaction(client, () => client.query(addStep('sample.firm'))),
  );
  assert.equal((await applyRows(url, withKinds(), third)).stepKinds.removed, 2);
});

test('step kinds: the steps that wait for a kind are found through an index [ADR-014]', async () => {
  const database = await made();
  await applyRows(
    asMigration(database),
    withKinds(kind('sample.firm'), kind('sample.gone'), kind('sample.platform', ofPlatform)),
    first,
  );
  server.sql(
    database,
    `${addStep('sample.firm')} FROM generate_series(1, 20000);
     ${addPlatformStep('sample.platform')} FROM generate_series(1, 20000);
     ANALYZE queue.step; ANALYZE queue.platform_step`,
  );
  await connected(server.url(database), (client) =>
    inTransaction(client, async () => {
      const removal = `DELETE FROM ${table} WHERE code = 'sample.gone'`;
      assert.equal((await client.query(removal)).rowCount, 1);
      const { rows } = await client.query(
        `SELECT pg_stat_get_xact_numscans('queue.step_waiting'::regclass) > 0 AS step,
                pg_stat_get_xact_numscans('queue.platform_step_waiting'::regclass) > 0 AS platform,
                pg_stat_get_xact_numscans('queue.step'::regclass)::integer AS steps,
                pg_stat_get_xact_numscans('queue.platform_step'::regclass)::integer AS runs`,
      );
      assert.deepEqual(rows, [{ step: true, platform: true, steps: 0, runs: 0 }]);
    }),
  );
});

test('step kinds: the migration of the reference refuses a table that holds a step [ADR-041, LD-189]', async () => {
  const from = '20261228030000_no_step_yet.sql';
  const folder = mkdtempSync(join(tmpdir(), 'step-kinds-'));
  try {
    for (const name of readdirSync(migrationsFolder).filter((one) => one < from)) {
      if (name.endsWith('.sql')) copyFileSync(join(migrationsFolder, name), join(folder, name));
    }
    writeFileSync(
      join(folder, 'exceptions.json'),
      JSON.stringify(readExceptions(migrationsFolder).filter(({ file }) => file < from)),
    );
    const database = server.createDatabase();
    server.sql(database, renderBootstrap(owners, logins));
    const url = asMigration(database);
    await migrate({ url, folder });
    server.sql(database, beforeTimeZones(work));
    // One that waits, and one that has failed.
    for (const step of [
      { id: '01', of: jobB },
      { id: '01', of: run, failed: true },
    ]) {
      queue(database, 'sample.kind', step);
      await assert.rejects(migrate({ url, folder: migrationsFolder }), { code: '55000' });
      assert.equal(
        server.sql(
          database,
          `SELECT count(*) FROM platform.schema_migration WHERE name >= '${from}'`,
        ),
        '0',
      );
      finish(database, '01');
    }
    await migrate({ url, folder: migrationsFolder });
    assert.deepEqual(await catalogueDifferences(server.url(database)), []);
  } finally {
    rmSync(folder, { recursive: true });
  }
});
