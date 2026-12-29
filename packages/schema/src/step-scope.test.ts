import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, before, test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { startServer } from '@rcm/test-db';
import type { Client, DatabaseError } from 'pg';
import { renderBootstrap } from './bootstrap.ts';
import { catalogueDifferences } from './check-catalogue.ts';
import { migrationsFolder } from './files.ts';
import { functions } from './functions.ts';
import { migrate } from './migrate.ts';
import { logins, owners } from './roles.ts';
import { tables } from './tables.ts';
import { attempt, connected, inTransaction } from './test-support/client.ts';
import { permissionsOf } from './test-support/scope.ts';

const server = startServer();
after(() => {
  server.stop();
});

const scopeOwner = 'rcm_owner_scope';
const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;
const [firmA, firmB] = [uuid('0a'), uuid('0b')];
const [a1, a2, a3, a4, b1] = [uuid('a1'), uuid('a2'), uuid('a3'), uuid('a4'), uuid('b1')];
/** One of all practices, one of three by name, and one of the other firm. */
const [admin, biller, adminB] = [uuid('c1'), uuid('c2'), uuid('c3')];
/** Neither is a user of a firm. */
const [ofClient, restored] = [uuid('c4'), uuid('c5')];
const [subject, nowhere] = [uuid('51'), uuid('ff')];

const notPermitted = '42501';
const alreadyUnderWay = '25001';
const notInTime = '55P03';
const changedMeanwhile = '40001';

/** 32 bytes that a take would have given, invented from a name. */
const tokenOf = (name: string): Buffer =>
  createHash('sha256').update(`an invented lease of ${name}`).digest();
const hashOf = (token: Buffer): Buffer => createHash('sha256').update(token).digest();
const hexOf = (token: Buffer): string => hashOf(token).toString('hex');

const people = `
INSERT INTO identity.firm (id, state, restricted_administration, time_zone)
VALUES ('${firmA}', 'active', false, 'America/New_York'), ('${firmB}', 'active', false, 'America/New_York');
INSERT INTO identity.practice (id, firm_id, state)
VALUES ('${a1}', '${firmA}', 'active'), ('${a2}', '${firmA}', 'active'), ('${a3}', '${firmA}', 'setup'),
       ('${a4}', '${firmA}', 'active'), ('${b1}', '${firmB}', 'active');
INSERT INTO identity.account (id, firm_id, kind, state)
VALUES ('${admin}', '${firmA}', 'firm_user', 'active'), ('${biller}', '${firmA}', 'firm_user', 'active'),
       ('${ofClient}', '${firmA}', 'client_user', 'active'), ('${restored}', '${firmA}', 'restoration', 'active'),
       ('${adminB}', '${firmB}', 'firm_user', 'active');
INSERT INTO identity.permission_key (name, permission_group)
VALUES ('user.role.assign', 'administration'), ('claim.read', 'read'), ('claim.work', 'work');
INSERT INTO identity.permission
  (name, allows, permission_group, data_class, grantable, widest_scope, agent, release, state)
SELECT name, 'invented', permission_group, 'C3', 'yes', 'firm', false, 'r1', 'in_force'
  FROM identity.permission_key;
INSERT INTO identity.role_key (code, side) VALUES ('firm_administrator', 'firm'), ('biller', 'firm');
INSERT INTO identity.role (code, name, version, release, state)
SELECT code, code, 1, 'r1', 'in_force' FROM identity.role_key;
INSERT INTO identity.role_permission (role_id, permission_id, scope_mark, second_person)
SELECT r.id, p.id, cell.mark, false
  FROM (VALUES ('firm_administrator', 'user.role.assign', 'firm'), ('firm_administrator', 'claim.read', 'firm'),
               ('biller', 'claim.read', 'assigned'), ('biller', 'claim.work', 'assigned')) cell (code, name, mark)
  JOIN identity.role r ON r.code = cell.code
  JOIN identity.permission p ON p.name = cell.name;
INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state)
VALUES ('${firmA}', '${admin}', 'firm_user', 'firm_administrator', 'firm', 'in_force'),
       ('${firmA}', '${admin}', 'firm_user', 'biller', 'firm', 'in_force'),
       ('${firmA}', '${biller}', 'firm_user', 'biller', 'firm', 'in_force'),
       ('${firmB}', '${adminB}', 'firm_user', 'firm_administrator', 'firm', 'in_force');
INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
VALUES ('${firmA}', '${admin}', true, NULL, 'in_force'),
       ('${firmA}', '${biller}', false, '${a1}', 'in_force'), ('${firmA}', '${biller}', false, '${a2}', 'in_force'),
       ('${firmA}', '${biller}', false, '${a3}', 'in_force'), ('${firmB}', '${adminB}', true, NULL, 'in_force');
INSERT INTO queue.step_kind (code, of, class, runtime, role, max_crashes, max_failures,
                             purpose_from, owner_table, owner_key, release)
VALUES ('sample.kind', 'firm', 'normal', 'none', 'job_normal', 5, 3, 'job', 'sample.page', 'page_key', 'a1b2c3d'),
       ('sample.agent', 'firm', 'normal', 'none', 'job_normal', 5, 3, 'step', 'sample.page', 'page_key', 'a1b2c3d'),
       ('sample.run', 'platform', 'normal', 'none', 'job_platform', 5, 3, 'job', 'sample.page', 'page_key', 'a1b2c3d');`;

/** A database after a release, with the people of two firms and no job yet. */
async function made(): Promise<string> {
  const database = server.createDatabase();
  server.sql(database, renderBootstrap(owners, logins));
  await migrate({ url: server.url(database, 'rcm_migration'), folder: migrationsFolder });
  server.sql(database, people);
  return database;
}
/** For the tests that change only the jobs and steps they made. */
let shared: string;
before(async () => {
  shared = await made();
});

interface Leased {
  step: string;
  job: string;
  token: Buffer;
}
interface Wanted {
  firm?: string;
  person?: string;
  purpose?: string;
  /** Null for a job of all practices. */
  practices?: string[] | null;
  resolved?: boolean;
  /** How many the job says it has; else as many as there are. */
  count?: number;
  kind?: string;
  stepPurpose?: string;
  leaseUntil?: string;
}
let leases = 0;
/** A job with one step whose lease is out, as a take would leave them. The rows are a superuser's. */
function leased(database: string, wanted: Wanted = {}): Leased {
  const {
    firm = firmA,
    person = biller,
    purpose = 'sample.run_notes',
    practices = [a2, a1],
    resolved = true,
    count = practices?.length ?? 0,
    kind = 'sample.kind',
    stepPurpose,
    leaseUntil = "now() + interval '90 seconds'",
  } = wanted;
  leases += 1;
  const token = tokenOf(String(leases));
  const own = stepPurpose === undefined ? 'NULL' : `'${stepPurpose}'`;
  const [step = '', job = ''] = server
    .sql(
      database,
      `WITH job AS (
         INSERT INTO identity.job
           (firm_id, started_by, purpose, all_practices, practice_count, practices_resolved, state)
         VALUES ('${firm}', '${person}', '${purpose}', ${String(practices === null)}, ${String(count)}, ${String(resolved)}, 'queued')
         RETURNING id
       ), step AS (
         INSERT INTO queue.step
           (firm_id, job_id, class, runtime, step_kind, purpose, subject_kind, subject_id, step_key,
            priority, due_at, crashes, failures, max_crashes, max_failures, state, lease_until, lease_hash)
         SELECT '${firm}', id, 'normal', 'none', '${kind}', ${own}, 'sample', '${subject}',
                sha256(uuid_send(uuidv7())), 5, now(), 1, 0, 5, 3, 'ready', ${leaseUntil},
                decode('${hexOf(token)}', 'hex') FROM job
         RETURNING id
       ) SELECT step.id, job.id FROM step, job`,
    )
    .split('|');
  for (const practice of practices ?? []) {
    server.sql(
      database,
      `INSERT INTO identity.job_practice (firm_id, job_id, practice_id) VALUES ('${firm}', '${job}', '${practice}')`,
    );
  }
  return { step, job, token };
}
const endJob = (database: string, job: string, state: string): void => {
  server.sql(
    database,
    `UPDATE identity.job SET state = '${state}', finished_at = now(),
            end_cause = ${state === 'stopped' ? "'user_gone'" : 'NULL'} WHERE id = '${job}'`,
  );
};

/** What stands beside every answer but `opened`. */
const untold = (answer: string) => ({
  answer,
  step_id: null,
  job_id: null,
  kind: null,
  subject_kind: null,
  subject_id: null,
  purpose: null,
  account_id: null,
  firm_id: null,
  firm_state: null,
  restricted_administration: null,
  every_practice: null,
  practices: null,
  permissions: null,
  marks: null,
});
type Answer = { [Name in keyof ReturnType<typeof untold>]: unknown } & {
  answer: string;
  permissions: string[] | null;
  marks: string[] | null;
};

const call = (step: string | null, token: Buffer | null): { text: string; values: unknown[] } => ({
  text: 'SELECT * FROM platform.scope_begin_step($1, $2)',
  values: [step, token],
});
type Proof = Pick<Leased, 'step' | 'token'>;
async function begin(on: Client, { step, token }: Proof): Promise<Answer> {
  const { rows } = await on.query<Answer>(call(step, token));
  const [row] = rows;
  assert.ok(row && rows.length === 1);
  return row;
}

/** The login that every kind here is registered to. */
const jobLogin = 'rcm_job_normal';
/** Work as that login, which waits for a lock for ten seconds. */
const asJob = <T>(database: string, work: (on: Client) => Promise<T>): Promise<T> =>
  connected(server.url(database, jobLogin), work);
/** Work as the owner of the scope, which opens nothing itself. */
const asOwner = <T>(database: string, work: (on: Client) => Promise<T>): Promise<T> =>
  connected(server.url(database), async (on) => {
    await on.query(`SET ROLE ${scopeOwner}`);
    await on.query("SET lock_timeout = '10s'");
    return await work(on);
  });
const asOwnerInOne = <T>(database: string, work: (on: Client) => Promise<T>): Promise<T> =>
  asOwner(database, (on) => inTransaction(on, () => work(on)));
/** In one transaction, which is undone. */
const inOne = <T>(database: string, work: (on: Client) => Promise<T>): Promise<T> =>
  asJob(database, (on) => inTransaction(on, () => work(on)));
const answerOf = (database: string, of: Proof): Promise<Answer> =>
  inOne(database, (on) => begin(on, of));
const wordOf = async (database: string, of: Proof): Promise<string> => {
  const given = await answerOf(database, of);
  if (given.answer !== 'opened') assert.deepEqual(given, untold(given.answer));
  return given.answer;
};

async function scopeOf(on: Client): Promise<Record<string, unknown>> {
  const { rows } = await on.query<Record<string, unknown>>(
    `SELECT platform.scope_firm()::text AS firm, platform.scope_account()::text AS account,
            platform.scope_kind() AS kind, platform.scope_origin() AS origin,
            platform.scope_all() AS all, platform.scope_practices()::text[] AS practices,
            platform.scope_purpose() AS purpose, platform.scope_session()::text AS session,
            platform.scope_has('claim.read') AS reads,
            platform.scope_has('claim.work') AS works, platform.scope_has('user.role.assign') AS assigns`,
  );
  assert.ok(rows[0]);
  return rows[0];
}
const noScope = {
  firm: null,
  account: null,
  kind: null,
  origin: null,
  all: null,
  practices: null,
  purpose: null,
  session: null,
  reads: null,
  works: null,
  assigns: null,
};
const rowOf = (database: string, step: string): string =>
  server.sql(database, `SELECT to_jsonb(s) FROM queue.step AS s WHERE id = '${step}'`);

/** Until a session of the database waits for a lock. */
async function waiting(database: string): Promise<void> {
  const started = Date.now();
  while (
    server.sql(
      'postgres',
      `SELECT count(*) FROM pg_stat_activity WHERE datname = '${database}' AND wait_event_type = 'Lock'`,
    ) !== '1'
  ) {
    assert.ok(Date.now() - started < 8000, 'nobody waits for the lock');
    await pause(10);
  }
}

test('step scope: a live lease opens the scope that its job and its person give now [ADR-014, ADR-002]', async () => {
  const of = leased(shared);
  const before = rowOf(shared, of.step);
  await inOne(shared, async (on) => {
    assert.deepEqual(await begin(on, of), {
      answer: 'opened',
      step_id: of.step,
      job_id: of.job,
      kind: 'sample.kind',
      subject_kind: 'sample',
      subject_id: subject,
      purpose: 'sample.run_notes',
      account_id: biller,
      firm_id: firmA,
      firm_state: 'active',
      restricted_administration: false,
      every_practice: false,
      practices: [a1, a2],
      permissions: ['claim.read', 'claim.work'],
      marks: ['assigned', 'assigned'],
    });
    assert.deepEqual(await scopeOf(on), {
      firm: firmA,
      account: biller,
      kind: 'job',
      origin: 'person',
      all: false,
      // The person holds a third practice, which the job does not name.
      practices: [a1, a2],
      purpose: 'sample.run_notes',
      // The person may be gone: a step has none.
      session: null,
      reads: true,
      works: true,
      assigns: false,
    });
    assert.deepEqual(await permissionsOf(on), {
      held: 'claim.read,claim.work',
      ofFirm: '',
      ofAssigned: 'claim.read,claim.work',
    });
    // Of the person's three practices the mark reaches those that the job names.
    const { rows } = await on.query<{ reaches: boolean[] }>(
      `SELECT array_agg(platform.scope_reaches('claim.read', id) ORDER BY at) AS reaches
         FROM unnest($1::uuid[]) WITH ORDINALITY AS of (id, at)`,
      [[a1, a2, a3, null]],
    );
    assert.deepEqual(rows[0]?.reaches, [true, true, false, false]);
    // The envelope is held to the end of the transaction: no take gets it, nobody ends it.
    await connected(server.url(shared), (other) =>
      inTransaction(other, async () => {
        const holds = `SELECT FROM queue.step WHERE id = '${of.step}' FOR NO KEY UPDATE NOWAIT`;
        assert.equal(await attempt(other, holds), notInTime);
      }),
    );
  });
  assert.equal(rowOf(shared, of.step), before, 'nothing in the envelope changed');

  // A job of all practices, of a person who has them all.
  const wide = leased(shared, { person: admin, practices: null });
  await inOne(shared, async (on) => {
    const given = await begin(on, wide);
    assert.deepEqual(
      [given.answer, given.every_practice, given.practices, given.permissions, given.marks],
      [
        'opened',
        true,
        [],
        ['claim.read', 'claim.read', 'claim.work', 'user.role.assign'],
        ['assigned', 'firm', 'assigned', 'firm'],
      ],
    );
    const { all, practices, reads, works, assigns } = await scopeOf(on);
    assert.deepEqual([all, practices, reads, works, assigns], [true, [], true, true, true]);
    assert.deepEqual(await permissionsOf(on), {
      held: 'claim.read,claim.work,user.role.assign',
      ofFirm: 'claim.read,user.role.assign',
      ofAssigned: 'claim.read,claim.work',
    });
  });
  // The same person's job that names a practice reaches that one alone.
  const narrow = leased(shared, { person: admin, practices: [a4] });
  await inOne(shared, async (on) => {
    const given = await begin(on, narrow);
    assert.deepEqual([given.every_practice, given.practices], [false, [a4]]);
    const { all, practices } = await scopeOf(on);
    assert.deepEqual([all, practices], [false, [a4]]);
  });
  // A lease that ran out and was not taken again is still its holder's, and is not made longer.
  const late = leased(shared, { leaseUntil: "now() - interval '1 hour'" });
  const kept = rowOf(shared, late.step);
  assert.equal(await wordOf(shared, late), 'opened');
  assert.equal(rowOf(shared, late.step), kept);
});

/** How often the transaction has read each table and index that a step stands on. */
async function reads(on: Client): Promise<Record<string, number>> {
  const { rows } = await on.query<{ name: string; count: number }>(
    `SELECT c.relname AS name, pg_stat_get_xact_numscans(c.oid)::integer AS count
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname IN ('queue', 'identity', 'platform') AND c.relkind IN ('r', 'i')
        AND pg_stat_get_xact_numscans(c.oid) > 0`,
  );
  return Object.fromEntries(rows.map(({ name, count }) => [name, count]));
}

test('step scope: whoever does not hold the token is told "gone" and nothing else [ADR-014, SR-P2-014]', async () => {
  const database = await made();
  const [of, other] = [leased(database), leased(database)];
  const [failed, failedWithLease] = [leased(database), leased(database)];
  const [takenAgain, waits, planted] = [leased(database), leased(database), leased(database)];
  // Even where the hash of a shorter text stood in the row: only 32 bytes are a token.
  const short = of.token.subarray(0, 31);
  server.sql(
    database,
    `UPDATE queue.step SET state = 'failed', failed_code = 'crashes_used_up', failed_at = now(),
            lease_until = NULL, lease_hash = NULL WHERE id = '${failed.step}';
     -- A step that has failed holds no lease. That its state is asked too shows without the rule.
     ALTER TABLE queue.step DROP CONSTRAINT step_failed_without_lease;
     UPDATE queue.step SET state = 'failed', failed_code = 'crashes_used_up', failed_at = now()
      WHERE id = '${failedWithLease.step}';
     UPDATE queue.step SET lease_hash = sha256('of the next worker'), crashes = 2 WHERE id = '${takenAgain.step}';
     UPDATE queue.step SET lease_hash = NULL, lease_until = NULL WHERE id = '${waits.step}';
     UPDATE queue.step SET lease_hash = decode('${hexOf(short)}', 'hex') WHERE id = '${planted.step}';
     -- Among so many that the step is looked for by its id.
     INSERT INTO queue.step (firm_id, job_id, class, runtime, step_kind, subject_kind, subject_id, step_key,
                             priority, due_at, crashes, failures, max_crashes, max_failures, state)
     SELECT '${firmA}', '${of.job}', 'normal', 'none', 'sample.kind', 'sample', uuidv7(), sha256(int4send(n)),
            5, now(), 0, 0, 5, 3, 'ready' FROM generate_series(1, 2000) n;
     ANALYZE queue.step`,
  );
  // A step of a run of the platform is not opened here, with whatever token.
  const run = server.sql(
    database,
    `WITH run AS (
       INSERT INTO identity.platform_job (purpose, run_key, concerned_firm_id, state, recurring)
       VALUES ('metering', sha256('a run'), '${firmA}', 'queued', false) RETURNING id
     ), step AS (
       INSERT INTO queue.platform_step
         (firm_id, platform_job_id, class, runtime, step_kind, subject_kind, subject_id, step_key, priority,
          due_at, crashes, failures, max_crashes, max_failures, state, lease_until, lease_hash)
       SELECT '${firmA}', id, 'normal', 'none', 'sample.run', 'sample', '${subject}', sha256('a step'), 5,
              now(), 1, 0, 5, 3, 'ready', now() + interval '90 seconds', decode('${hexOf(of.token)}', 'hex')
         FROM run RETURNING id
     ) SELECT id FROM step`,
  );
  const gone = (step: string | null, token: Buffer | null): Promise<Record<string, number>> =>
    inOne(database, async (on) => {
      const before = await reads(on);
      const { rows } = await on.query<Answer>(call(step, token));
      const after = await reads(on);
      assert.deepEqual(rows, [untold('gone')]);
      assert.deepEqual(await scopeOf(on), noScope);
      const { rows: identifier } = await on.query<{ given: string | null }>(
        'SELECT pg_current_xact_id_if_assigned()::text AS given',
      );
      assert.equal(identifier[0]?.given, null, 'nothing was written or locked');
      return Object.fromEntries(
        Object.entries(after)
          .map(([name, count]): [string, number] => [name, count - (before[name] ?? 0)])
          .filter(([, count]) => count > 0),
      );
    });
  // The same read of the same index, whatever was wrong, and no other.
  for (const [step, token] of [
    [of.step, tokenOf('nobody')],
    [of.step, other.token],
    [nowhere, of.token],
    [of.step, short],
    [of.step, Buffer.concat([of.token, Buffer.from([0])])],
    [of.step, Buffer.alloc(0)],
    // What stands in the row is no token.
    [of.step, hashOf(of.token)],
    [planted.step, short],
    [failed.step, failed.token],
    [failedWithLease.step, failedWithLease.token],
    [takenAgain.step, takenAgain.token],
    [waits.step, waits.token],
    [run, of.token],
  ] as const) {
    assert.deepEqual(await gone(step, token), { step_pkey: 1 });
  }
  // With nothing in place of either there is nothing to look for.
  for (const [step, token] of [
    [null, of.token],
    [of.step, null],
    [waits.step, null],
    [null, null],
  ] as const) {
    await gone(step, token);
  }
  assert.equal(await wordOf(database, of), 'opened', 'the right one still opens');
});

test('step scope: an ended job, a closed firm and a person who works no more open nothing [ADR-014, FR-P2-069]', async () => {
  const database = await made();
  for (const state of ['done', 'failed', 'stopped']) {
    const of = leased(database);
    endJob(database, of.job, state);
    assert.equal(await wordOf(database, of), 'ended', state);
  }
  // A job that runs is not ended.
  const running = leased(database);
  server.sql(database, `UPDATE identity.job SET state = 'running' WHERE id = '${running.job}'`);
  assert.equal(await wordOf(database, running), 'opened');

  const of = leased(database);
  const person = (state: string): void => {
    server.sql(database, `UPDATE identity.account SET state = '${state}' WHERE id = '${biller}'`);
  };
  for (const state of ['suspended', 'disabled', 'frozen', 'deactivated']) {
    person(state);
    assert.equal(await wordOf(database, of), 'person_stopped', state);
  }
  person('active');
  assert.equal(await wordOf(database, of), 'opened');
  for (const one of [ofClient, restored]) {
    const theirs = leased(database, { person: one, practices: [] });
    assert.equal(await wordOf(database, theirs), 'person_stopped');
  }

  const firm = (state: string): void => {
    server.sql(
      database,
      `UPDATE identity.firm SET state = '${state}',
              restricted_administration = ${state === 'closed' ? 'NULL' : 'false'} WHERE id = '${firmA}'`,
    );
  };
  // As the staff opener: every state but one, and the caller is told which.
  for (const state of ['setup', 'suspended_contract', 'suspended_security', 'leaving']) {
    firm(state);
    const given = await answerOf(database, of);
    assert.deepEqual([given.answer, given.firm_state], ['opened', state]);
  }
  firm('closed');
  assert.equal(await wordOf(database, of), 'firm_closed');
  const ofB = leased(database, { firm: firmB, person: adminB, practices: [b1] });
  assert.equal(await wordOf(database, ofB), 'opened', 'the other firm is not touched');

  // Wrong in everything, and put right from the front: each answer comes before the next.
  person('disabled');
  server.sql(
    database,
    `UPDATE identity.practice_assignment SET state = 'ended', ended_at = now() WHERE account_id = '${biller}'`,
  );
  const last = leased(database);
  endJob(database, last.job, 'stopped');
  assert.equal(await wordOf(database, last), 'ended');
  assert.equal(await wordOf(database, of), 'firm_closed');
  firm('active');
  assert.equal(await wordOf(database, of), 'person_stopped');
  person('active');
  assert.equal(await wordOf(database, of), 'rights_gone');
});

test('step scope: a practice that the person lost ends the work, and is not left out in silence [FR-P2-069, LD-192]', async () => {
  const database = await made();
  const three = leased(database, { practices: [a1, a2, a3] });
  const wide = leased(database, { person: admin, practices: null });
  const named = leased(database, { person: admin, practices: [a1, a4] });
  for (const one of [three, wide, named]) assert.equal(await wordOf(database, one), 'opened');
  // One that was never the person's beside one that is; and all, for a person who has some.
  // That a colleague is assigned to it by name changes nothing.
  server.sql(
    database,
    `INSERT INTO identity.account (id, firm_id, kind, state) VALUES ('${uuid('c6')}', '${firmA}', 'firm_user', 'active');
     INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
     VALUES ('${firmA}', '${uuid('c6')}', false, '${a4}', 'in_force')`,
  );
  for (const practices of [[a1, a4], null]) {
    assert.equal(await wordOf(database, leased(database, { practices })), 'rights_gone');
  }

  const practice = (id: string, state: string): void => {
    server.sql(database, `UPDATE identity.practice SET state = '${state}' WHERE id = '${id}'`);
  };
  // An assignment stays when its practice is archived: the practice is asked as well.
  for (const state of ['archived', 'deleting']) {
    practice(a2, state);
    assert.equal(await wordOf(database, three), 'rights_gone', state);
    assert.equal(await wordOf(database, named), 'opened', 'it does not name that one');
    assert.equal(await wordOf(database, wide), 'opened', 'one that is archived is none of all');
  }
  practice(a1, 'archived');
  assert.equal(await wordOf(database, named), 'rights_gone', 'for one who has them all too');
  for (const state of ['setup', 'active']) {
    practice(a1, state);
    practice(a2, state);
    assert.equal(await wordOf(database, three), 'opened', state);
  }

  const assignment = (state: string, where: string): string =>
    `UPDATE identity.practice_assignment SET state = '${state}',
            ended_at = ${state === 'ended' ? 'clock_timestamp()' : 'NULL'} WHERE ${where}`;
  const ofTwo = `account_id = '${biller}' AND practice_id = '${a2}'`;
  server.sql(database, assignment('ended', ofTwo));
  assert.equal(await wordOf(database, three), 'rights_gone');
  assert.equal(await wordOf(database, leased(database, { practices: [a1, a3] })), 'opened');
  // An end that is not committed yet is none, and the first transaction after it finds it.
  server.sql(database, assignment('in_force', ofTwo));
  await connected(server.url(database), async (other) => {
    await other.query('BEGIN');
    await other.query(assignment('ended', ofTwo));
    assert.equal(await wordOf(database, three), 'opened');
    await other.query('COMMIT');
  });
  assert.equal(await wordOf(database, three), 'rights_gone');
  server.sql(database, assignment('in_force', ofTwo));

  // All of them by name are not "all".
  server.sql(
    database,
    `${assignment('ended', `account_id = '${admin}'`)};
     INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
     SELECT '${firmA}', '${admin}', false, id, 'in_force' FROM identity.practice WHERE firm_id = '${firmA}'`,
  );
  assert.equal(await wordOf(database, wide), 'rights_gone');
  assert.equal(await wordOf(database, named), 'opened');

  // A job whose practices are not known yet, or are not as many as it says.
  for (const wrong of [
    { resolved: false },
    { resolved: false, person: adminB, firm: firmB, practices: null },
    { count: 3 },
    { count: 1 },
    { practices: [], count: 2 },
  ]) {
    const word = await wordOf(database, leased(database, wrong));
    assert.equal(word, 'rights_gone', JSON.stringify(wrong));
  }

  // Not refused: a job of no practice reaches none, and a practice gained is not added.
  const none = await answerOf(database, leased(database, { practices: [] }));
  assert.deepEqual([none.answer, none.every_practice, none.practices], ['opened', false, []]);
  server.sql(
    database,
    `INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
     VALUES ('${firmA}', '${biller}', false, '${a4}', 'in_force')`,
  );
  assert.deepEqual((await answerOf(database, three)).practices, [a1, a2, a3]);
});

test('step scope: the permissions are those the person holds now, read as the staff opener reads them [LD-192, FR-P1-142]', async () => {
  const database = await made();
  const session = createHash('sha256').update('an invented session').digest('base64url');
  server.sql(
    database,
    `INSERT INTO identity.session
       (firm_id, account_id, identifier_hash, started_at, last_activity_at, last_authenticated_at, state)
     VALUES ('${firmA}', '${admin}', sha256(convert_to('${session}', 'UTF8')), clock_timestamp() - interval '3 minutes',
             clock_timestamp() - interval '1 minute', clock_timestamp() - interval '2 minutes', 'active')`,
  );
  const of = leased(database, { person: admin, practices: null });
  const pairs = ({ permissions, marks }: Answer): string[] =>
    (permissions ?? []).map((name, index) => `${name} ${marks?.[index] ?? ''}`);
  const held = async (): Promise<string[]> => {
    const given = await answerOf(database, of);
    assert.equal(given.answer, 'opened');
    // The two functions hold the reading twice: what one finds, the other finds.
    await connected(server.url(database, 'rcm_application'), (on) =>
      inTransaction(on, async () => {
        const { rows } = await on.query<Answer>('SELECT * FROM platform.scope_begin($1)', [
          session,
        ]);
        assert.ok(rows[0]);
        assert.deepEqual(pairs(rows[0]), pairs(given));
        assert.equal(rows[0].every_practice, given.every_practice);
      }),
    );
    return pairs(given);
  };
  // Whether the administration of the firm is restricted, too, in both of its values.
  for (const value of [true, false]) {
    server.sql(
      database,
      `UPDATE identity.firm SET restricted_administration = ${String(value)} WHERE id = '${firmA}'`,
    );
    const ofStaff = await connected(server.url(database, 'rcm_application'), (on) =>
      inTransaction(on, () =>
        on.query<Answer>('SELECT * FROM platform.scope_begin($1)', [session]),
      ),
    );
    const given = await answerOf(database, of);
    assert.deepEqual(
      [ofStaff.rows[0]?.restricted_administration, given.restricted_administration],
      [value, value],
    );
  }
  const heldAfter = async (statement: string): Promise<string[]> => {
    server.sql(database, statement);
    return await held();
  };
  assert.deepEqual(await held(), [
    'claim.read assigned',
    'claim.read firm',
    'claim.work assigned',
    'user.role.assign firm',
  ]);
  assert.deepEqual(
    await heldAfter(
      `UPDATE identity.role_grant SET state = 'ended', ended_at = clock_timestamp()
        WHERE account_id = '${admin}' AND role_code = 'biller'`,
    ),
    ['claim.read firm', 'user.role.assign firm'],
    'a grant that ended',
  );
  assert.deepEqual(
    await heldAfter(
      `UPDATE identity.permission SET state = 'withdrawn' WHERE name = 'user.role.assign'`,
    ),
    ['claim.read firm'],
    'a permission that was withdrawn',
  );
  // The grant of a colleague gives nothing, and neither does one of this person in another
  // firm, which no reference lets in and only a superuser can plant.
  assert.deepEqual(
    await heldAfter(
      `SET session_replication_role = 'replica';
       INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state)
       VALUES ('${firmB}', '${admin}', 'firm_user', 'biller', 'firm', 'in_force')`,
    ),
    ['claim.read firm'],
  );
  assert.deepEqual(
    await heldAfter(
      `UPDATE identity.role SET state = 'withdrawn' WHERE code = 'firm_administrator'`,
    ),
    [],
    'a role that was withdrawn',
  );
  // With no permission left the scope opens all the same: the right to an operation is
  // tested where it runs, and the signed list lacks it.
  await inOne(database, async (on) => {
    assert.equal((await begin(on, of)).answer, 'opened');
    const scope = await scopeOf(on);
    assert.deepEqual([scope.reads, scope.works, scope.assigns], [false, false, false]);
  });
});

test('step scope, two firms: a step of one firm never opens a scope of the other [FR-P2-001, FR-P2-067, SR-P2-014]', async () => {
  const database = await made();
  const ofA = leased(database);
  const ofB = leased(database, {
    firm: firmB,
    person: adminB,
    practices: [b1],
    purpose: 'sample.of_b',
  });
  await asJob(database, async (on) => {
    for (const [of, firm, account, practices, purpose] of [
      [ofB, firmB, adminB, [b1], 'sample.of_b'],
      [ofA, firmA, biller, [a1, a2], 'sample.run_notes'],
    ] as const) {
      await inTransaction(on, async () => {
        const given = await begin(on, of);
        assert.deepEqual(
          [given.answer, given.firm_id, given.account_id, given.job_id],
          ['opened', firm, account, of.job],
        );
        const scope = await scopeOf(on);
        assert.deepEqual(
          [scope.firm, scope.account, scope.practices, scope.purpose],
          [firm, account, practices, purpose],
        );
      });
    }
  });
  for (const [step, token] of [
    [ofA.step, ofB.token],
    [ofB.step, ofA.token],
    [ofA.job, ofA.token],
  ] as const) {
    assert.equal(await wordOf(database, { step, token }), 'gone');
  }

  // Rows that no reference lets in, planted as only a superuser can. The firm is asked at
  // each table by itself, so that a broken reference opens nothing either.
  const planted = (statement: string): void => {
    server.sql(database, `SET session_replication_role = 'replica'; ${statement}`);
  };
  // A step of B whose job is A's.
  const crossed = leased(database);
  planted(`UPDATE queue.step SET firm_id = '${firmB}' WHERE id = '${crossed.step}'`);
  assert.equal(await wordOf(database, crossed), 'gone');
  // A job of A whose person is of B.
  const foreign = leased(database, { practices: [] });
  planted(`UPDATE identity.job SET started_by = '${adminB}' WHERE id = '${foreign.job}'`);
  assert.equal(await wordOf(database, foreign), 'gone');
  // An assignment in B gives nothing in A, whether of one practice or of all.
  const [one, all] = [leased(database, { practices: [a4] }), leased(database, { practices: null })];
  const assigned = (firm: string, practice: string | null): string =>
    `INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
     VALUES ('${firm}', '${biller}', ${String(practice === null)}, ${practice === null ? 'NULL' : `'${practice}'`}, 'in_force')`;
  planted(`${assigned(firmB, a4)}; ${assigned(firmB, null)}`);
  assert.equal(await wordOf(database, one), 'rights_gone');
  assert.equal(await wordOf(database, all), 'rights_gone');
  // A practice of B among those of the job, though the person is assigned to it in A.
  const mixed = leased(database);
  const second = (job: string): string => `job_id = '${job}' AND practice_id = '${a2}'`;
  planted(
    `UPDATE identity.job_practice SET practice_id = '${b1}' WHERE ${second(mixed.job)}; ${assigned(firmA, b1)}`,
  );
  assert.equal(await wordOf(database, mixed), 'rights_gone');
  // A practice of the job that is written down in B is not the job's.
  const strayed = leased(database);
  planted(`UPDATE identity.job_practice SET firm_id = '${firmB}' WHERE ${second(strayed.job)}`);
  assert.equal(await wordOf(database, strayed), 'rights_gone');
  // And one more that is written down in B is not added.
  const added = leased(database, { practices: [a1] });
  planted(
    `INSERT INTO identity.job_practice (firm_id, job_id, practice_id) VALUES ('${firmB}', '${added.job}', '${b1}')`,
  );
  const given = await answerOf(database, added);
  assert.deepEqual([given.answer, given.practices], ['opened', [a1]]);
});

test('step scope: the purpose is of the job, or of the step where its kind says so [ADR-014, LD-192]', async () => {
  const purposeOf = (wanted: Wanted): Promise<unknown[]> =>
    inOne(shared, async (on) => {
      const given = await begin(on, leased(shared, wanted));
      return [given.kind, given.purpose, (await scopeOf(on)).purpose];
    });
  const ofJob = 'sample.of_job';
  assert.deepEqual(await purposeOf({ purpose: ofJob }), ['sample.kind', ofJob, ofJob]);
  const ofStep = 'sample.of_step';
  assert.deepEqual(await purposeOf({ purpose: ofJob, kind: 'sample.agent', stepPurpose: ofStep }), [
    'sample.agent',
    ofStep,
    ofStep,
  ]);
  // The longest there is, whole.
  const widest = `${'a'.repeat(32)}.${'b'.repeat(20)}.${'c'.repeat(9)}`;
  assert.equal(widest.length, 63);
  assert.deepEqual(await purposeOf({ purpose: widest }), ['sample.kind', widest, widest]);

  // A kind says "of the step" and the step has none, which the reference to the kind refuses:
  // then no scope is signed, and least of all with the purpose of the job.
  const database = await made();
  const without = leased(database);
  server.sql(
    database,
    `SET session_replication_role = 'replica';
     UPDATE queue.step_kind SET purpose_from = 'step' WHERE code = 'sample.kind'`,
  );
  await inOne(database, async (on) => {
    assert.equal(await attempt(on, call(without.step, without.token)), '22023');
    assert.deepEqual(await scopeOf(on), noScope);
  });
});

test('step scope: a step that changes before it is held opens nothing that can be used [ADR-014, ADR-055]', async () => {
  const database = await made();
  for (const [what, change] of [
    ['taken again', `UPDATE queue.step SET lease_hash = sha256('of the next worker')`],
    [
      'failed',
      `UPDATE queue.step SET state = 'failed', failed_code = 'crashes_used_up', failed_at = now(),
              lease_until = NULL, lease_hash = NULL`,
    ],
    ['finished', 'DELETE FROM queue.step'],
  ] as const) {
    const of = leased(database);
    const ofB = leased(database, { firm: firmB, person: adminB, practices: [b1] });
    await connected(server.url(database), async (other) => {
      await other.query('BEGIN');
      await other.query(`${change} WHERE id = '${of.step}'`);
      await inOne(database, async (on) => {
        await on.query('SAVEPOINT before');
        // It reads the row as it is committed, writes the scope, and waits for the row.
        const opening = on.query(call(of.step, of.token)).then(
          () => 'opened',
          (error: unknown) => (error as DatabaseError).code,
        );
        await waiting(database);
        await other.query('COMMIT');
        assert.equal(await opening, changedMeanwhile, what);
        await assert.rejects(on.query('SELECT 1'), { code: '25P02' }, 'the transaction is over');
        // A caller that goes on from a savepoint has no scope, and gets none here any more.
        await on.query('ROLLBACK TO before');
        assert.deepEqual(await scopeOf(on), noScope, what);
        for (const one of [of, ofB]) {
          assert.equal(await attempt(on, call(one.step, one.token)), alreadyUnderWay);
        }
      });
    });
    // The next transaction is told that it is gone.
    assert.equal(await wordOf(database, of), 'gone', what);
  }
  // A lease that was only made longer is the same lease.
  const of = leased(database);
  await connected(server.url(database), async (other) => {
    await other.query('BEGIN');
    await other.query(
      `UPDATE queue.step SET lease_until = now() + interval '3 minutes' WHERE id = '${of.step}'`,
    );
    const word = wordOf(database, of);
    await waiting(database);
    await other.query('COMMIT');
    assert.equal(await word, 'opened');
    // A row that stays held: the opener waits as long as its caller allows, and opens nothing.
    await other.query('BEGIN');
    await other.query(`SELECT FROM queue.step WHERE id = '${of.step}' FOR UPDATE`);
    await inOne(database, async (on) => {
      await on.query("SET LOCAL lock_timeout = '50ms'");
      assert.equal(await attempt(on, call(of.step, of.token)), notInTime);
      assert.deepEqual(await scopeOf(on), noScope);
    });
    await other.query('ROLLBACK');
  });
});

test('step scope: a right that is lost while the opener waits for the step opens nothing [FR-P2-069, LD-192]', async () => {
  const database = await made();
  /** The opener waits for the step, `change` is committed, and the step is let go. */
  const afterWaiting = async (of: Leased, change: string): Promise<unknown> =>
    await connected(server.url(database), async (other) => {
      await other.query('BEGIN');
      await other.query(`SELECT FROM queue.step WHERE id = '${of.step}' FOR NO KEY UPDATE`);
      return await inOne(database, async (on) => {
        await on.query('SAVEPOINT before');
        const opening = begin(on, of).then(
          ({ answer }) => answer,
          (error: unknown) => (error as DatabaseError).code,
        );
        await waiting(database);
        server.sql(database, change);
        await other.query('COMMIT');
        const given = await opening;
        if (given !== 'opened') {
          await on.query('ROLLBACK TO before');
          assert.deepEqual(await scopeOf(on), noScope);
        }
        return given;
      });
    });
  const account = (state: string): string =>
    `UPDATE identity.account SET state = '${state}' WHERE id = '${biller}'`;
  const firm = (state: string, restricted: string): string =>
    `UPDATE identity.firm SET state = '${state}', restricted_administration = ${restricted} WHERE id = '${firmA}'`;
  const assignment = (state: string): string =>
    `UPDATE identity.practice_assignment SET state = '${state}',
            ended_at = ${state === 'ended' ? 'clock_timestamp()' : 'NULL'}
      WHERE account_id = '${biller}' AND practice_id = '${a2}'`;
  const practice = (state: string): string =>
    `UPDATE identity.practice SET state = '${state}' WHERE id = '${a2}'`;
  for (const [what, change, next, back] of [
    ['the person is suspended', account('suspended'), 'person_stopped', account('active')],
    ['an assignment ends', assignment('ended'), 'rights_gone', assignment('in_force')],
    ['a practice is archived', practice('archived'), 'rights_gone', practice('active')],
    ['the firm is closed', firm('closed', 'NULL'), 'firm_closed', firm('active', 'false')],
  ] as const) {
    const of = leased(database);
    assert.equal(await afterWaiting(of, change), changedMeanwhile, what);
    assert.equal(await wordOf(database, of), next, what);
    server.sql(database, back);
    assert.equal(await wordOf(database, of), 'opened', what);
  }
  const ended = leased(database);
  const stops = `UPDATE identity.job SET state = 'stopped', end_cause = 'user_gone', finished_at = now()
                  WHERE id = '${ended.job}'`;
  assert.equal(await afterWaiting(ended, stops), changedMeanwhile, 'the job is stopped');
  assert.equal(await wordOf(database, ended), 'ended');

  // What does not refuse the scope but is in it, or beside it: signed as it was, it would be
  // more than the person holds.
  const withdraws = leased(database);
  const withdrawn = `UPDATE identity.permission SET state = 'withdrawn' WHERE name = 'claim.work'`;
  assert.equal(await afterWaiting(withdraws, withdrawn), changedMeanwhile, 'a permission');
  const after = await answerOf(database, withdraws);
  assert.deepEqual([after.answer, after.permissions], ['opened', ['claim.read']]);
  // Another in its place, with the same mark.
  const exchanged = leased(database);
  const instead = `UPDATE identity.role_permission AS held SET permission_id = other.id
                     FROM identity.permission AS other, identity.role AS r
                    WHERE other.name = 'user.role.assign' AND r.id = held.role_id AND r.code = 'biller'
                      AND held.permission_id = (SELECT id FROM identity.permission WHERE name = 'claim.read')`;
  assert.equal(await afterWaiting(exchanged, instead), changedMeanwhile, 'another permission');
  assert.deepEqual((await answerOf(database, exchanged)).permissions, ['user.role.assign']);
  // Its mark alone, which is not in the scope but is told beside it.
  const marked = leased(database);
  const wider = `UPDATE identity.role_permission SET scope_mark = 'firm' WHERE scope_mark = 'assigned'`;
  assert.equal(await afterWaiting(marked, wider), changedMeanwhile, 'a mark');
  assert.deepEqual((await answerOf(database, marked)).marks, ['firm']);
  const leaves = leased(database);
  assert.equal(await afterWaiting(leaves, firm('leaving', 'false')), changedMeanwhile);
  assert.equal((await answerOf(database, leaves)).firm_state, 'leaving');
  const restricts = leased(database);
  assert.equal(await afterWaiting(restricts, firm('leaving', 'true')), changedMeanwhile);
  assert.equal((await answerOf(database, restricts)).restricted_administration, true);

  // A wait alone, and a change that touches nothing of this scope, take nothing away: the
  // job begins to run, a colleague is stopped, and the person gains a practice.
  const still = leased(database);
  for (const change of [
    'SELECT 1',
    `UPDATE identity.job SET state = 'running' WHERE id = '${still.job}'`,
    `UPDATE identity.account SET state = 'suspended' WHERE id = '${admin}'`,
    `INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
     VALUES ('${firmA}', '${biller}', false, '${a4}', 'in_force')`,
  ]) {
    assert.equal(await afterWaiting(still, change), 'opened', change);
  }
});

test('step scope: it is opened first in its transaction, and once [ADR-002]', async () => {
  const of = leased(shared);
  const other = leased(shared, { firm: firmB, person: adminB, practices: [b1] });
  const right = call(of.step, of.token);
  const ofOther = call(other.step, other.token);
  const wrong = call(nowhere, null);
  await asJob(shared, async (on) => {
    await inTransaction(on, async () => {
      assert.equal(await attempt(on, right), 1);
      for (const again of [right, ofOther, wrong]) {
        assert.equal(await attempt(on, again), alreadyUnderWay);
      }
      assert.equal((await scopeOf(on)).firm, firmA, 'the first scope stands');
      await on.query(`SELECT set_config('rcm.scope_head', '', true)`);
      assert.equal(await attempt(on, ofOther), alreadyUnderWay, 'after the carrier was cleared');
      await on.query('RESET ALL');
      assert.equal(await attempt(on, ofOther), alreadyUnderWay, 'after RESET ALL');
    });
    await inTransaction(on, async () => {
      await on.query('SAVEPOINT before');
      await on.query(right);
      await on.query('ROLLBACK TO before');
      assert.deepEqual(await scopeOf(on), noScope);
      assert.equal(await attempt(on, ofOther), alreadyUnderWay, 'after a rollback to a savepoint');
    });
    await inTransaction(on, async () => {
      await on.query('SELECT pg_current_xact_id()');
      assert.equal(await attempt(on, right), alreadyUnderWay, 'after a write');
      assert.equal(await attempt(on, wrong), alreadyUnderWay, 'whatever is handed over');
      assert.deepEqual(await scopeOf(on), noScope);
    });
    // Before anything is read: while another holds the table, the refusal comes at once.
    await connected(server.url(shared), async (holder) => {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE queue.step IN ACCESS EXCLUSIVE MODE');
      await on.query("SET lock_timeout = '50ms'");
      await inTransaction(on, async () => {
        assert.equal(await attempt(on, right), notInTime, 'the control: else it reads the table');
      });
      await inTransaction(on, async () => {
        await on.query('SELECT pg_current_xact_id()');
        assert.equal(await attempt(on, right), alreadyUnderWay);
      });
      await on.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
      assert.equal(await attempt(on, right), alreadyUnderWay);
      await on.query('ROLLBACK');
      await holder.query('ROLLBACK');
    });
    // A transaction of another level could read a person who was stopped since as active.
    for (const level of ['REPEATABLE READ', 'SERIALIZABLE']) {
      await on.query(`BEGIN ISOLATION LEVEL ${level}`);
      await on.query('SELECT FROM pg_namespace');
      assert.equal(await attempt(on, right), alreadyUnderWay, level);
      assert.deepEqual(await scopeOf(on), noScope);
      await on.query('ROLLBACK');
    }
    await inTransaction(on, async () => {
      assert.equal(await attempt(on, ofOther), 1);
      assert.equal((await scopeOf(on)).firm, firmB, 'the next transaction opens');
    });
  });
});

test('step scope: the login of its kind alone opens one, and none holds an envelope [ADR-014, ADR-003]', async () => {
  const of = leased(shared);
  const calls = [
    call(of.step, of.token),
    { text: 'SELECT queue.step_hold($1, $2)', values: [of.step, hashOf(of.token)] },
  ];
  const answers = async (on: Client): Promise<(string | number)[]> => {
    const given: (string | number)[] = [];
    for (const one of calls) given.push(await attempt(on, one));
    return given;
  };
  const refused = [notPermitted, notPermitted];
  const jobs = ['rcm_job_interactive', 'rcm_job_normal', 'rcm_job_bulk'];
  for (const { name } of [...logins, ...owners]) {
    const given = await connected(server.url(shared), async (on) => {
      await on.query(`SET ROLE ${name}`);
      return await inTransaction(on, () => answers(on));
    });
    // The owner of the queue may call what it owns; it is no way to a scope. Whoever only took
    // the name of a job's login may call the opener, which job-logins.test.ts holds to "gone".
    const expected = {
      [scopeOwner]: [1, 1],
      rcm_owner_queue: [notPermitted, 1],
      ...Object.fromEntries(jobs.map((job) => [job, [1, notPermitted]])),
    }[name];
    assert.deepEqual(given, expected ?? refused, name);
  }
  // The logins themselves, too, and not only a superuser that takes their name.
  for (const { name } of logins) {
    await connected(server.url(shared, name), (on) =>
      inTransaction(on, async () => {
        await on.query('SET TRANSACTION READ WRITE');
        const expected = jobs.includes(name) ? [1, notPermitted] : refused;
        assert.deepEqual(await answers(on), expected, name);
      }),
    );
  }
  assert.deepEqual(
    functions
      .filter(({ name }) => /\.(step_hold|scope_begin_step)$/.test(name))
      .map(({ name, arguments: types, owner, definer, execute }) =>
        [name, ...types, owner, definer, ...execute].join(' '),
      )
      .sort(),
    [
      'platform.scope_begin_step uuid bytea rcm_owner_scope true rcm_job_interactive rcm_job_normal rcm_job_bulk',
      'queue.step_hold uuid bytea rcm_owner_queue true rcm_owner_scope',
    ],
  );
});

test('step scope: its owner reads what it asks and changes nothing of the queue [ADR-014, ADR-002]', async () => {
  const readsOf = (name: string): unknown =>
    tables
      .find((table) => table.name === name)
      ?.ownerReads?.find(({ owner }) => owner === scopeOwner)?.columns;
  assert.deepEqual(
    [
      'queue.step',
      'queue.step_kind',
      'identity.job_practice',
      'identity.practice',
      'queue.platform_step',
      'queue.turn',
    ].map(readsOf),
    [
      [
        ...['id', 'firm_id', 'job_id', 'step_kind', 'purpose', 'subject_kind', 'subject_id'],
        ...['lease_hash', 'state'],
      ],
      ['code', 'purpose_from', 'role'],
      ['firm_id', 'job_id', 'practice_id'],
      ['id', 'firm_id', 'state'],
      [
        ...['id', 'firm_id', 'platform_job_id', 'step_kind', 'subject_kind', 'subject_id'],
        ...['lease_hash', 'state'],
      ],
      undefined,
    ],
  );
  const of = leased(shared);
  await asOwnerInOne(shared, async (on) => {
    for (const table of ['queue.step', 'queue.platform_step', 'queue.step_kind', 'queue.turn']) {
      for (const statement of [
        `UPDATE ${table} SET class = class`,
        `DELETE FROM ${table}`,
        `INSERT INTO ${table} DEFAULT VALUES`,
      ]) {
        assert.equal(await attempt(on, statement), notPermitted, statement);
      }
    }
    for (const table of ['identity.job', 'identity.job_practice']) {
      assert.equal(await attempt(on, `DELETE FROM ${table}`), notPermitted, table);
      assert.equal(await attempt(on, `UPDATE ${table} SET firm_id = firm_id`), notPermitted, table);
    }
    // A lock on a row asks for the right to change it, which this owner does not hold.
    for (const clause of ['UPDATE', 'NO KEY UPDATE', 'SHARE', 'KEY SHARE']) {
      const locks = `SELECT id FROM queue.step WHERE id = '${of.step}' FOR ${clause}`;
      assert.equal(await attempt(on, locks), notPermitted, clause);
    }
    for (const column of ['lease_until', 'crashes', 'step_key']) {
      assert.equal(await attempt(on, `SELECT ${column} FROM queue.step`), notPermitted, column);
    }
  });
});

test('step scope: an envelope is held by the hash of its token alone, and says whether it is [ADR-014, ADR-055]', async () => {
  const of = leased(shared);
  const failed = leased(shared);
  const hash = hashOf(of.token);
  const isHeld = async (on: Client, step: string | null, by: Buffer | null): Promise<unknown> =>
    (await on.query<{ held: unknown }>('SELECT queue.step_hold($1, $2) AS held', [step, by]))
      .rows[0]?.held;
  const other = (clause: string): Promise<string | number> =>
    connected(server.url(shared), (on) =>
      inTransaction(on, () =>
        attempt(on, `SELECT FROM queue.step WHERE id = '${of.step}' FOR ${clause} NOWAIT`),
      ),
    );
  await asOwnerInOne(shared, async (on) => {
    for (const [step, by] of [
      [nowhere, hash],
      [of.step, hashOf(tokenOf('nobody'))],
      [of.step, hashOf(failed.token)],
      [of.step, of.token],
      [null, hash],
      [of.step, null],
    ] as const) {
      assert.equal(await isHeld(on, step, by), false);
    }
    assert.equal(await other('NO KEY UPDATE'), 1, 'none of these held it');
    assert.equal(await isHeld(on, of.step, hash), true);
    assert.equal(await other('NO KEY UPDATE'), notInTime);
    // What only refers to the row does not wait for it.
    assert.equal(await other('KEY SHARE'), 1);
  });
  // A step that has failed is held by nobody, also if it kept its lease.
  await connected(server.url(shared), (on) =>
    inTransaction(on, async () => {
      await on.query('ALTER TABLE queue.step DROP CONSTRAINT step_failed_without_lease');
      await on.query(
        `UPDATE queue.step SET state = 'failed', failed_code = 'crashes_used_up', failed_at = now()
          WHERE id = $1`,
        [failed.step],
      );
      assert.equal(await isHeld(on, failed.step, hashOf(failed.token)), false);
    }),
  );
});

test('step scope: the check reports a right that was given and a body that was changed [ADR-014, ADR-005]', async () => {
  const database = await made();
  assert.deepEqual(await catalogueDifferences(server.url(database)), []);
  server.sql(
    database,
    `GRANT EXECUTE ON FUNCTION platform.scope_begin_step TO rcm_application;
     GRANT EXECUTE ON FUNCTION queue.step_hold TO rcm_application;
     GRANT UPDATE (lease_hash) ON queue.step TO rcm_owner_scope;
     GRANT SELECT (step_key) ON queue.step TO rcm_owner_scope;
     CREATE OR REPLACE FUNCTION queue.step_hold(step uuid, hash bytea) RETURNS boolean
       LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp RETURN true;
     ALTER FUNCTION platform.scope_begin_step SECURITY INVOKER`,
  );
  assert.deepEqual(await catalogueDifferences(server.url(database)), [
    'platform.scope_begin_step(uuid,bytea): its definition is not the one in function-bodies.json',
    'platform.scope_begin_step(uuid,bytea): rcm_application may execute it, and functions.ts does not say so',
    "platform.scope_begin_step(uuid,bytea): runs with its caller's rights, and functions.ts says its owner's",
    'queue.step: rcm_owner_scope SELECT(step_key) is held and not declared',
    'queue.step: rcm_owner_scope UPDATE(lease_hash) is held and not declared',
    'queue.step_hold(uuid,bytea): its definition is not the one in function-bodies.json',
    'queue.step_hold(uuid,bytea): rcm_application may execute it, and functions.ts does not say so',
  ]);
});

test('step scope: each transaction of a step asks again [ADR-014, FR-P2-069]', async () => {
  const database = await made();
  const of = leased(database);
  await asJob(database, async (on) => {
    const committed = async (): Promise<string> => {
      await on.query('BEGIN');
      const { answer } = await begin(on, of);
      await on.query('COMMIT');
      assert.deepEqual(await scopeOf(on), noScope, 'nothing of it is left after the commit');
      return answer;
    };
    assert.equal(await committed(), 'opened');
    assert.equal(await committed(), 'opened');
    server.sql(database, `UPDATE identity.account SET state = 'suspended' WHERE id = '${biller}'`);
    assert.equal(await committed(), 'person_stopped');
    server.sql(database, `UPDATE identity.account SET state = 'active' WHERE id = '${biller}'`);
    assert.equal(await committed(), 'opened');
    endJob(database, of.job, 'stopped');
    assert.equal(await committed(), 'ended');
  });
});

test('step scope: two openers with one token come one after the other, and one that is undone holds nothing [ADR-014]', async () => {
  const of = leased(shared);
  const before = rowOf(shared, of.step);
  await asJob(shared, async (first) => {
    await inTransaction(first, async () => {
      assert.equal((await begin(first, of)).answer, 'opened');
      // The same lease and so the same worker: the second waits, and then opens too. That its
      // work has no second effect is for the end of the step.
      const second = wordOf(shared, of);
      await waiting(shared);
      await first.query('ROLLBACK');
      assert.equal(await second, 'opened');
    });
    assert.deepEqual(await scopeOf(first), noScope);
  });
  assert.equal(rowOf(shared, of.step), before);
  await connected(server.url(shared), (other) =>
    inTransaction(other, async () => {
      const free = `SELECT FROM queue.step WHERE id = '${of.step}' FOR UPDATE NOWAIT`;
      assert.equal(await attempt(other, free), 1);
    }),
  );
});
