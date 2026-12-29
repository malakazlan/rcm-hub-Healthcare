import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import {
  catalogue,
  defineAction,
  rows,
  stepKindList,
  stepKindRows,
  stepKinds as productStepKinds,
  type StepKind,
} from '@rcm/catalogue';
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
const samples: Lists = {
  operations: [...productOperations, ...sampleOperations],
  actions: [...productActions, ...sampleActions],
  stepKinds: [sampleKind],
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
  ['platform.operation', 'audit.action', 'queue.step_kind']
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
      `apply: actions: ${String(productActions.length - 1)} added, 0 extended, 0 retired, 1 left`,
      `apply: operations: ${String(count)} added, 0 changed, 0 removed, 0 left`,
      `apply: step kinds: ${String(productStepKinds.length)} added, 0 changed, 0 removed, 0 left`,
    ),
  );
  assert.deepEqual(await asProcess(['check'], environment), same);
  // Without other lists it is the same command.
  assert.deepEqual(await release(['check'], environment), same);
  const before = held(database);
  assert.deepEqual(
    await release(['apply'], environmentOf(database, second)),
    done(
      `apply: actions: 0 added, 0 extended, 0 retired, ${String(productActions.length)} left`,
      `apply: operations: 0 added, 0 changed, 0 removed, ${String(count)} left`,
      `apply: step kinds: 0 added, 0 changed, 0 removed, ${String(productStepKinds.length)} left`,
    ),
  );
  assert.equal(held(database), before);
});

test('release rows: a release brings the operations of the files and their actions [ADR-006, FR-P4-001]', async () => {
  const database = await productDatabase(server);
  const environment = environmentOf(database);
  const answer = await release(['check'], environment);
  assert.deepEqual(
    [answer.code, answer.err.filter((line) => line.includes('missing: file.'))],
    [
      1,
      [
        'check: action missing: file.check_failed',
        'check: action missing: file.check_waiting',
        'check: action missing: file.checked',
        'check: action missing: file.downloaded',
        'check: action missing: file.given_up',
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
        'check: operation missing: file.upload.begin',
        'check: operation missing: file.upload.cancel',
        'check: operation missing: file.upload.chunk',
        'check: operation missing: file.upload.complete',
        'check: operation missing: file.upload.view',
        'check: step kind missing: file.check',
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
    'file.checked change,file.check_failed other,file.check_waiting other,file.downloaded export,file.given_up change,file.received change,file.refused change,file.upload.begun change,file.upload.cancelled change,file.upload.viewed view',
  );
  assert.equal(
    server.sql(
      database,
      `SELECT string_agg(name, ',' ORDER BY name) FROM platform.operation
        WHERE permissions = '{file.upload}'`,
    ),
    'file.check,file.upload.begin,file.upload.cancel,file.upload.chunk,file.upload.complete,file.upload.view',
  );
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
    ),
  );
  assert.deepEqual(
    await release(['apply'], environment, samples),
    done(
      'apply: actions: 2 added, 0 extended, 0 retired, 26 left',
      'apply: operations: 6 added, 0 changed, 0 removed, 26 left',
      'apply: step kinds: 1 added, 0 changed, 1 removed, 0 left',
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
    actions: [
      ...productActions,
      defineAction({ code: 'note.viewed', class: 'view', detailKeys: ['kind'], retired: true }),
      defineAction({ code: 'note.added', class: 'change', detailKeys: ['replay'], retired: true }),
    ],
  };
  assert.deepEqual(
    await release(['apply'], environmentOf(database, second), retired),
    done(
      'apply: actions: 0 added, 1 extended, 2 retired, 26 left',
      'apply: operations: 0 added, 0 changed, 6 removed, 26 left',
      'apply: step kinds: 0 added, 0 changed, 1 removed, 0 left',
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
