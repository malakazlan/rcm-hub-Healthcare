import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { startServer } from '@rcm/test-db';
import type { Client, DatabaseError } from 'pg';
import { renderBootstrap } from './bootstrap.ts';
import { catalogueDifferences } from './check-catalogue.ts';
import { migrationsFolder } from './files.ts';
import { migrate } from './migrate.ts';
import {
  applyRows,
  rowDifferences,
  RowsRefused,
  type OperationRow,
  type ReleaseRows,
  type StepKindRow,
} from './release-rows.ts';
import { logins, owners } from './roles.ts';
import { attempt, connected, inTransaction } from './test-support/client.ts';
import {
  kinds as scopeKinds,
  openerSql,
  opens,
  origins,
  type Stated,
} from './test-support/scope.ts';

const server = startServer();
after(() => {
  server.stop();
});

const queueOwner = 'rcm_owner_queue';
const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;
const [firmA, firmB] = [uuid('0a'), uuid('0b')];
const [a1, a2, a3, b1] = [uuid('a1'), uuid('a2'), uuid('a3'), uuid('b1')];
const [userA, otherA, userB] = [uuid('c1'), uuid('c2'), uuid('c3')];
const [subject, nowhere] = [uuid('51'), uuid('ff')];
/** An instant that is due, and the next one after it. */
const [noon, later] = ['2026-01-05T12:00:00.123456Z', '2026-01-05T12:00:00.123457Z'];

const people = `
INSERT INTO identity.firm (id, state, restricted_administration, time_zone)
VALUES ('${firmA}', 'active', false, 'America/New_York'), ('${firmB}', 'active', false, 'America/New_York');
INSERT INTO identity.practice (id, firm_id, state)
VALUES ('${a1}', '${firmA}', 'active'), ('${a2}', '${firmA}', 'active'),
       ('${a3}', '${firmA}', 'active'), ('${b1}', '${firmB}', 'active');
INSERT INTO identity.account (id, firm_id, kind, state)
VALUES ('${userA}', '${firmA}', 'firm_user', 'active'), ('${otherA}', '${firmA}', 'firm_user', 'active'),
       ('${userB}', '${firmB}', 'firm_user', 'active');`;

const operation = (name: string, more: Partial<OperationRow> = {}): OperationRow => ({
  name,
  permissions: ['sample.note.read', 'sample.note.manage'],
  agentToolKind: null,
  proof: 'none',
  secondPerson: 'none',
  ...more,
});
const kind = (code: string, more: Partial<StepKindRow> = {}): StepKindRow => ({
  code,
  of: 'firm',
  class: 'bulk',
  runtime: 'node',
  role: 'job_bulk',
  maxCrashes: 7,
  maxFailures: 4,
  purposeFrom: 'job',
  ownerTable: 'sample.page',
  ownerKey: 'page_key',
  ...more,
});
const release: ReleaseRows = {
  operations: [
    operation('sample.run'),
    operation('sample.unasked', { permissions: [] }),
    operation('sample.no_proof', { proof: null }),
    operation('sample.no_second', { secondPerson: null }),
  ],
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
    kind('sample.agent', { purposeFrom: 'step' }),
    kind('sample.run_kind', {
      of: 'platform',
      role: 'job_platform',
      class: 'normal',
      maxCrashes: 2,
    }),
  ],
};
const withoutKinds: ReleaseRows = { ...release, stepKinds: [] };

/** A database after a release, with two firms and the opener of the tests. */
async function made(rows = release): Promise<string> {
  const database = server.createDatabase();
  server.sql(database, renderBootstrap(owners, logins));
  await migrate({ url: server.url(database, 'rcm_migration'), folder: migrationsFolder });
  await applyRows(server.url(database, 'rcm_migration'), rows, 'a1b2c3d');
  server.sql(database, `${people}\n${openerSql}`);
  return database;
}
let shared: string;
before(async () => {
  shared = await made();
});

const personA: Stated = {
  firm: firmA,
  account: userA,
  practices: [a1, a2],
  permissions: ['sample.note.read', 'sample.other'],
};
const everywhereA: Stated = { ...personA, all: true, practices: [] };
const colleague: Stated = { ...personA, account: otherA };
const personB: Stated = { ...personA, firm: firmB, account: userB, practices: [b1] };

/** One transaction of the application under a scope, or under none: what it did stays. */
const under = <T>(
  database: string,
  scope: Stated | null,
  work: (client: Client) => Promise<T>,
): Promise<T> =>
  connected(server.url(database, 'rcm_application'), async (client) => {
    // Longer than the role waits, so that one test can hold a lock before another asks.
    await client.query("SET lock_timeout = '5s'");
    await client.query('BEGIN');
    if (scope !== null) await client.query(opens(scope));
    const given = await work(client);
    await client.query('COMMIT');
    return given;
  });

const firstStep = {
  step_kind: 'sample.kind',
  subject_kind: 'sample',
  subject_id: subject,
  due_at: noon,
  priority: 5,
};
const opening = { purpose: 'sample.run', all_practices: false, practices: [a1], ...firstStep };
const running = {
  purpose: 'metering',
  run: '2027-01-04',
  concerned_firm: null as string | null,
  recurring: true,
  ...firstStep,
  step_kind: 'sample.run_kind',
};
type Changed<Given> = { [Name in keyof Given]?: unknown };

const callOf = (name: string, given: object): { text: string; values: unknown[] } => ({
  text: `SELECT * FROM ${name}(${Object.keys(given)
    .map((one, index) => `${one} => $${String(index + 1)}`)
    .join(', ')})`,
  values: Object.values(given),
});
interface Opened {
  answer: string;
  job: string | null;
}
const calledFor = async (client: Client, name: string, given: object): Promise<Opened> => {
  const { rows } = await client.query<Opened>(callOf(name, given));
  const [row] = rows;
  assert.ok(row && rows.length === 1);
  return row;
};
const jobOpen = (client: Client, more: Changed<typeof opening> = {}): Promise<Opened> =>
  calledFor(client, 'queue.job_open', { ...opening, ...more });
const platform = (client: Client, more: Changed<typeof running> = {}): Promise<Opened> =>
  calledFor(client, 'queue.enqueue_platform', { ...running, ...more });
const enqueue = async (
  client: Client,
  job: unknown,
  more: Changed<typeof firstStep> = {},
): Promise<string> => {
  const { rows } = await client.query<{ enqueue: string }>(
    callOf('queue.enqueue', { job, ...firstStep, ...more }),
  );
  return rows[0]?.enqueue ?? '';
};
/** A new job of a person, by the function. */
async function opened(database: string, scope: Stated, more?: Changed<typeof opening>) {
  const { answer, job } = await under(database, scope, (client) => jobOpen(client, more));
  assert.equal(answer, 'opened');
  assert.ok(job);
  return job;
}

/** Work as the owner of the queue, whom a superuser becomes here: tests need more at once
 * than the migration login has connections. */
const asQueue = <T>(database: string, work: (client: Client) => Promise<T>): Promise<T> =>
  connected(server.url(database), async (client) => {
    await client.query(`SET ROLE ${queueOwner}`);
    return await work(client);
  });

const six = [
  'identity.job',
  'identity.job_practice',
  'identity.platform_job',
  'queue.step',
  'queue.platform_step',
  'queue.turn',
];
/** How many rows each of the six holds. */
const counted = (database: string): number[] =>
  server
    .sql(database, six.map((table) => `SELECT count(*) FROM ${table};`).join('\n'))
    .split('\n')
    .map(Number);
/** Nothing of the six is there after the work that was not before it. */
async function writesNothing(database: string, work: () => Promise<void>): Promise<void> {
  const before = counted(database);
  await work();
  assert.deepEqual(counted(database), before);
}

/** The hash of parts, each after its length: made here by hand, as the database must make it. */
const hashOf = (...parts: Buffer[]): string =>
  createHash('sha256')
    .update(
      Buffer.concat(
        parts.flatMap((part) => {
          const length = Buffer.alloc(4);
          length.writeInt32BE(part.length);
          return [length, part];
        }),
      ),
    )
    .digest('hex');
const keyOf = (code: string, subjectKind: string, id: string, micros: bigint): string => {
  const instant = Buffer.alloc(8);
  // PostgreSQL counts from the year 2000.
  instant.writeBigInt64BE(micros - BigInt(Date.UTC(2000, 0, 1)) * 1000n);
  return hashOf(
    Buffer.from(code),
    Buffer.from(subjectKind),
    Buffer.from(id.replaceAll('-', ''), 'hex'),
    instant,
  );
};
const noonMicros = BigInt(Date.UTC(2026, 0, 5, 12, 0, 0, 123)) * 1000n + 456n;

const notPermitted = '42501';

test('job_open: one job of the person, its practices, their number and one ready step [ADR-014, SR-P2-014]', async () => {
  const before = counted(shared);
  const job = await opened(shared, personA, { practices: [a2, a1] });
  assert.deepEqual(
    counted(shared).map((count, index) => count - (before[index] ?? 0)),
    [1, 2, 0, 1, 0, 0],
  );
  assert.equal(
    server.sql(
      shared,
      `SELECT firm_id, started_by, purpose, all_practices, practice_count, practices_resolved,
              state, step, progress, end_cause, finished_at, takes_over_id,
              created_at > now() - interval '1 minute'
         FROM identity.job WHERE id = '${job}'`,
    ),
    `${firmA}|${userA}|sample.run|f|2|t|queued||||||t`,
  );
  assert.equal(
    server.sql(
      shared,
      `SELECT firm_id, practice_id FROM identity.job_practice WHERE job_id = '${job}' ORDER BY 2`,
    ),
    `${firmA}|${a1}\n${firmA}|${a2}`,
  );
  assert.equal(
    server.sql(
      shared,
      `SELECT firm_id, class, runtime, step_kind, purpose, subject_kind, subject_id,
              encode(step_key, 'hex'), priority, due_at = '${noon}', crashes, failures, max_crashes,
              max_failures, lease_until, lease_hash, state, failed_code, failed_at,
              enqueued_at > now() - interval '1 minute'
         FROM queue.step WHERE job_id = '${job}'`,
    ),
    `${firmA}|bulk|node|sample.kind||sample|${subject}|${keyOf('sample.kind', 'sample', subject, noonMicros)}|5|t|0|0|7|4|||ready|||t`,
  );
  // Of all practices: no name stands beside it, and it says so.
  const wide = await opened(shared, everywhereA, { all_practices: true, practices: [] });
  assert.equal(
    server.sql(
      shared,
      `SELECT all_practices, practice_count, practices_resolved,
              (SELECT count(*) FROM identity.job_practice p WHERE p.job_id = j.id)
         FROM identity.job j WHERE id = '${wide}'`,
    ),
    't|0|t|0',
  );
  // Two calls are two acts, also with the same words.
  assert.notEqual(await opened(shared, personA), await opened(shared, personA));
});

test('job_open: each refusal in its order, with its word, and nothing written [ADR-014, LD-189]', async () => {
  // Wrong in everything that a later step would refuse.
  const badStep = { step_kind: 'sample.never', subject_id: null };
  const badPractices = { practices: [b1] };
  await writesNothing(shared, async () => {
    const refused = async (
      answer: string,
      scope: Stated | null,
      more: Changed<typeof opening>,
    ): Promise<void> => {
      assert.deepEqual(
        await under(shared, scope, (client) => jobOpen(client, more)),
        { answer, job: null },
        JSON.stringify([scope, more]),
      );
    };
    // 1: who asks. Everything else is right.
    await refused('not_allowed', null, {});
    for (const one of scopeKinds.filter((name) => name !== 'staff')) {
      await refused('not_allowed', { ...personA, kind: one }, {});
    }
    await refused('not_allowed', { ...personA, account: null }, {});
    // In the name of a person is not by the person.
    for (const origin of origins.filter((name) => name !== 'person')) {
      await refused('not_allowed', { ...personA, origin }, {});
    }
    // 2: for what. An unknown purpose looks like one without the right to it, and before
    // what it asks for besides.
    for (const purpose of ['sample.never', 'sample.unasked', '', null, 'SAMPLE.RUN']) {
      await refused('not_allowed', personA, { purpose });
    }
    const without = { ...personA, permissions: ['sample.other'] };
    for (const purpose of ['sample.run', 'sample.no_proof', 'sample.no_second']) {
      await refused('not_allowed', without, { purpose, ...badPractices, ...badStep });
    }
    // 3: what it asks for besides, before the practices and the step are looked at.
    for (const purpose of ['sample.no_proof', 'sample.no_second']) {
      await refused('not_yet', personA, { purpose });
      await refused('not_yet', personA, { purpose, ...badPractices, ...badStep });
    }
    // 4: the practices, before the step.
    await refused('not_allowed', personA, badPractices);
    await refused('not_allowed', personA, { ...badPractices, ...badStep });
    // 5: the step.
    await refused('bad_step', personA, badStep);
  });
  // One of the permissions is enough, whichever it is.
  await opened(shared, { ...personA, permissions: ['sample.note.manage'] });
  await opened(shared, personA);
});

test('job_open: a permission opens a job as far as its mark reaches, and else it is not_allowed [FR-P2-022, FR-P2-067, SR-P2-014, SR-P2-057]', async () => {
  const marked = (mark: string, more: Partial<Stated> = {}): Stated => ({
    ...personA,
    permissions: ['sample.note.read'],
    marks: [mark],
    ...more,
  });
  const everywhere = { all: true, practices: [] };
  const wholeFirm = { all_practices: true, practices: [] };
  await writesNothing(shared, async () => {
    for (const [scope, more] of [
      // For assigned practices: not one that is not assigned, alone or beside one that is.
      [marked('assigned'), { practices: [a3] }],
      [marked('assigned'), { practices: [a1, a3] }],
      [marked('assigned', { practices: [] }), { practices: [a1] }],
      // Nor the firm, also with every practice in it.
      [marked('assigned'), wholeFirm],
      [marked('assigned', everywhere), wholeFirm],
      [marked('assigned', everywhere), { practices: [b1] }],
      // The mark of the firm belongs to a permission that the operation does not ask for.
      [
        marked('own', {
          permissions: ['sample.note.read', 'sample.other'],
          marks: ['own', 'firm'],
        }),
        {},
      ],
      [marked('own'), {}],
      [marked('team'), {}],
      [marked('own', everywhere), wholeFirm],
      // What an operation asks for besides is told only to one whose permission reaches.
      [marked('own'), { purpose: 'sample.no_proof' }],
      [marked('own'), { purpose: 'sample.no_proof', practices: [] }],
      [marked('own'), { purpose: 'sample.no_proof', practices: null }],
      [marked('assigned'), { purpose: 'sample.no_proof', practices: [a1, a3] }],
      [marked('assigned', everywhere), { purpose: 'sample.no_proof', ...wholeFirm }],
    ] as [Stated, Changed<typeof opening>][]) {
      assert.deepEqual(
        await under(shared, scope, (client) => jobOpen(client, more)),
        { answer: 'not_allowed', job: null },
        JSON.stringify([scope.marks, scope.practices, more]),
      );
    }
  });
  await opened(shared, marked('assigned'), { practices: [a1] });
  await opened(shared, marked('assigned'), { practices: [a1, a2] });
  await opened(shared, marked('assigned', everywhere), { practices: [a3, a1] });
  await opened(shared, marked('firm'), { practices: [a2] });
  await opened(shared, marked('firm', everywhere), wholeFirm);
  // Of two that the operation asks for, the one that reaches is enough.
  const both = {
    permissions: ['sample.note.read', 'sample.note.manage'],
    marks: ['own', 'assigned'],
  };
  await opened(shared, marked('own', both));
});

test('job_open: a word besides "none" is answered not_yet, whatever a later check admits [LD-189]', async () => {
  const database = await made();
  server.sql(
    database,
    `ALTER TABLE platform.operation DROP CONSTRAINT operation_proof, DROP CONSTRAINT operation_second_person;
     UPDATE platform.operation SET proof = 'recent' WHERE name = 'sample.run';
     UPDATE platform.operation SET proof = 'none', second_person = 'change_request' WHERE name = 'sample.no_second'`,
  );
  await writesNothing(database, async () => {
    for (const purpose of ['sample.run', 'sample.no_second']) {
      assert.deepEqual(await under(database, personA, (client) => jobOpen(client, { purpose })), {
        answer: 'not_yet',
        job: null,
      });
    }
  });
});

test('job_open: only practices that the scope holds, each once, 1 to 500 of them, or all [FR-P2-067, SR-P2-014]', async () => {
  const database = await made();
  server.sql(
    database,
    `INSERT INTO identity.practice (id, firm_id, state)
     SELECT ('0193a000-0000-7000-8000-1' || lpad(n::text, 11, '0'))::uuid, '${firmA}', 'active'
       FROM generate_series(1, 501) n`,
  );
  const many = Array.from(
    { length: 501 },
    (_, n) => `0193a000-0000-7000-8000-1${String(n + 1).padStart(11, '0')}`,
  );
  await writesNothing(database, async () => {
    for (const [scope, more] of [
      [personA, { practices: [] }],
      [personA, { practices: null }],
      [personA, { practices: [a1, a1] }],
      [personA, { practices: [a1, null] }],
      [personA, { practices: [null] }],
      // One of the firm that the person does not hold, one of another firm, one of none.
      [personA, { practices: [a1, a3] }],
      [personA, { practices: [a1, b1] }],
      [personA, { practices: [nowhere] }],
      [personA, { all_practices: true, practices: [] }],
      [personA, { all_practices: true }],
      [personA, { all_practices: null }],
      [everywhereA, { all_practices: true, practices: [a1] }],
      [everywhereA, { all_practices: true, practices: null }],
      [everywhereA, { practices: [] }],
      [everywhereA, { practices: [a1, b1] }],
      [everywhereA, { practices: [a1, nowhere] }],
      [everywhereA, { practices: [a1, a1] }],
      [everywhereA, { practices: many }],
      [{ ...personA, practices: many }, { practices: many }],
    ] as [Stated, Changed<typeof opening>][]) {
      const { answer } = await under(database, scope, (client) => jobOpen(client, more));
      assert.equal(answer, 'not_allowed', JSON.stringify(more).slice(0, 200));
    }
  });
  const most = many.slice(1);
  assert.equal(most.length, 500);
  for (const [scope, practices] of [
    [everywhereA, most],
    [{ ...personA, practices: most }, most],
    [everywhereA, [a3]],
    [personA, [a2]],
  ] as const) {
    const job = await opened(database, scope, { practices });
    assert.equal(
      server.sql(
        database,
        `SELECT practice_count, (SELECT count(*) FROM identity.job_practice WHERE job_id = '${job}')
           FROM identity.job WHERE id = '${job}'`,
      ),
      `${String(practices.length)}|${String(practices.length)}`,
    );
  }
});

test('queue functions: a step that is not of the form, or whose kind is not for it, is a bad step [ADR-014, LD-189]', async () => {
  const database = await made();
  const job = await opened(database, personA);
  const inDays = (days: number): string =>
    server.sql(
      database,
      `SELECT to_char((now() + interval '1 year' + interval '${String(days)} days') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"')`,
    );
  /** Wrong for every one of the three. */
  const wrong: Changed<typeof firstStep>[] = [
    ...Object.keys(firstStep).map((name) => ({ [name]: null })),
    ...['sample.never', 'Sample.kind', 'sample.kind ', '', 'sample.agent'].map((code) => ({
      step_kind: code,
    })),
    ...['Sample', 'sample ', '', '1a', 'a\n', `a${'b'.repeat(63)}`].map((code) => ({
      subject_kind: code,
    })),
    ...['infinity', '-infinity', '1999-12-31T23:59:59Z', inDays(1)].map((due_at) => ({ due_at })),
    { priority: -1 },
    { priority: 10 },
  ];
  await writesNothing(database, async () => {
    for (const more of [...wrong, { step_kind: 'sample.run_kind' }]) {
      const what = JSON.stringify(more);
      await under(database, personA, async (client) => {
        assert.deepEqual(await jobOpen(client, more), { answer: 'bad_step', job: null }, what);
        assert.equal(await enqueue(client, job, more), 'bad_step', what);
      });
    }
    await asQueue(database, async (client) => {
      for (const more of [...wrong, { step_kind: 'sample.kind' }]) {
        assert.deepEqual(
          await platform(client, more),
          { answer: 'bad_step', job: null },
          JSON.stringify(more),
        );
      }
    });
  });
  const right: Changed<typeof firstStep>[] = [
    { subject_kind: `a${'b'.repeat(62)}` },
    { due_at: '2000-01-01T00:00:00Z' },
    { due_at: inDays(-1) },
    { priority: 0, subject_id: uuid('52') },
    { priority: 9, subject_id: uuid('53') },
  ];
  await under(database, personA, async (client) => {
    for (const more of right) {
      assert.equal((await jobOpen(client, more)).answer, 'opened', JSON.stringify(more));
      assert.equal(await enqueue(client, job, more), 'queued', JSON.stringify(more));
    }
  });
  // Without a single kind, as before the first module that queues work.
  const bare = await made(withoutKinds);
  await writesNothing(bare, async () => {
    assert.equal((await under(bare, personA, (client) => jobOpen(client))).answer, 'bad_step');
    assert.equal((await asQueue(bare, (client) => platform(client))).answer, 'bad_step');
  });
});

/** How often the transaction so far has read each table and index that the queue stands on. */
async function reads(client: Client): Promise<Record<string, number>> {
  const { rows } = await client.query<{ name: string; count: number }>(
    `SELECT c.relname AS name, pg_stat_get_xact_numscans(c.oid)::integer AS count
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname IN ('queue', 'identity', 'platform') AND c.relkind IN ('r', 'i')
        AND pg_stat_get_xact_numscans(c.oid) > 0`,
  );
  return Object.fromEntries(rows.map(({ name, count }) => [name, count]));
}

test('two firms: a job of another firm, of a colleague, one that ended and one that is not there look the same [SR-P2-014, ADR-014]', async () => {
  const database = await made();
  const mine = await opened(database, personA);
  const ofColleague = await opened(database, colleague);
  const ofOther = await opened(database, personB, { practices: [b1] });
  const ended: string[] = [];
  for (const state of ['done', 'failed', 'stopped']) {
    const job = await opened(database, personA);
    server.sql(
      database,
      `UPDATE identity.job SET state = '${state}', finished_at = now(),
              end_cause = ${state === 'stopped' ? "'user_gone'" : 'NULL'} WHERE id = '${job}'`,
    );
    ended.push(job);
  }
  const run = (await asQueue(database, (client) => platform(client))).job;

  const seen: Record<string, number>[] = [];
  await writesNothing(database, async () => {
    for (const job of [nowhere, ofOther, ofColleague, ...ended, run]) {
      // With a step that is right, and one that is not: the job is looked at first.
      for (const more of [{}, { step_kind: 'sample.never' }]) {
        await under(database, personA, async (client) => {
          const before = await reads(client);
          assert.equal(await enqueue(client, job, more), 'not_allowed', String(job));
          const after = await reads(client);
          seen.push(
            Object.fromEntries(
              Object.entries(after).map(([name, count]) => [name, count - (before[name] ?? 0)]),
            ),
          );
        });
      }
    }
    // The other way round, and with no job at all.
    for (const [scope, job] of [
      [personB, mine],
      [colleague, mine],
      // The person alone is not enough: the firm of the scope is asked too.
      [{ ...personB, account: userA }, mine],
      [personA, null],
      [null, mine],
      [{ ...personA, account: null }, mine],
      ...scopeKinds
        .filter((one) => one !== 'staff')
        .map((one) => [{ ...personA, kind: one }, mine]),
      ...origins.filter((one) => one !== 'person').map((origin) => [{ ...personA, origin }, mine]),
    ] as [Stated | null, string | null][]) {
      assert.equal(await under(database, scope, (client) => enqueue(client, job)), 'not_allowed');
    }
    // A practice of the other firm, among right ones and for a scope of every practice.
    for (const scope of [personA, everywhereA]) {
      const { answer } = await under(database, scope, (client) =>
        jobOpen(client, { practices: [a1, b1] }),
      );
      assert.equal(answer, 'not_allowed');
    }
  });
  // The same reads of the same tables, whatever the job was.
  assert.equal(seen.length, 14);
  const [first] = seen;
  assert.ok(first && Object.values(first).some((count) => count > 0));
  for (const one of seen) assert.deepEqual(one, first);
  // Whose the subject is, the queue does not ask: a step reads it in the scope of its job.
  assert.equal(
    await under(database, personA, (client) => enqueue(client, mine, { subject_id: b1 })),
    'queued',
  );
  // A job that runs takes steps as one that waits.
  server.sql(database, `UPDATE identity.job SET state = 'running' WHERE id = '${mine}'`);
  assert.equal(
    await under(database, personA, (client) => enqueue(client, mine, { due_at: later })),
    'queued',
  );
});

test('enqueue: the same step of a job is there once, and is told so [ADR-014, LD-189]', async () => {
  const [job, other] = [await opened(shared, personA), await opened(shared, personA)];
  const stepsOf = (id: string): string =>
    server.sql(shared, `SELECT count(*) FROM queue.step WHERE job_id = '${id}'`);
  await under(shared, personA, async (client) => {
    // The step that opened the job, by whatever name of the instant and with another order.
    assert.equal(await enqueue(client, job), 'there');
    assert.equal(await enqueue(client, job, { due_at: '2026-01-05T14:00:00.123456+02' }), 'there');
    assert.equal(await enqueue(client, job, { priority: 0 }), 'there');
    // Another in one thing alone.
    for (const more of [
      { due_at: later },
      { subject_id: nowhere },
      { subject_kind: 'sample.other' },
    ]) {
      assert.equal(await enqueue(client, job, more), 'queued');
      assert.equal(await enqueue(client, job, more), 'there');
    }
  });
  assert.equal(stepsOf(job), '4');
  // The key is one of a job.
  assert.equal(stepsOf(other), '1');
  assert.equal(
    server.sql(
      shared,
      `SELECT DISTINCT firm_id, class, runtime, crashes, failures, max_crashes, max_failures, state,
              lease_until, lease_hash, purpose, failed_code, failed_at
         FROM queue.step WHERE job_id = '${job}'`,
    ),
    `${firmA}|bulk|node|0|0|7|4|ready|||||`,
  );
});

test('queue functions: a step that has failed is told so, and is not queued again [ADR-014]', async () => {
  const database = await made();
  const job = await opened(database, personA);
  const { job: run } = await asQueue(database, (client) => platform(client));
  const both = async (): Promise<[string, Opened]> => [
    await under(database, personA, (client) => enqueue(client, job)),
    await asQueue(database, (client) => platform(client)),
  ];
  await writesNothing(database, async () => {
    assert.deepEqual(await both(), ['there', { answer: 'there', job: run }]);
    // One that a worker holds.
    for (const table of ['queue.step', 'queue.platform_step']) {
      server.sql(
        database,
        `UPDATE ${table} SET lease_until = now(), lease_hash = sha256('invented')`,
      );
    }
    assert.deepEqual(await both(), ['there', { answer: 'there', job: run }]);
    for (const table of ['queue.step', 'queue.platform_step']) {
      server.sql(
        database,
        `UPDATE ${table} SET state = 'failed', failed_code = 'failures_used_up', failed_at = now(),
                lease_until = NULL, lease_hash = NULL`,
      );
    }
    assert.deepEqual(await both(), ['failed', { answer: 'failed', job: run }]);
  });
  // It is that step of that job: another step, and the same one of another job, are themselves.
  const next = await opened(database, personA);
  for (const answer of ['queued', 'there']) {
    await under(database, personA, async (client) => {
      assert.equal(await enqueue(client, job, { due_at: later }), answer);
      assert.equal(await enqueue(client, next), 'there');
    });
    await asQueue(database, async (client) => {
      assert.equal((await platform(client, { due_at: later })).answer, answer);
      assert.equal((await platform(client, { run: 'next' })).answer, answer);
    });
  }
  assert.deepEqual(await both(), ['failed', { answer: 'failed', job: run }]);
});

test('step key: each part goes in with its length, and so no two steps have one key [ADR-014, ADR-053]', async () => {
  await asQueue(shared, async (client) => {
    const given = async (...parts: unknown[]): Promise<string | undefined> => {
      const { rows } = await client.query<{ key: string }>(
        "SELECT encode(queue.step_key($1, $2, $3, $4), 'hex') AS key",
        parts,
      );
      return rows[0]?.key;
    };
    assert.equal(
      await given('sample.kind', 'sample', subject, noon),
      keyOf('sample.kind', 'sample', subject, noonMicros),
    );
    assert.equal(
      await given('ab', 'c', subject, '2000-01-01T00:00:00Z'),
      keyOf('ab', 'c', subject, BigInt(Date.UTC(2000, 0, 1)) * 1000n),
    );
    assert.notEqual(await given('ab', 'c', subject, noon), await given('a', 'bc', subject, noon));
  });
});

const runKey = (purpose: string, run: string): string =>
  hashOf(Buffer.from(purpose), Buffer.from(run));

test('enqueue_platform: a run is opened once by its name, and takes steps until it ends [FR-P2-070, SR-P2-037]', async () => {
  const database = await made();
  await asQueue(database, async (client) => {
    const first = await platform(client);
    assert.equal(first.answer, 'queued');
    assert.ok(first.job);
    const told = (answer: string): Opened => ({ answer, job: first.job });
    assert.deepEqual(await platform(client), told('there'));
    assert.deepEqual(await platform(client, { due_at: later }), told('queued'));
    assert.deepEqual(await platform(client, { subject_id: nowhere }), told('queued'));
    const { rows } = await client.query(
      `SELECT purpose, encode(run_key, 'hex') AS key, concerned_firm_id, state, recurring, step, finished_at
         FROM identity.platform_job`,
    );
    assert.deepEqual(rows, [
      {
        purpose: 'metering',
        key: runKey('metering', '2027-01-04'),
        concerned_firm_id: null,
        state: 'queued',
        recurring: true,
        step: null,
        finished_at: null,
      },
    ]);
    const { rows: steps } = await client.query(
      `SELECT firm_id, class, runtime, step_kind, subject_kind, subject_id, encode(step_key, 'hex') AS key,
              priority, crashes, failures, max_crashes, max_failures, state, lease_until
         FROM queue.platform_step WHERE due_at = $1 AND subject_id = $2`,
      [noon, subject],
    );
    assert.deepEqual(steps, [
      {
        firm_id: null,
        class: 'normal',
        runtime: 'node',
        step_kind: 'sample.run_kind',
        subject_kind: 'sample',
        subject_id: subject,
        key: keyOf('sample.run_kind', 'sample', subject, noonMicros),
        priority: 5,
        crashes: 0,
        failures: 0,
        max_crashes: 2,
        max_failures: 4,
        state: 'ready',
        lease_until: null,
      },
    ]);

    // A run of a firm, and one of the same name for another purpose: each its own.
    const ofFirm = { purpose: 'deletion', run: '2027-01-04', concerned_firm: firmA };
    const second = await platform(client, ofFirm);
    assert.equal(second.answer, 'queued');
    assert.notEqual(second.job, first.job);
    const { rows: concerned } = await client.query(
      'SELECT firm_id FROM queue.platform_step WHERE platform_job_id = $1',
      [second.job],
    );
    assert.deepEqual(concerned, [{ firm_id: firmA }]);

    // A run that is over is not run again by its name, not even for a step it never had.
    for (const [state, run] of [
      ['done', 'one'],
      ['failed', 'two'],
      ['stopped', 'three'],
    ] as const) {
      const { job } = await platform(client, { run });
      await client.query("UPDATE identity.platform_job SET state = 'running' WHERE id = $1", [job]);
      assert.deepEqual(await platform(client, { run }), { answer: 'there', job });
      await client.query(
        'UPDATE identity.platform_job SET state = $1, finished_at = now() WHERE id = $2',
        [state, job],
      );
      await writesNothing(database, async () => {
        assert.deepEqual(await platform(client, { run }), { answer: 'ended', job });
        assert.deepEqual(await platform(client, { run, due_at: later }), { answer: 'ended', job });
      });
    }
  });
});

test('enqueue_platform: a run keeps its firm, and a wrong name, run or firm writes nothing [SR-P2-037, LD-189]', async () => {
  const database = await made();
  await asQueue(database, async (client) => {
    const ofFirm = { purpose: 'deletion', run: 'of a firm', concerned_firm: firmA };
    const { job } = await platform(client, ofFirm);
    await writesNothing(database, async () => {
      const bad = { answer: 'bad_step', job: null };
      // The run of one firm is not given a step for another, or for none; nor the reverse.
      for (const concerned_firm of [firmB, null]) {
        for (const due_at of [noon, later]) {
          assert.deepEqual(await platform(client, { ...ofFirm, concerned_firm, due_at }), bad);
        }
      }
      for (const more of [
        { purpose: null },
        { run: null },
        { run: '' },
        { run: 'r'.repeat(201) },
        { recurring: null },
      ]) {
        assert.deepEqual(await platform(client, more), bad, JSON.stringify(more));
      }
      // A purpose that is none of the twelve and a firm that is none: the table refuses.
      for (const [more, code] of [
        [{ purpose: 'sample.run' }, '23514'],
        [{ purpose: '' }, '23514'],
        [{ run: 'other', concerned_firm: nowhere }, '23503'],
        [{ run: 'other', concerned_firm: '00000000-0000-0000-0000-000000000000' }, '23514'],
        // A text of the database holds no such character: the call itself is refused.
        [{ run: 'a\0b' }, '22021'],
      ] as const) {
        await assert.rejects(platform(client, more), { code }, JSON.stringify(more));
      }
    });
    assert.deepEqual(await platform(client, { ...ofFirm, due_at: later }), {
      answer: 'queued',
      job,
    });
    assert.equal((await platform(client, { run: 'r'.repeat(200) })).answer, 'queued');
    // The name goes in with its length and with its purpose.
    assert.equal((await platform(client, { run: 'x', purpose: 'deletion' })).answer, 'queued');
    assert.equal((await platform(client, { run: 'x', purpose: 'metering' })).answer, 'queued');
  });
});

test('queue functions: the application opens and queues, a job queues, and nobody but the owner queues for the platform [ADR-014, ADR-003]', async () => {
  assert.equal(
    server.sql(
      shared,
      `SELECT p.oid::regprocedure || ' ' || coalesce(string_agg(g.rolname, ',' ORDER BY g.rolname), 'nobody')
         FROM pg_proc p
         LEFT JOIN LATERAL aclexplode(p.proacl) a ON a.grantee <> p.proowner
         LEFT JOIN pg_roles g ON g.oid = a.grantee
        WHERE p.pronamespace = 'queue'::regnamespace AND p.proowner = '${queueOwner}'::regrole
        GROUP BY p.oid ORDER BY p.proname`,
    ),
    [
      'queue.enqueue(uuid,text,text,uuid,timestamp with time zone,smallint) rcm_application,rcm_job_bulk,rcm_job_interactive,rcm_job_normal',
      'queue.enqueue_platform(text,text,uuid,boolean,text,text,uuid,timestamp with time zone,smallint) nobody',
      'queue.extend(uuid[],bytea[]) rcm_job_bulk,rcm_job_interactive,rcm_job_normal',
      'queue.job_open(text,boolean,uuid[],text,text,uuid,timestamp with time zone,smallint) rcm_application',
      'queue.job_settle(integer) rcm_queue',
      'queue.job_stop(uuid,bytea) rcm_job_bulk,rcm_job_interactive,rcm_job_normal',
      'queue.lease_time() nobody',
      'queue.platform_job_drop(uuid,bytea) nobody',
      'queue.platform_job_settle(integer) rcm_queue',
      'queue.platform_step_fail(uuid,bytea) nobody',
      'queue.platform_step_finish(uuid,bytea) nobody',
      'queue.platform_step_hold(uuid,bytea) rcm_owner_scope',
      'queue.platform_step_retry(uuid,bytea,integer,boolean) nobody',
      'queue.step_add(uuid,uuid,text,text,uuid,timestamp with time zone,smallint) nobody',
      'queue.step_fail(uuid,bytea) rcm_job_bulk,rcm_job_interactive,rcm_job_normal',
      'queue.step_finish(uuid,bytea) rcm_job_bulk,rcm_job_interactive,rcm_job_normal',
      'queue.step_hold(uuid,bytea) rcm_owner_scope',
      'queue.step_is_right(text,text,text,uuid,timestamp with time zone,smallint) nobody',
      'queue.step_key(text,text,uuid,timestamp with time zone) nobody',
      'queue.step_retry(uuid,bytea,integer,boolean) rcm_job_bulk,rcm_job_interactive,rcm_job_normal',
      'queue.steps_used_up(uuid[],uuid[]) nobody',
      'queue.sweep(integer) rcm_queue',
      'queue.take(text,text,text[],integer,integer) rcm_queue',
    ].join('\n'),
  );
  const calls = [
    callOf('queue.job_open', opening),
    callOf('queue.enqueue', { job: nowhere, ...firstStep }),
    callOf('queue.enqueue_platform', running),
    callOf('queue.step_add', { firm: firmA, job: nowhere, ...firstStep }),
  ];
  const answers = (login: string): Promise<(string | number)[]> =>
    connected(server.url(shared, login), (client) =>
      inTransaction(client, async () => {
        await client.query('SET TRANSACTION READ WRITE');
        const given: (string | number)[] = [];
        for (const call of calls) given.push(await attempt(client, call));
        return given;
      }),
    );
  assert.deepEqual(
    Object.fromEntries(
      await Promise.all(logins.map(async ({ name }) => [name, await answers(name)] as const)),
    ),
    {
      rcm_migration: [notPermitted, notPermitted, notPermitted, notPermitted],
      rcm_application: [1, 1, notPermitted, notPermitted],
      rcm_emergency: [notPermitted, notPermitted, notPermitted, notPermitted],
      rcm_queue: [notPermitted, notPermitted, notPermitted, notPermitted],
      rcm_job_interactive: [notPermitted, 1, notPermitted, notPermitted],
      rcm_job_normal: [notPermitted, 1, notPermitted, notPermitted],
      rcm_job_bulk: [notPermitted, 1, notPermitted, notPermitted],
    },
  );
  // The functions are the only door: under a scope that opens a job, no table opens.
  await under(shared, personA, async (client) => {
    assert.equal((await jobOpen(client)).answer, 'opened');
    for (const table of [...six, 'queue.step_kind']) {
      for (const statement of [
        `SELECT FROM ${table}`,
        `INSERT INTO ${table} DEFAULT VALUES`,
        `DELETE FROM ${table}`,
      ]) {
        assert.equal(await attempt(client, statement), notPermitted, statement);
      }
    }
  });
  // The owner makes no function there any more: it was allowed for the one file.
  assert.equal(
    server.sql(
      shared,
      `SELECT has_schema_privilege('${queueOwner}', 'queue', 'CREATE'), has_schema_privilege('${queueOwner}', 'queue', 'USAGE')`,
    ),
    'f|t',
  );
});

test('queue functions: what they write is of the transaction of their caller [ADR-014]', async () => {
  const database = await made();
  await writesNothing(database, async () => {
    await connected(server.url(database, 'rcm_application'), (client) =>
      inTransaction(client, async () => {
        await client.query(opens(personA));
        const { answer, job } = await jobOpen(client);
        assert.equal(answer, 'opened');
        assert.equal(await enqueue(client, job, { due_at: later }), 'queued');
      }),
    );
    await asQueue(database, (client) =>
      inTransaction(client, async () => {
        assert.equal((await platform(client)).answer, 'queued');
      }),
    );
  });
  // The same three calls, committed: in one transaction, so at one instant.
  await under(database, personA, async (client) => {
    const { job } = await jobOpen(client);
    assert.equal(await enqueue(client, job, { due_at: later }), 'queued');
  });
  await asQueue(database, (client) => platform(client));
  assert.deepEqual(counted(database), [1, 1, 1, 2, 1, 0]);
  assert.equal(
    server.sql(
      database,
      'SELECT count(DISTINCT xmin::text) FROM (SELECT xmin FROM identity.job UNION ALL SELECT xmin FROM queue.step) AS t',
    ),
    '1',
  );
});

test('job_open: a head that is forged, changed or of another transaction opens nothing [SR-P2-014, ADR-002]', async () => {
  const carried = await under(shared, personA, async (client) => {
    const { rows } = await client.query<Record<string, string>>(
      `SELECT current_setting('rcm.scope_head') AS head, current_setting('rcm.scope_practices') AS practices,
              current_setting('rcm.scope_permissions') AS permissions,
              current_setting('rcm.scope_permissions_firm') AS permissions_firm,
              current_setting('rcm.scope_permissions_assigned') AS permissions_assigned`,
    );
    return rows[0] ?? {};
  });
  const job = await opened(shared, personA);
  await writesNothing(shared, async () => {
    const set = (client: Client, name: string, value: string) =>
      client.query('SELECT set_config($1, $2, true)', [`rcm.scope_${name}`, value]);
    const refuses = async (client: Client): Promise<void> => {
      assert.deepEqual(await jobOpen(client), { answer: 'not_allowed', job: null });
      assert.equal(await enqueue(client, job, { due_at: later }), 'not_allowed');
    };
    // The right scope of a transaction that is over.
    await under(shared, null, async (client) => {
      for (const [name, value] of Object.entries(carried)) await set(client, name, value);
      await refuses(client);
    });
    // This transaction's own, with one byte of the head changed: the account.
    await under(shared, personA, async (client) => {
      const { rows } = await client.query<{ head: string }>(
        "SELECT current_setting('rcm.scope_head') AS head",
      );
      const head = rows[0]?.head ?? '';
      await set(client, 'head', `${head.slice(0, 74)}2${head.slice(75)}`);
      await refuses(client);
      // As it was, it opens again; with a practice more in the list beside it, it does not.
      await set(client, 'head', head);
      assert.equal(await enqueue(client, job), 'there');
      await set(client, 'practices', `${a1},${a2},${b1}`);
      await refuses(client);
    });
  });
});

test('queue functions: a name that shadows one of ours, and SQL in an argument, change nothing [ADR-003]', async () => {
  const database = await made();
  const shadows = [
    'CREATE TEMP TABLE job (LIKE identity.job)',
    'CREATE TEMP TABLE step (LIKE queue.step)',
    'CREATE TEMP TABLE operation AS SELECT * FROM platform.operation',
    `CREATE FUNCTION pg_temp.scope_firm() RETURNS uuid LANGUAGE sql AS $$ SELECT '${firmB}'::uuid $$`,
    `CREATE FUNCTION pg_temp.sha256(bytea) RETURNS bytea LANGUAGE sql AS $$ SELECT '\\x00'::bytea $$`,
  ];
  await under(database, personA, async (client) => {
    for (const shadow of shadows) assert.equal(await attempt(client, shadow), notPermitted, shadow);
  });
  // A superuser makes them all, and calls with the path a caller would set.
  await connected(server.url(database), async (client) => {
    await client.query('BEGIN');
    await client.query(opens(personA));
    for (const shadow of shadows) await client.query(shadow);
    await client.query('SET LOCAL search_path = pg_temp, queue, identity, pg_catalog');
    const { answer, job } = await jobOpen(client);
    assert.equal(answer, 'opened');
    assert.equal(await enqueue(client, job), 'there');
    const { rows } = await client.query(
      `SELECT firm_id, (SELECT count(*)::integer FROM pg_temp.job) AS jobs,
              (SELECT count(*)::integer FROM pg_temp.step) AS steps
         FROM identity.job WHERE id = $1`,
      [job],
    );
    assert.deepEqual(rows, [{ firm_id: firmA, jobs: 0, steps: 0 }]);
    await client.query('ROLLBACK');
  });
  await writesNothing(database, async () => {
    const words = `sample.run'; DELETE FROM identity.job; --`;
    await under(database, personA, async (client) => {
      assert.equal((await jobOpen(client, { purpose: words })).answer, 'not_allowed');
      assert.equal((await jobOpen(client, { step_kind: words })).answer, 'bad_step');
      assert.equal((await jobOpen(client, { subject_kind: words })).answer, 'bad_step');
    });
  });
  // The name of a run is any text, and is kept as its hash alone.
  await asQueue(database, async (client) => {
    const run = `x'); DELETE FROM identity.platform_job; --`;
    assert.equal((await platform(client, { run })).answer, 'queued');
    const { rows } = await client.query(
      "SELECT encode(run_key, 'hex') AS key FROM identity.platform_job",
    );
    assert.deepEqual(rows, [{ key: runKey('metering', run) }]);
  });
});

/** How many sessions of a database wait for a lock comes to the number, or the test ends. */
async function waiting(database: string, count: number): Promise<void> {
  await connected(server.url('postgres'), async (client) => {
    const started = Date.now();
    for (;;) {
      const { rows } = await client.query<{ count: number }>(
        `SELECT count(*)::integer AS count FROM pg_stat_activity
          WHERE datname = $1 AND wait_event_type = 'Lock'`,
        [database],
      );
      if (rows[0]?.count === count) return;
      assert.ok(Date.now() - started < 3000, 'nobody waits for the lock');
      await pause(10);
    }
  });
}

test('enqueue: two at once with one key give one step, and neither caller an error [ADR-014, ADR-055]', async () => {
  const database = await made();
  const job = await opened(database, personA);
  for (const [due_at, first, second] of [
    [later, 'COMMIT', 'there'],
    // The first is undone: then the second is the one that queued it.
    ['2026-01-06T12:00:00Z', 'ROLLBACK', 'queued'],
  ] as const) {
    await connected(server.url(database, 'rcm_application'), async (client) => {
      await client.query('BEGIN');
      await client.query(opens(personA));
      assert.equal(await enqueue(client, job, { due_at }), 'queued');
      const other = under(database, personA, (two) => enqueue(two, job, { due_at }));
      await waiting(database, 1);
      await client.query(first);
      assert.equal(await other, second);
    });
    assert.equal(
      server.sql(database, `SELECT count(*) FROM queue.step WHERE due_at = '${due_at}'`),
      '1',
    );
  }
  // And two that open one run of the platform: one job, and a step each or one for both.
  await asQueue(database, async (client) => {
    await client.query('BEGIN');
    const one = await platform(client);
    assert.equal(one.answer, 'queued');
    const others = [noon, later].map((due_at) =>
      asQueue(database, (two) => platform(two, { due_at })),
    );
    await waiting(database, 2);
    await client.query('COMMIT');
    assert.deepEqual(await Promise.all(others), [
      { answer: 'there', job: one.job },
      { answer: 'queued', job: one.job },
    ]);
  });
});

test('enqueue: a job that ends meanwhile takes no step, and a job that takes one ends after it [ADR-014, ADR-055]', async () => {
  const database = await made();
  const ends = (table: string, id: string | null) => ({
    text: `UPDATE identity.${table} SET state = 'done', finished_at = now() WHERE id = $1`,
    values: [id],
  });
  const job = await opened(database, personA);
  const run = await asQueue(database, (client) => platform(client));
  // The end first: the step waits for it, and is refused.
  await asQueue(database, async (client) => {
    await client.query('BEGIN');
    await client.query(ends('job', job));
    await client.query(ends('platform_job', run.job));
    const step = under(database, personA, (two) => enqueue(two, job, { due_at: later }));
    const ofRun = asQueue(database, (two) => platform(two, { due_at: later }));
    await waiting(database, 2);
    await client.query('COMMIT');
    assert.equal(await step, 'not_allowed');
    assert.deepEqual(await ofRun, { answer: 'ended', job: run.job });
  });
  assert.deepEqual(counted(database), [1, 1, 1, 1, 1, 0]);

  // The step first: the end waits until it is there.
  const next = await opened(database, personA);
  await connected(server.url(database, 'rcm_application'), async (client) => {
    await client.query('BEGIN');
    await client.query(opens(personA));
    assert.equal(await enqueue(client, next, { due_at: later }), 'queued');
    const end = asQueue(database, (two) => two.query(ends('job', next)));
    await waiting(database, 1);
    await client.query('COMMIT');
    assert.equal((await end).rowCount, 1);
  });
  const nextRun = await asQueue(database, async (client) => {
    await client.query('BEGIN');
    const { job: id } = await platform(client, { run: 'next' });
    await client.query('COMMIT; BEGIN');
    assert.equal((await platform(client, { run: 'next', due_at: later })).answer, 'queued');
    const end = asQueue(database, (two) => two.query(ends('platform_job', id)));
    await waiting(database, 1);
    await client.query('COMMIT');
    assert.equal((await end).rowCount, 1);
    return id;
  });
  assert.equal(
    server.sql(
      database,
      `SELECT count(*) FROM queue.step WHERE job_id = '${next}';
       SELECT count(*) FROM queue.platform_step WHERE platform_job_id = '${String(nextRun)}'`,
    ),
    '2\n2',
  );
});

test('job_open: a kind that a release takes away meanwhile queues nothing [ADR-014, LD-189]', async () => {
  const database = await made();
  await connected(server.url(database), async (client) => {
    await client.query('BEGIN');
    await client.query("DELETE FROM queue.step_kind WHERE code = 'sample.kind'");
    const act = under(database, personA, (two) => jobOpen(two)).then(
      () => 'opened',
      (error: unknown) => (error as DatabaseError).constraint,
    );
    await waiting(database, 1);
    await client.query('COMMIT');
    assert.equal(await act, 'step_waits_for_kind');
  });
  assert.deepEqual(counted(database), [0, 0, 0, 0, 0, 0]);
  assert.equal((await under(database, personA, (two) => jobOpen(two))).answer, 'bad_step');
});

test('job_open: a release that changes where the purpose is from waits for an open act, and is refused [ADR-014, SR-P2-038]', async () => {
  const database = await made();
  const url = server.url(database, 'rcm_migration');
  const turned: ReleaseRows = {
    ...release,
    stepKinds: release.stepKinds.map((one) =>
      one.code === 'sample.kind' ? { ...one, purposeFrom: 'step' } : one,
    ),
  };
  const refusedWith = (problem: string) => (error: unknown) => {
    assert.ok(error instanceof RowsRefused, String(error));
    assert.deepEqual(error.problems, [problem]);
    return true;
  };
  await connected(server.url(database, 'rcm_application'), async (client) => {
    await client.query('BEGIN');
    await client.query(opens(personA));
    assert.equal((await jobOpen(client)).answer, 'opened');
    const step = applyRows(url, turned, 'bbbbbbb').then(
      () => 'done',
      (error: unknown) => error,
    );
    await waiting(database, 1);
    await client.query('COMMIT');
    refusedWith(
      'step kinds: while this ran, a step was queued of a kind that goes, or changes its side or where its purpose is from: run it again to read which',
    )(await step);
  });
  await assert.rejects(
    applyRows(url, turned, 'bbbbbbb'),
    refusedWith(
      'step kind sample.kind: its purposeFrom is another than before and 1 step waits: give what is new a code of its own',
    ),
  );
  assert.deepEqual(await rowDifferences(url, release), []);
});

test('catalogue: a function of the queue that is changed, given away or gone is reported [ADR-014, ADR-005]', async () => {
  const database = server.createDatabase();
  server.sql(database, renderBootstrap(owners, logins));
  await migrate({ url: server.url(database, 'rcm_migration'), folder: migrationsFolder });
  assert.deepEqual(await catalogueDifferences(server.url(database)), []);
  server.sql(
    database,
    `GRANT EXECUTE ON FUNCTION queue.enqueue_platform TO rcm_application;
     GRANT EXECUTE ON FUNCTION queue.enqueue TO rcm_emergency;
     GRANT CREATE ON SCHEMA queue TO rcm_owner_queue;
     CREATE OR REPLACE FUNCTION queue.step_key(step_kind text, subject_kind text, subject_id uuid, due_at timestamptz)
       RETURNS bytea LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp RETURN sha256('');
     DROP FUNCTION queue.job_open`,
  );
  assert.deepEqual(await catalogueDifferences(server.url(database)), [
    'queue.enqueue(uuid,text,text,uuid,timestamp with time zone,smallint): rcm_emergency may execute it, and functions.ts does not say so',
    'queue.enqueue_platform(text,text,uuid,boolean,text,text,uuid,timestamp with time zone,smallint): rcm_application may execute it, and functions.ts does not say so',
    'queue.job_open(text,boolean,uuid[],text,text,uuid,timestamp with time zone,smallint): declared in functions.ts and not in the database',
    'queue.step_key(text,text,uuid,timestamp with time zone): its definition is not the one in function-bodies.json',
    'schema queue: rcm_owner_queue CREATE is held on it',
  ]);
});

interface Node {
  'Node Type': string;
  'Relation Name'?: string;
  Plans?: Node[];
}
const nodesOf = (node: Node): Node[] => [node, ...(node.Plans ?? []).flatMap(nodesOf)];

test('queue functions: with 100,000 steps waiting every read is of an index [ADR-014, NFR-PERF]', async () => {
  const database = await made();
  const job = await opened(database, personA);
  server.sql(
    database,
    `INSERT INTO identity.practice (firm_id, state) SELECT '${firmA}', 'active' FROM generate_series(1, 5000);
     INSERT INTO identity.job (firm_id, started_by, purpose, all_practices, practice_count, practices_resolved, state)
     SELECT '${firmA}', '${userA}', 'sample.run', false, 0, false, 'queued' FROM generate_series(1, 20000);
     INSERT INTO queue.step (firm_id, job_id, class, runtime, step_kind, subject_kind, subject_id, step_key,
                             priority, due_at, crashes, failures, max_crashes, max_failures, state)
     SELECT '${firmA}', '${job}', 'bulk', 'node', 'sample.kind', 'sample', uuidv7(), sha256(n::text::bytea),
            5, now(), 0, 0, 7, 4, 'ready' FROM generate_series(1, 100000) n;
     ANALYZE identity.practice; ANALYZE identity.job; ANALYZE queue.step`,
  );
  // As a superuser, for the server to say the plan of every statement inside the functions
  // and inside the references.
  await connected(server.url(database), (client) =>
    inTransaction(client, async () => {
      await client.query("LOAD 'auto_explain'");
      const plans: Node[] = [];
      client.on('notice', ({ message = '' }) => {
        const at = message.indexOf('{');
        if (message.includes('plan:'))
          plans.push((JSON.parse(message.slice(at)) as { Plan: Node }).Plan);
      });
      await client.query(opens(everywhereA));
      await client.query(`SET LOCAL auto_explain.log_min_duration = 0;
                          SET LOCAL auto_explain.log_nested_statements = on;
                          SET LOCAL auto_explain.log_format = json;
                          SET LOCAL client_min_messages = log`);
      assert.equal((await jobOpen(client, { practices: [a1, a2, a3] })).answer, 'opened');
      assert.equal(await enqueue(client, job, { due_at: later }), 'queued');
      assert.equal(await enqueue(client, job, { due_at: later }), 'there');
      await client.query('SET LOCAL client_min_messages = warning');
      const nodes = plans.flatMap(nodesOf);
      const large = ['practice', 'job', 'step'];
      const read = nodes.filter(
        (node) => node['Node Type'].includes('Scan') && large.includes(node['Relation Name'] ?? ''),
      );
      assert.deepEqual([...new Set(read.map((node) => node['Relation Name']))].sort(), [
        'job',
        'practice',
        'step',
      ]);
      for (const node of read) {
        assert.match(node['Node Type'], /^(?:Index (?:Only )?Scan|Bitmap Heap Scan)$/);
      }
    }),
  );
});
