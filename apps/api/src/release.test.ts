import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import {
  access as productAccess,
  catalogue,
  defineAction,
  permissionOfReferenceDocument,
  permissionOfRestrictedKind,
  rows,
  stepKindList,
  stepKindRows,
  stepKinds as productStepKinds,
  type Access,
  type Permission,
  type StepKind,
} from '@rcm/catalogue';
import {
  emailTemplate,
  inAppTemplate,
  noticeCatalogue,
  notices,
  type NoticeKind,
} from '@rcm/notices';
import { rowDifferences, tables } from '@rcm/schema';
import { startServer } from '@rcm/test-db';
import { productDatabase } from '@rcm/test-product';
import { actions as productActions } from './actions.ts';
import { operations as productOperations } from './operations.ts';
import { runRelease, type Lists } from './release-run.ts';
import { sampleActions, sampleOperations } from './test-support/samples.ts';

const server = startServer();
after(() => {
  server.stop();
});

const migrationAddress = 'RCM_DATABASE_MIGRATION_URL';
const timeLimit = 'RCM_DATABASE_TIME_LIMIT_SECONDS';
const [first, second] = ['a1b2c3d4e5f6', '0123456789abcdef0123456789abcdef01234567'];
const sampleKind: StepKind = {
  code: 'sample.note_reading',
  of: 'platform',
  class: 'reading',
  runtime: 'python',
  role: 'job_platform',
  maxCrashes: 5,
  maxFailures: 3,
  purposeFrom: 'job',
  owner: { table: 'identity.job', key: 'id' },
};
const samplePermission = (name: string): Permission => ({
  ...{ name, group: 'work', dataClass: 'C3', grantable: 'yes', agent: false, allows: 'Invented' },
  secondPerson: false,
});
/** The product with the permissions of the samples, which no role holds. */
const sampleAccess: Access = {
  ...productAccess,
  permissions: [
    ...productAccess.permissions,
    samplePermission('sample.note.add'),
    samplePermission('sample.note.read'),
  ],
};
const samples: Lists = {
  operations: [...productOperations, ...sampleOperations],
  actions: [...productActions, ...sampleActions],
  stepKinds: [sampleKind],
  access: sampleAccess,
  notices,
};

interface Answer {
  code: number | null;
  out: string[];
  err: string[];
}
const host = new URL(server.url('any'));
/** Stands where a password stands. Made at each run, so that no such value is in a file. */
const hidden = `kept${randomBytes(9).toString('hex')}`;

/** Every case goes through here, so the whole output of every case is searched. */
function searched(code: number | null, out: string, err: string): Answer {
  const all = `${out}${err}`;
  for (const told of [/postgres(?:ql)?:/i, /127\.0\.0\.1|localhost/, /@/, new RegExp(hidden)]) {
    assert.doesNotMatch(all, told);
  }
  assert.doesNotMatch(all, new RegExp(`\\b${host.port}\\b`));
  const lines = (text: string): string[] => {
    assert.ok(text === '' || text.endsWith('\n'), 'the last line is not ended');
    return text.split('\n').slice(0, -1);
  };
  return { code, out: lines(out), err: lines(err) };
}

async function release(
  words: string[],
  environment: Record<string, string | undefined>,
  lists?: Lists,
): Promise<Answer> {
  let [out, err] = ['', ''];
  const output = {
    stdout: { write: (text: string) => (out += text) },
    stderr: { write: (text: string) => (err += text) },
  };
  return searched(await runRelease(words, environment, output, lists), out, err);
}

/** The program itself, with these variables and no other. */
async function asProcess(words: string[], environment: Record<string, string>): Promise<Answer> {
  const entry = join(import.meta.dirname, 'release.ts');
  const child = spawn(process.execPath, [entry, ...words], { env: environment, timeout: 60_000 });
  let [out, err] = ['', ''];
  child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
  await once(child, 'close');
  return searched(child.exitCode, out, err);
}

const done = (...out: string[]): Answer => ({ code: 0, out, err: [] });
const failed = (code: number, ...err: string[]): Answer => ({ code, out: [], err });
const same = done('check: no difference');
const usage = failed(2, 'release: give one word: apply or check');

const environmentOf = (database: string, build = first): Record<string, string> => ({
  [migrationAddress]: server.url(database, 'rcm_migration'),
  BUILD: build,
});
const held = (database: string): string =>
  [
    ...['platform.operation', 'audit.action', 'queue.step_kind', 'notice.kind_recipient'],
    ...['permission_key', 'permission', 'role_key', 'role', 'role_permission'].map(
      (table) => `identity.${table}`,
    ),
  ]
    .map((table) => server.sql(database, `SELECT xmin, t FROM ${table} AS t ORDER BY t::text`))
    .join('\n');

test('release rows: a release brings the lists of the product into a new database [ADR-006]', async () => {
  const database = await productDatabase(server);
  const environment = environmentOf(database);
  const count = productOperations.length;
  const answer = await asProcess(['apply'], environment);
  assert.deepEqual(
    answer,
    done(
      'apply: permissions: 253 added, 0 replaced, 0 withdrawn, 0 left',
      'apply: roles: 14 added, 0 replaced, 0 left',
      `apply: actions: ${String(productActions.length - 2)} added, 0 extended, 0 retired, 2 left`,
      `apply: operations: ${String(count)} added, 0 changed, 0 removed, 0 left`,
      `apply: step kinds: ${String(productStepKinds.length)} added, 0 changed, 0 removed, 0 left`,
      'apply: notice recipients: 4 added, 0 withdrawn, 0 left',
    ),
  );
  assert.deepEqual(await asProcess(['check'], environment), same);
  // Without other lists it is the same command.
  assert.deepEqual(await release(['check'], environment), same);
  // Every version is the first, in force, and of the release that brought it.
  for (const [table, count] of [
    ['permission', 253],
    ['role', 14],
  ] as const) {
    assert.equal(
      server.sql(
        database,
        `SELECT version, state, release, count(*) FROM identity.${table} GROUP BY 1, 2, 3`,
      ),
      `1|in_force|${first}|${String(count)}`,
    );
    assert.equal(server.sql(database, `SELECT count(*) FROM identity.${table}_key`), String(count));
  }
  assert.equal(
    server.sql(
      database,
      `SELECT count(*), count(*) FILTER (WHERE second_person) FROM identity.role_permission`,
    ),
    '592|79',
  );
  // Counted in the matrix of the requirements: the widest mark that a role of a firm has.
  assert.equal(
    server.sql(
      database,
      `SELECT string_agg(coalesce(widest_scope, 'none') || ' ' || held, ', ' ORDER BY widest_scope)
         FROM (SELECT widest_scope, count(*) AS held FROM identity.permission GROUP BY 1) AS width`,
    ),
    'assigned 126, firm 71, own 7, team 1, none 48',
  );
  // Those that one administrator gives to nobody.
  assert.equal(
    server.sql(database, `SELECT count(*) FROM identity.permission WHERE second_person`),
    '66',
  );
  const before = held(database);
  assert.deepEqual(
    await release(['apply'], environmentOf(database, second)),
    done(
      'apply: permissions: 0 added, 0 replaced, 0 withdrawn, 253 left',
      'apply: roles: 0 added, 0 replaced, 14 left',
      `apply: actions: 0 added, 0 extended, 0 retired, ${String(productActions.length)} left`,
      `apply: operations: 0 added, 0 changed, 0 removed, ${String(count)} left`,
      `apply: step kinds: 0 added, 0 changed, 0 removed, ${String(productStepKinds.length)} left`,
      'apply: notice recipients: 0 added, 0 withdrawn, 4 left',
    ),
  );
  assert.equal(held(database), before);
});

test('release rows: a release brings the operations of the files and their actions [ADR-006, FR-P4-001]', async () => {
  const database = await productDatabase(server);
  const environment = environmentOf(database);
  const answer = await release(['check'], environment);
  assert.deepEqual(
    [
      answer.code,
      answer.err.filter((line) => /(?:action|operation|kind) missing: file\./.test(line)),
    ],
    [
      1,
      [
        'check: action missing: file.check_failed',
        'check: action missing: file.check_waiting',
        'check: action missing: file.checked',
        'check: action missing: file.downloaded',
        'check: action missing: file.given_up',
        'check: action missing: file.read',
        'check: action missing: file.read_failed',
        'check: action missing: file.read_released',
        'check: action missing: file.received',
        'check: action missing: file.refused',
        'check: action missing: file.upload.begun',
        'check: action missing: file.upload.cancelled',
        'check: action missing: file.upload.viewed',
        'check: operation missing: file.check',
        'check: operation missing: file.download.send',
        'check: operation missing: file.download.take',
        'check: operation missing: file.download.ticket',
        'check: operation missing: file.download.withhold',
        'check: operation missing: file.give_up',
        'check: operation missing: file.read',
        'check: operation missing: file.upload.begin',
        'check: operation missing: file.upload.cancel',
        'check: operation missing: file.upload.chunk',
        'check: operation missing: file.upload.complete',
        'check: operation missing: file.upload.view',
        'check: step kind missing: file.check',
        'check: step kind missing: file.read',
      ],
    ],
  );
  assert.equal((await release(['apply'], environment)).code, 0);
  assert.deepEqual(await release(['check'], environment), same);
  assert.equal(
    server.sql(
      database,
      `SELECT string_agg(code || ' ' || class, ',' ORDER BY code) FROM audit.action
        WHERE code LIKE 'file.%'`,
    ),
    'file.checked change,file.check_failed other,file.check_waiting other,file.downloaded export,file.given_up change,file.read change,file.read_failed other,file.read_released change,file.received change,file.refused change,file.upload.begun change,file.upload.cancelled change,file.upload.viewed view',
  );
  assert.equal(
    server.sql(
      database,
      `SELECT string_agg(name, ',' ORDER BY name) FROM platform.operation
        WHERE permissions = '{file.upload}'`,
    ),
    'file.check,file.read,file.upload.begin,file.upload.cancel,file.upload.chunk,file.upload.complete,file.upload.view',
  );
});

test('release rows: a release brings whom the ready kinds of notice tell, and refuses one that nobody can work out [FR-P5-001, LD-224]', async () => {
  const database = await productDatabase(server);
  const environment = environmentOf(database);
  const missing = ['NT-02 1 user', 'NT-04 1 other_firm_administrators'].concat(
    ['other_firm_administrators', 'user'].map((who) => `NT-09 1 ${who}`),
  );
  const answer = await release(['check'], environment);
  assert.deepEqual(
    answer.err.filter((line) => line.includes('notice recipient')),
    missing.map((name) => `check: notice recipient missing: ${name}`),
  );
  assert.equal((await release(['apply'], environment)).code, 0);
  const standing = (): string =>
    server.sql(
      database,
      `SELECT concat_ws(' ', kind_code, rule_no, recipient, state, release)
         FROM notice.kind_recipient ORDER BY kind_code, recipient, id`,
    );
  assert.equal(standing(), missing.map((name) => `${name} in_force ${first}`).join('\n'));

  // A kind that is given its wording before the database knows whom it tells.
  const wording = {
    inApp: inAppTemplate({ title: 'A title', line: 'A line.' }),
    email: emailTemplate({ reader: 'user', subject: 'A subject', text: 'A text.' }),
  };
  const withReady = (code: string): Lists => ({
    ...{ operations: productOperations, actions: productActions, stepKinds: productStepKinds },
    access: productAccess,
    notices: noticeCatalogue(
      notices.kinds.map((kind): NoticeKind => (kind.code === code ? { ...kind, wording } : kind)),
    ),
  });
  const before = held(database);
  for (const [code, why] of [
    ['NT-14', 'NT-14 tells lead, whom the database cannot work out yet'],
    ['NT-10', 'NT-10 has a chain, which nothing runs yet'],
  ] as const) {
    for (const word of ['apply', 'check']) {
      const { code: ended, err } = await release([word], environment, withReady(code));
      assert.equal(ended, 2);
      assert.equal(err.length, 1);
      assert.match(err[0] ?? '', new RegExp(`the list is refused: notice recipient \\d+: ${why}$`));
    }
  }
  assert.equal(held(database), before);

  // One rule less: the row is withdrawn, and stays.
  const fewer: Lists = {
    ...withReady('none'),
    notices: noticeCatalogue(
      notices.kinds.map((kind): NoticeKind =>
        kind.code === 'NT-09' ? { ...kind, rules: [{ to: [{ who: 'user' }], chain: null }] } : kind,
      ),
    ),
  };
  assert.deepEqual(await release(['check'], environment, fewer), {
    ...failed(1, `check: notice recipient not in the list: ${missing[2] ?? ''}`),
  });
  const { out } = await release(['apply'], environmentOf(database, second), fewer);
  assert.equal(out.at(-1), 'apply: notice recipients: 0 added, 1 withdrawn, 3 left');
  assert.ok(standing().includes(`${missing[2] ?? ''} withdrawn ${first}`));
});

test('release rows: the command says what it did, what differs and what it refuses [NFR-OPS]', async () => {
  const database = await productDatabase(server);
  const environment = environmentOf(database);
  assert.equal((await release(['apply'], environment)).code, 0);
  assert.deepEqual(
    await release(['check'], environment, samples),
    failed(
      1,
      'check: action missing: note.added',
      'check: action missing: note.viewed',
      'check: operation missing: sample.note_add',
      'check: operation missing: sample.note_fail',
      'check: operation missing: sample.note_portal',
      'check: operation missing: sample.note_read',
      'check: operation missing: sample.note_refuse',
      'check: operation missing: sample.note_wait',
      'check: step kind missing: sample.note_reading',
      'check: step kind not in the list: file.check',
      'check: step kind not in the list: file.read',
      'check: permission missing: sample.note.add',
      'check: permission missing: sample.note.read',
    ),
  );
  assert.deepEqual(
    await release(['apply'], environment, samples),
    done(
      'apply: permissions: 2 added, 0 replaced, 0 withdrawn, 253 left',
      'apply: roles: 0 added, 0 replaced, 14 left',
      'apply: actions: 2 added, 0 extended, 0 retired, 40 left',
      'apply: operations: 6 added, 0 changed, 0 removed, 39 left',
      'apply: step kinds: 1 added, 0 changed, 2 removed, 0 left',
      'apply: notice recipients: 0 added, 0 withdrawn, 4 left',
    ),
  );
  assert.deepEqual(await release(['check'], environment, samples), same);
  assert.equal(
    server.sql(
      database,
      "SELECT permissions, agent_tool_kind IS NULL, release FROM platform.operation WHERE name = 'sample.note_add'",
    ),
    `{sample.note.add}|t|${first}`,
  );

  // The product without the samples: its operations go, and its actions may not.
  const before = held(database);
  assert.deepEqual(
    await release(['apply'], environmentOf(database, second)),
    failed(
      1,
      'apply: action note.added: it is not on the list any more: declare it with retired: true',
      'apply: action note.viewed: it is not on the list any more: declare it with retired: true',
    ),
  );
  assert.equal(held(database), before);
  const retired: Lists = {
    operations: productOperations,
    stepKinds: [],
    access: productAccess,
    notices,
    actions: [
      ...productActions,
      defineAction({ code: 'note.viewed', class: 'view', detailKeys: ['kind'], retired: true }),
      defineAction({ code: 'note.added', class: 'change', detailKeys: ['replay'], retired: true }),
    ],
  };
  assert.deepEqual(
    await release(['apply'], environmentOf(database, second), retired),
    done(
      'apply: permissions: 0 added, 0 replaced, 2 withdrawn, 253 left',
      'apply: roles: 0 added, 0 replaced, 14 left',
      'apply: actions: 0 added, 1 extended, 2 retired, 40 left',
      'apply: operations: 0 added, 0 changed, 6 removed, 39 left',
      'apply: step kinds: 0 added, 0 changed, 1 removed, 0 left',
      'apply: notice recipients: 0 added, 0 withdrawn, 4 left',
    ),
  );
  assert.deepEqual(await release(['check'], environment, retired), same);
});

test('release rows: each wrong use has its exit code, and says no address [NFR-OPS]', async () => {
  const database = await productDatabase(server);
  assert.equal((await release(['apply'], environmentOf(database))).code, 0);
  const environment = environmentOf(database);
  const before = held(database);
  for (const words of [[], [''], ['up'], ['toString'], ['apply', 'check'], ['check', '']]) {
    assert.deepEqual(await release(words, environment), usage);
  }
  // The program ends with the code of its word.
  assert.deepEqual(await asProcess(['up'], environment), usage);

  // Only a commit is a release. The check needs none.
  const noCommit = failed(2, 'apply: BUILD must hold the hash of the commit that is released');
  for (const build of ['dev', '', 'a1b2c3', 'A1B2C3D', `${first}\n`, hidden, undefined]) {
    assert.deepEqual(await release(['apply'], { ...environment, BUILD: build }), noCommit);
    assert.deepEqual(await release(['check'], { ...environment, BUILD: build }), same);
  }

  const wrong: Lists = {
    operations: [...sampleOperations, { name: `Not A Name ${hidden}` }],
    actions: [...samples.actions, null],
    stepKinds: [],
    access: sampleAccess,
    notices,
  };
  const registry = catalogue(wrong.operations, wrong.actions);
  assert.ok(!registry.ok);
  const count = String(registry.problems.length);
  for (const word of ['apply', 'check']) {
    assert.deepEqual(
      await release([word], environment, wrong),
      failed(
        2,
        `${word}: the lists of operations and actions have ${count} problems: \`pnpm check\` names them`,
      ),
    );
    const asOther = failed(2, `${word}: ${migrationAddress} must name the role rcm_migration`);
    for (const login of ['rcm_application', 'rcm_emergency']) {
      const address = server.url(database, login);
      assert.deepEqual(
        await release([word], { ...environment, [migrationAddress]: address }),
        asOther,
      );
    }
    for (const address of [undefined, '', `postgres://rcm_migration:${hidden}@127.0.0.1:1`]) {
      assert.deepEqual(
        await release([word], { ...environment, [migrationAddress]: address }),
        failed(
          2,
          `${word}: ${migrationAddress} must hold the address of the database, with a role and a database in it`,
        ),
      );
    }
    assert.deepEqual(
      await release([word], { ...environment, [timeLimit]: '0' }),
      failed(2, `${word}: ${timeLimit} must be a whole number from 1 to 3600, or not be set`),
    );
    const nowhere = `postgres://rcm_migration:${hidden}@127.0.0.1:1/rcm`;
    assert.deepEqual(
      await release([word], { ...environment, [migrationAddress]: nowhere }),
      failed(
        3,
        `${word}: the database could not be reached: see that it runs and that the address is right`,
      ),
    );
  }
  // The catalogue takes more operations than the step does: the list is at fault, and not
  // the database.
  const portal = sampleOperations.at(-1);
  const many = [
    ...productOperations,
    ...Array.from({ length: 5001 }, (_, n) => ({ ...portal, name: `sample.op_${String(n)}` })),
  ];
  assert.ok(catalogue(many, productActions).ok);
  for (const word of ['apply', 'check']) {
    assert.deepEqual(
      await release([word], environment, {
        operations: many,
        actions: productActions,
        stepKinds: [],
        access: sampleAccess,
        notices,
      }),
      failed(2, `${word}: the list is refused: there are more than 5000 operations`),
    );
  }
  // A superuser may look and may not write.
  const asSuperuser = { ...environment, [migrationAddress]: server.url(database) };
  assert.deepEqual(
    await release(['apply'], asSuperuser),
    failed(2, `apply: ${migrationAddress} must name the role rcm_migration`),
  );
  assert.deepEqual(await release(['check'], asSuperuser), same);
  assert.equal(held(database), before);

  // Before `migrate` there is no list: the code of the database, and nothing made.
  const early = server.createDatabase();
  const { code } = await release(['apply'], environmentOf(early));
  assert.equal(code, 3);
});

test('release rows: what does not end is ended, and leaves nothing [NFR-OPS]', async () => {
  const database = await productDatabase(server);
  const environment = environmentOf(database);
  const before = held(database);
  const sql = (text: string): string => server.sql(database, text);
  // The step rests in its last stage.
  sql(`CREATE FUNCTION public.rests() RETURNS trigger LANGUAGE plpgsql
         AS $$ BEGIN PERFORM pg_catalog.pg_sleep(45); RETURN NULL; END $$;
       CREATE TRIGGER rests AFTER INSERT ON platform.operation
         EXECUTE FUNCTION public.rests()`);
  assert.deepEqual(
    await release(['apply'], { ...environment, [timeLimit]: '3' }, samples),
    failed(
      3,
      `apply: stopped, because its 3 seconds are over (${timeLimit}): see what the database waits for, then run again`,
    ),
  );

  // The server ends the connection. What was ended before is gone by then.
  const resting = "datname = current_database() AND wait_event = 'PgSleep'";
  const isResting = (): boolean =>
    sql(`SELECT count(*) FROM pg_stat_activity WHERE ${resting}`) === '1';
  const comes = async (wanted: boolean): Promise<void> => {
    const deadline = Date.now() + 30_000;
    while (isResting() !== wanted) {
      assert.ok(Date.now() < deadline, `it did not become ${String(wanted)}`);
      await pause(50);
    }
  };
  await comes(false);
  const step = release(['apply'], environment, samples);
  await comes(true);
  // Beside it another step waits for half of its time.
  assert.deepEqual(
    await release(['apply'], { ...environment, [timeLimit]: '8' }, samples),
    failed(4, 'apply: another run holds the database: wait until it has ended, then run again'),
  );
  sql(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE ${resting}`);
  const { code, out, err } = await step;
  assert.deepEqual([code, out, err.length], [3, [], 1]);
  sql('DROP TRIGGER rests ON platform.operation');
  assert.equal(held(database), before);

  assert.equal((await release(['apply'], environment, samples)).code, 0);
  assert.deepEqual(await release(['check'], environment, samples), same);
});

test('release rows: a check that waits for a lock is cut when its time is over [NFR-OPS]', async (t) => {
  const database = await productDatabase(server);
  assert.equal((await release(['apply'], environmentOf(database))).code, 0);
  const sql = (text: string): string => server.sql(database, text);
  const comes = async (condition: string): Promise<void> => {
    const deadline = Date.now() + 30_000;
    while (sql(`SELECT ${condition}`) !== 't') {
      assert.ok(Date.now() < deadline, `it did not come: ${condition}`);
      await pause(50);
    }
  };
  // Holds the table until its input ends.
  const holder = spawn(
    process.env.CONTAINER_CLI ?? 'docker',
    [
      'exec',
      '--interactive',
      server.container,
      'psql',
      '--host=127.0.0.1',
      '--username=postgres',
    ].concat([`--dbname=${database}`, '--no-psqlrc', '--quiet']),
    { stdio: ['pipe', 'ignore', 'ignore'], timeout: 120_000 },
  );
  t.after(() => holder.kill());
  holder.stdin.write('BEGIN;\nLOCK TABLE platform.operation IN ACCESS EXCLUSIVE MODE;\n');
  const lockOf = "FROM pg_locks WHERE relation = 'platform.operation'::regclass";
  await comes(`EXISTS (SELECT ${lockOf} AND granted)`);

  // The login waits two seconds for a lock, and this one for longer than the test waits for it.
  const address = new URL(server.url(database, 'rcm_migration'));
  address.searchParams.set('options', '-c lock_timeout=60000');
  const answer = await release(['check'], {
    [migrationAddress]: address.href.replaceAll('+', '%20'),
    [timeLimit]: '3',
  });
  assert.deepEqual(
    answer,
    failed(
      3,
      `check: stopped, because its 3 seconds are over (${timeLimit}): see what the database waits for, then run again`,
    ),
  );
  // Nothing of it goes on waiting: its connection was cut.
  await comes("NOT EXISTS (SELECT FROM pg_stat_activity WHERE usename = 'rcm_migration')");
  assert.equal(sql(`SELECT count(*) ${lockOf} AND granted`), '1');
  holder.stdin.end();
  await once(holder, 'close');
  assert.deepEqual(await release(['check'], environmentOf(database)), same);
});

test('release rows: the database takes the names that the catalogue takes, and no longer one [ADR-006]', async () => {
  // Nobody is there: a name that is taken is told only that the database was not reached.
  const nowhere = 'postgres://rcm_migration@127.0.0.1:1/nothing';
  const part = (length: number): string => 'n'.repeat(length);
  const longest = `${part(32)}.${part(20)}.${part(9)}`;
  assert.equal(longest.length, 63);
  const [entry] = sampleOperations;
  const isTaken = async (name: string): Promise<[boolean, boolean]> => {
    const byCatalogue = catalogue([{ ...entry, name }], sampleActions.slice(0, 1)).ok;
    const row = { name, permissions: [], agentToolKind: null };
    const error: unknown = await rowDifferences(nowhere, {
      operations: [row],
      actions: [],
      stepKinds: [],
    }).catch((thrown: unknown) => thrown);
    assert.ok(error instanceof Error);
    return [byCatalogue, !(error instanceof TypeError)];
  };
  for (const name of [longest, 'a.b', `a.${part(32)}`, 'a.b.c.d', 'a_.b1']) {
    assert.deepEqual(await isTaken(name), [true, true], name);
  }
  for (const name of [`${longest}n`, 'a', `a.${part(33)}`, 'a.b.c.d.e', 'a.b__c', 'a.B', 'a.1']) {
    assert.deepEqual(await isTaken(name), [false, false], name);
  }
  // The same number of permissions, too.
  const isTakenWith = async (count: number): Promise<[boolean, boolean]> => {
    const codes = Array.from({ length: count }, (_, n) => `sample.may_${String(n)}`);
    const byCatalogue = catalogue(
      [{ ...entry, permission: { anyOf: codes } }],
      sampleActions.slice(0, 1),
    ).ok;
    const row = { name: 'a.b', permissions: codes, agentToolKind: null };
    const error: unknown = await rowDifferences(nowhere, {
      operations: [row],
      actions: [],
      stepKinds: [],
    }).catch((thrown: unknown) => thrown);
    return [byCatalogue, !(error instanceof TypeError)];
  };
  assert.deepEqual(await isTakenWith(10), [true, true]);
  assert.deepEqual(await isTakenWith(11), [false, false]);
  // And what it gives for its own lists is of the form that the step asks for.
  const registry = catalogue(samples.operations, samples.actions);
  assert.ok(registry.ok);
  const stepKinds = stepKindRows(
    stepKindList(
      samples.stepKinds,
      tables.map(({ name }) => name),
    ),
  );
  await assert.rejects(
    rowDifferences(nowhere, { ...rows(registry), stepKinds }),
    /could not be reached/,
  );
});

test('release rows: a kind of step that is wrong or whose step waits stops the release [ADR-014, LD-188]', async () => {
  const database = await productDatabase(server);
  const environment = environmentOf(database);
  assert.equal((await release(['apply'], environment, samples)).code, 0);
  const before = held(database);
  // Its durable row is of a table that the product does not declare.
  const { owner, ...ownerless } = sampleKind;
  for (const wrong of [{ ...ownerless, owner: { ...owner, table: 'sample.note' } }, ownerless]) {
    const lists = {
      ...samples,
      stepKinds: [wrong, { ...sampleKind, code: `Not ${hidden}`, of: hidden }],
    };
    for (const word of ['apply', 'check']) {
      assert.deepEqual(
        await release([word], environment, lists),
        failed(2, `${word}: the list of step kinds has 3 problems: \`pnpm check\` names them`),
      );
    }
  }

  server.sql(
    database,
    `INSERT INTO identity.platform_job (id, purpose, run_key, state, recurring)
     VALUES ('0193a000-0000-7000-8000-0000000000e1', 'metering', decode(repeat('0b', 32), 'hex'), 'queued', true);
     INSERT INTO queue.platform_step
       (platform_job_id, class, runtime, step_kind, subject_kind, subject_id, step_key, priority,
        due_at, crashes, failures, max_crashes, max_failures, state)
     VALUES ('0193a000-0000-7000-8000-0000000000e1', 'reading', 'python', 'sample.note_reading', 'sample',
             '0193a000-0000-7000-8000-000000000051', decode(repeat('01', 32), 'hex'), 5,
             '2027-01-04T12:00:00Z', 0, 0, 5, 3, 'ready')`,
  );
  const without = { ...samples, stepKinds: [] };
  assert.deepEqual(
    await release(['apply'], environmentOf(database, second), without),
    failed(
      1,
      'apply: step kind sample.note_reading: it is not on the list any more and 1 step waits: keep it until none waits',
    ),
  );
  assert.equal(held(database), before);
  assert.deepEqual(
    await release(['check'], environment, without),
    failed(1, 'check: step kind not in the list: sample.note_reading'),
  );
  server.sql(database, 'DELETE FROM queue.platform_step');
  assert.equal((await release(['apply'], environmentOf(database, second), without)).code, 0);
  assert.deepEqual(await release(['check'], environment, without), same);
});

test('release access: a release never goes without its permissions, and not with a wrong list [SR-P2-052, LD-217]', async () => {
  const database = await productDatabase(server);
  const environment = environmentOf(database);
  const before = held(database);
  const { access, ...others } = samples;
  assert.equal(access, sampleAccess);
  // @ts-expect-error: the lists of a release hold the permissions and roles, or do not compile.
  const without: Lists = others;
  for (const word of ['apply', 'check']) {
    const { code, out } = await release([word], environment, without);
    assert.deepEqual([code === 0, out], [false, []], word);
  }
  const wrong: Lists = {
    ...samples,
    access: { ...sampleAccess, roles: sampleAccess.roles.slice(1), permissions: [] },
  };
  for (const word of ['apply', 'check']) {
    assert.deepEqual(
      await release([word], environment, wrong),
      failed(
        2,
        `${word}: the lists of permissions and roles have 593 problems: \`pnpm check\` names them`,
      ),
    );
  }
  // The operations of the samples ask for what is no permission of the product.
  const unknown = await release(['apply'], environment, { ...samples, access: productAccess });
  assert.equal(unknown.code, 1);
  assert.ok(
    unknown.err.includes(
      'apply: operation sample.note_add: it asks for sample.note.add, which is no permission of the list',
    ),
  );
  assert.equal(held(database), before);
  const checked = await release(['check'], environment, { ...samples, access: productAccess });
  assert.ok(
    checked.err.includes('check: operation names no permission: sample.note_add sample.note.add'),
  );
});

test('release access: every permission that the product asks for is one of its permissions [FR-P2-020, LD-217]', async () => {
  const database = await productDatabase(server);
  const registry = catalogue(productOperations, productActions);
  assert.ok(registry.ok);
  /** What the functions and the policies of the database ask for by its name. */
  const asked = server.sql(
    database,
    `SELECT DISTINCT found[1]
       FROM (SELECT coalesce(prosrc, '') || coalesce(pg_get_functiondef(oid), '') AS text
               FROM pg_proc WHERE prokind = 'f' AND pronamespace::regnamespace::text !~ '^(pg_|information_schema)'
             UNION ALL
             SELECT concat_ws(' ', qual, with_check) FROM pg_policies) AS source,
            regexp_matches(text, 'scope_(?:has|reaches)\\(\\s*''([^'']*)''', 'g') AS found`,
  );
  const codes = {
    operations: rows(registry).operations.flatMap(({ permissions }) => permissions),
    tables: tables.flatMap(({ shape }) => (shape.by === 'firm' ? [shape.permission] : [])),
    kinds: [...Object.values(permissionOfRestrictedKind), permissionOfReferenceDocument],
    database: asked.split('\n'),
  };
  const known = new Set(productAccess.permissions.map(({ name }) => name));
  for (const [place, named] of Object.entries(codes)) {
    // Each of them asks for some: a place where none is found was not read.
    assert.ok(named.length > 1, place);
    assert.deepEqual(
      named.filter((code) => !known.has(code)),
      [],
      place,
    );
  }
  assert.ok(codes.database.includes('file.classify.confirm'));
});

test('release access: the time of a first run and of one that changes nothing is printed [NFR-OPS]', async (t) => {
  const database = await productDatabase(server);
  for (const what of ['a first run', 'a run that changes nothing']) {
    const begun = performance.now();
    assert.equal((await release(['apply'], environmentOf(database))).code, 0);
    t.diagnostic(`${what}: ${(performance.now() - begun).toFixed(0)} ms`);
  }
});

test('step kinds: the durable row of every kind of the product is found by a column that is there [ADR-014]', async () => {
  const database = await productDatabase(server);
  /** The kinds whose table does not have the column that they name. */
  const withoutColumn = (kinds: readonly StepKind[]): string[] =>
    kinds
      .filter(
        ({ owner }) =>
          server.sql(
            database,
            `SELECT count(*) FROM information_schema.columns
              WHERE table_schema || '.' || table_name = '${owner.table}'
                AND column_name = '${owner.key}'`,
          ) !== '1',
      )
      .map(({ code }) => code);
  const named = (code: string, table: string, key: string): StepKind => ({
    ...sampleKind,
    code,
    owner: { table, key },
  });
  assert.deepEqual(
    withoutColumn([
      sampleKind,
      named('sample.no_column', 'identity.job', 'step_key'),
      named('sample.of_another', 'identity.job', 'run_key'),
      named('sample.run', 'identity.platform_job', 'run_key'),
      named('sample.no_table', 'identity.jobs', 'id'),
    ]),
    ['sample.no_column', 'sample.of_another', 'sample.no_table'],
  );
  assert.deepEqual(withoutColumn(productStepKinds), []);
});

test('step kinds: every kind of the product is declared right [ADR-014]', () => {
  // The command says how many problems there are, and this which.
  const names = tables.map(({ name }) => name);
  assert.deepEqual(stepKindList(productStepKinds, names), productStepKinds);
});
