import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { startServer } from '@rcm/test-db';
import type { Client, DatabaseError } from 'pg';
import { catalogueDifferences } from './check-catalogue.ts';
import { functions } from './functions.ts';
import { logins, owners } from './roles.ts';
import { tables } from './tables.ts';
import { attempt, connected, inTransaction } from './test-support/client.ts';
import {
  asQueue,
  firm,
  leasedRun,
  madeQueue,
  oneMoreJob,
  openRun,
  openStep,
  put,
  queueOwner,
  take,
  uuid,
  type LeasedRun,
  type RunAnswer,
} from './test-support/queue.ts';
import {
  carrierNames,
  openerSql,
  opens,
  permissionsOf,
  type Stated,
} from './test-support/scope.ts';

const server = startServer();
after(() => {
  server.stop();
});
/** For the tests that change only the runs and steps they made. */
let shared: string;
before(async () => {
  shared = await madeQueue(server);
});

const scopeOwner = 'rcm_owner_scope';
const notPermitted = '42501';
const alreadyUnderWay = '25001';
const notInTime = '55P03';
const notReady = '55000';
const changedMeanwhile = '40001';
const nowhere = uuid(999_999);
/** A run that names a firm, and one that names none. */
const [ofAFirm, ofNone] = [1, 0];

type Proof = Pick<LeasedRun, 'id' | 'token'>;
const hashOf = (token: Buffer): Buffer => createHash('sha256').update(token).digest();

/** What stands beside every answer but `opened` and `held`. */
const untold = (answer: string): RunAnswer => ({
  answer,
  step_id: null,
  job_id: null,
  kind: null,
  subject_kind: null,
  subject_id: null,
  purpose: null,
  firm_id: null,
  firm_state: null,
  restricted_administration: null,
});
const call = (id: string | null, token: Buffer | null): { text: string; values: unknown[] } => ({
  text: 'SELECT * FROM platform.scope_begin_platform_step($1, $2)',
  values: [id, token],
});

/** Work as the owner of the scope: no login may open the scope of a step yet. */
const asOwner = <T>(database: string, work: (on: Client) => Promise<T>): Promise<T> =>
  connected(server.url(database), async (on) => {
    await on.query(`SET ROLE ${scopeOwner}`);
    await on.query("SET lock_timeout = '10s'");
    return await work(on);
  });
/** In one transaction, which is undone. */
const inOne = <T>(database: string, work: (on: Client) => Promise<T>): Promise<T> =>
  asOwner(database, (on) => inTransaction(on, () => work(on)));
const answerOf = (database: string, of: Proof): Promise<RunAnswer> =>
  inOne(database, (on) => openRun(on, of));
const wordOf = async (database: string, of: Proof): Promise<string> => {
  const given = await answerOf(database, of);
  if (!['opened', 'held'].includes(given.answer)) assert.deepEqual(given, untold(given.answer));
  return given.answer;
};

async function scopeOf(on: Client): Promise<Record<string, unknown>> {
  const { rows } = await on.query<Record<string, unknown>>(
    `SELECT platform.scope_firm()::text AS firm, platform.scope_account()::text AS account,
            platform.scope_kind() AS kind, platform.scope_origin() AS origin,
            platform.scope_all() AS all, platform.scope_practices()::text[] AS practices,
            platform.scope_purpose() AS purpose, platform.scope_session()::text AS session,
            platform.scope_has('claim.read') AS reads,
            platform.scope_has('') AS nothing`,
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
  nothing: null,
};
const rowOf = (database: string, step: string): string =>
  server.sql(database, `SELECT to_jsonb(s) FROM queue.platform_step AS s WHERE id = '${step}'`);

/** What another transaction is told that wants to hold the envelope, and does not wait. */
const wanted = (
  database: string,
  step: string,
  clause = 'NO KEY UPDATE',
): Promise<string | number> =>
  connected(server.url(database), (other) =>
    inTransaction(other, () =>
      attempt(other, `SELECT FROM queue.platform_step WHERE id = '${step}' FOR ${clause} NOWAIT`),
    ),
  );
/** Until a session of the database waits for a lock. */
async function waiting(database: string): Promise<void> {
  const started = Date.now();
  while (
    server.sql(
      'postgres',
      `SELECT count(*) FROM pg_stat_activity WHERE datname = '${database}' AND wait_event_type = 'Lock'`,
    ) !== '1'
  ) {
    assert.ok(Date.now() - started < 30_000, 'nobody waits for the lock');
    await pause(10);
  }
}
const endJob = (database: string, job: string, state = 'done'): void => {
  server.sql(
    database,
    `UPDATE identity.platform_job SET state = '${state}', finished_at = now() WHERE id = '${job}'`,
  );
};
const setFirm = (state: string, restricted = 'false', of = 1): string =>
  `UPDATE identity.firm SET state = '${state}', restricted_administration = ${restricted} WHERE id = '${firm(of)}'`;
/** Rows that no reference lets in, planted as only a superuser can. */
const planted = (database: string, statement: string): void => {
  server.sql(database, `SET session_replication_role = 'replica'; ${statement}`);
};

test('platform step scope: a live lease of a run that names a firm opens the scope of that firm [ADR-014, ADR-002, LD-197]', async () => {
  const of = leasedRun(server, shared, { purpose: 'deletion' });
  const before = rowOf(shared, of.id);
  const subject = server.sql(
    shared,
    `SELECT subject_id FROM queue.platform_step WHERE id = '${of.id}'`,
  );
  await inOne(shared, async (on) => {
    assert.deepEqual(await openRun(on, of), {
      answer: 'opened',
      step_id: of.id,
      job_id: of.job,
      kind: 'sample.run_kind',
      subject_kind: 'sample',
      subject_id: subject,
      purpose: 'deletion',
      firm_id: firm(1),
      firm_state: 'active',
      restricted_administration: false,
    });
    // Nobody acts, in all of the firm, with no permission at all, for the purpose of the run.
    assert.deepEqual(await scopeOf(on), {
      firm: firm(1),
      account: null,
      kind: 'platform',
      origin: 'platform',
      all: true,
      practices: [],
      purpose: 'deletion',
      session: null,
      reads: false,
      nothing: false,
    });
    assert.deepEqual(await permissionsOf(on), { held: '', ofFirm: '', ofAssigned: '' });
    assert.equal(await wanted(shared, of.id), notInTime);
  });
  assert.equal(rowOf(shared, of.id), before, 'nothing in the envelope changed');
  assert.equal(await wanted(shared, of.id), 1);
  // A job that runs is not ended.
  const running = leasedRun(server, shared, { state: 'running' });
  assert.equal(await wordOf(shared, running), 'opened');
});

test('platform step scope: a run that names no firm is held and has no scope at all [ADR-014, ADR-048, LD-197]', async () => {
  const of = leasedRun(server, shared, { of: ofNone, purpose: 'health_check' });
  const before = rowOf(shared, of.id);
  await inOne(shared, async (on) => {
    const { subject_id: subject, ...given } = await openRun(on, of);
    assert.equal(typeof subject, 'string');
    assert.deepEqual(given, {
      answer: 'held',
      step_id: of.id,
      job_id: of.job,
      kind: 'sample.run_kind',
      subject_kind: 'sample',
      purpose: 'health_check',
      firm_id: null,
      firm_state: null,
      restricted_administration: null,
    });
    assert.deepEqual(await scopeOf(on), noScope);
    assert.equal(await wanted(shared, of.id), notInTime);
  });
  assert.equal(rowOf(shared, of.id), before, 'nothing in the envelope changed');
  const running = leasedRun(server, shared, { of: ofNone, state: 'running' });
  assert.equal(await wordOf(shared, running), 'held');
});

test('platform step scope: a lease that ran out opens until the step is taken again, which passes a held one over [ADR-014, LD-192]', async () => {
  const database = await madeQueue(server);
  for (const [sort, word] of [
    [ofAFirm, 'opened'],
    [ofNone, 'held'],
  ] as const) {
    const late = leasedRun(server, database, { of: sort, leaseUntil: "now() - interval '1 hour'" });
    const kept = rowOf(database, late.id);
    const taker = (): Promise<string[]> =>
      asQueue(server.url(database), async (client) =>
        (await take(client, { only: ['sample.run_kind'] })).map(({ id }) => id),
      );
    await inOne(database, async (on) => {
      assert.equal((await openRun(on, late)).answer, word);
      assert.deepEqual(await taker(), [], 'its step is held, and there is no other');
    });
    assert.equal(rowOf(database, late.id), kept, 'the lease is not made longer');
    assert.deepEqual(await taker(), [late.id]);
    assert.equal(await wordOf(database, late), 'gone', 'the old token after the next take');
  }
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

test('platform step scope: whoever does not hold the token is told "gone" and nothing else [ADR-014, SR-P2-014]', async () => {
  const database = await madeQueue(server);
  // Among so many that a step is looked for by its id.
  put(server, database, { of: 2, platform: true, count: 2000 });
  server.sql(database, 'ANALYZE queue.platform_step');
  for (const [sort, word] of [
    [ofAFirm, 'opened'],
    [ofNone, 'held'],
  ] as const) {
    const more = (): LeasedRun => leasedRun(server, database, { of: sort });
    const [of, other, failed, failedWithLease] = [more(), more(), more(), more()];
    const [takenAgain, waits, planted31] = [more(), more(), more()];
    // Even where the hash of a shorter text stood in the row: only 32 bytes are a token.
    const short = of.token.subarray(0, 31);
    server.sql(
      database,
      `UPDATE queue.platform_step SET state = 'failed', failed_code = 'crashes_used_up', failed_at = now(),
              lease_until = NULL, lease_hash = NULL WHERE id = '${failed.id}';
       -- A step that has failed holds no lease. That its state is asked too shows without the rule.
       ALTER TABLE queue.platform_step DROP CONSTRAINT IF EXISTS platform_step_failed_without_lease;
       UPDATE queue.platform_step SET state = 'failed', failed_code = 'crashes_used_up', failed_at = now()
        WHERE id = '${failedWithLease.id}';
       UPDATE queue.platform_step SET lease_hash = sha256('of the next worker'), crashes = 2
        WHERE id = '${takenAgain.id}';
       UPDATE queue.platform_step SET lease_hash = NULL, lease_until = NULL WHERE id = '${waits.id}';
       UPDATE queue.platform_step SET lease_hash = sha256('\\x${short.toString('hex')}')
        WHERE id = '${planted31.id}'`,
    );
    const gone = (id: string | null, token: Buffer | null): Promise<Record<string, number>> =>
      inOne(database, async (on) => {
        const before = await reads(on);
        const given = await openRun(on, { id, token });
        const later = await reads(on);
        assert.deepEqual(given, untold('gone'));
        assert.deepEqual(await scopeOf(on), noScope);
        const { rows } = await on.query<{ given: string | null }>(
          'SELECT pg_current_xact_id_if_assigned()::text AS given',
        );
        assert.equal(rows[0]?.given, null, 'nothing was written or locked');
        return Object.fromEntries(
          Object.entries(later)
            .map(([name, count]): [string, number] => [name, count - (before[name] ?? 0)])
            .filter(([, count]) => count > 0),
        );
      });
    // The same read of the same index, whatever was wrong, and no other.
    for (const [id, token] of [
      [of.id, hashOf(other.token)],
      [of.id, other.token],
      [nowhere, of.token],
      [of.job, of.token],
      [of.id, short],
      [of.id, Buffer.concat([of.token, Buffer.from([0])])],
      [of.id, Buffer.alloc(0)],
      // What stands in the row is no token.
      [of.id, hashOf(of.token)],
      [planted31.id, short],
      [failed.id, failed.token],
      [failedWithLease.id, failedWithLease.token],
      [takenAgain.id, takenAgain.token],
      [waits.id, waits.token],
    ] as const) {
      assert.deepEqual(await gone(id, token), { platform_step_pkey: 1 });
    }
    // With nothing in place of either there is nothing to look for.
    for (const [id, token] of [
      [null, of.token],
      [of.id, null],
      [waits.id, null],
      [null, null],
    ] as const) {
      await gone(id, token);
    }
    assert.equal(await wordOf(database, of), word, 'the right one still opens');
  }
});

test('platform step scope: neither opener opens a step of the other side [ADR-014, ADR-048, SR-P2-014]', async () => {
  const [run, free] = [leasedRun(server, shared), leasedRun(server, shared, { of: ofNone })];
  const [step = ''] = put(server, shared, {
    of: 1,
    more: {
      job_id: `'${oneMoreJob(server, shared, 1)}'`,
      crashes: '1',
      lease_until: "now() + interval '90 seconds'",
      lease_hash: `sha256('\\x${run.token.toString('hex')}')`,
    },
  });
  assert.equal(await wordOf(shared, { id: step, token: run.token }), 'gone');
  await asOwner(shared, async (on) => {
    for (const one of [run, free]) {
      await inTransaction(on, async () => {
        assert.equal(await openStep(on, one), 'gone');
        assert.deepEqual(await scopeOf(on), noScope);
      });
    }
  });
  assert.deepEqual(
    [await wordOf(shared, run), await wordOf(shared, free)],
    ['opened', 'held'],
    'each has its own opener',
  );
});

test('platform step scope: an ended job opens nothing, of a firm or of none [ADR-014, SR-P2-038]', async () => {
  for (const sort of [ofAFirm, ofNone]) {
    for (const state of ['done', 'failed', 'stopped']) {
      const of = leasedRun(server, shared, { of: sort, state });
      assert.equal(await wordOf(shared, of), 'ended', `${String(sort)} ${state}`);
      assert.equal(await wanted(shared, of.id), 1, 'and holds nothing');
    }
  }
});

test('platform step scope: the state of the firm is told and refuses nothing [LD-197, FR-P2-069]', async () => {
  const database = await madeQueue(server);
  const of = leasedRun(server, database, { purpose: 'deletion' });
  const free = leasedRun(server, database, { of: ofNone });
  for (const [state, restricted] of [
    ['setup', false],
    ['active', true],
    ['suspended_contract', false],
    ['suspended_security', true],
    ['leaving', true],
    ['closed', null],
  ] as const) {
    server.sql(database, setFirm(state, String(restricted)));
    await inOne(database, async (on) => {
      const given = await openRun(on, of);
      assert.deepEqual(
        [given.answer, given.firm_state, given.restricted_administration],
        ['opened', state, restricted],
      );
      assert.equal((await scopeOf(on)).firm, firm(1), state);
    });
    assert.equal(await wordOf(database, free), 'held', state);
  }
  // A firm that is no more, which the references refuse, is not one that has any state. That
  // the job has ended is told before it.
  const last = leasedRun(server, database);
  endJob(database, last.job);
  planted(database, `DELETE FROM identity.firm WHERE id = '${firm(1)}'`);
  assert.equal(await wordOf(database, of), 'gone');
  assert.equal(await wordOf(database, last), 'ended');
  assert.equal(await wordOf(database, free), 'held');
});

test('platform step scope, two firms: a step that names one firm never opens a scope of the other [FR-P2-001, SR-P2-014]', async () => {
  const database = await madeQueue(server);
  const [ofA, ofB] = [leasedRun(server, database), leasedRun(server, database, { of: 2 })];
  await asOwner(database, async (on) => {
    for (const [of, number] of [
      [ofB, 2],
      [ofA, 1],
    ] as const) {
      await inTransaction(on, async () => {
        const given = await openRun(on, of);
        assert.deepEqual(
          [given.answer, given.firm_id, given.job_id, (await scopeOf(on)).firm],
          ['opened', firm(number), of.job, firm(number)],
        );
      });
    }
  });
  for (const [one, other] of [
    [ofA, ofB],
    [ofB, ofA],
  ] as const) {
    assert.equal(await wordOf(database, { id: one.id, token: other.token }), 'gone');
  }
  // The step and its job each name the firm, and what they say is compared: also where no
  // reference holds them together, nothing opens.
  for (const [of, named] of [
    [ofAFirm, `'${firm(2)}'`],
    [ofAFirm, 'NULL'],
    [ofNone, `'${firm(1)}'`],
  ] as const) {
    const ofStep = leasedRun(server, database, { of });
    planted(
      database,
      `UPDATE queue.platform_step SET firm_id = ${named} WHERE id = '${ofStep.id}'`,
    );
    assert.equal(await wordOf(database, ofStep), 'gone');
    const ofJob = leasedRun(server, database, { of });
    planted(
      database,
      `UPDATE identity.platform_job SET concerned_firm_id = ${named} WHERE id = '${ofJob.job}'`,
    );
    assert.equal(await wordOf(database, ofJob), 'gone');
  }
  const orphan = leasedRun(server, database);
  planted(database, `DELETE FROM identity.platform_job WHERE id = '${orphan.job}'`);
  assert.equal(await wordOf(database, orphan), 'gone');
});

/** The scope of a run of the platform for one firm, as the opener writes it. */
const runScope = (of: number): Stated => ({
  firm: firm(of),
  kind: 'platform',
  origin: 'platform',
  all: true,
  purpose: 'metering',
});

/** The policies that hold for a login: those of its own, of every role it is in, and of everybody. */
const policiesOf = (login: string): string =>
  `SELECT schemaname || '.' || tablename AS table, cmd AS command, coalesce(with_check, qual) AS test
     FROM pg_policies
    WHERE EXISTS (SELECT FROM unnest(roles) AS of (role)
                   WHERE CASE of.role WHEN 'public' THEN true ELSE pg_has_role('${login}', of.role, 'USAGE') END)
    ORDER BY schemaname || '.' || tablename, cmd`;
/** The policies of a login that let a new or present row of a firm through a scope. */
async function passing(
  on: Client,
  login: string,
  scope: Stated,
  row: Record<string, string>,
): Promise<string[]> {
  const { rows: policies } = await on.query<{ table: string; command: string; test: string }>(
    policiesOf(login),
  );
  return await inTransaction(on, async () => {
    await on.query(opens(scope));
    const through: string[] = [];
    for (const { table, command, test: asks } of policies) {
      const { rows } = await on.query<{ passes: boolean | null }>(
        `SELECT (${asks}) AS passes FROM (SELECT (jsonb_populate_record(NULL::${table}, $1)).*) AS one`,
        [row],
      );
      if (rows[0]?.passes === true) through.push(`${table} ${command}`);
    }
    return through;
  });
}
/** A database with the opener of the tests, which every login may call there. */
async function withTestOpener(): Promise<string> {
  const database = await madeQueue(server);
  server.sql(
    database,
    `${openerSql} GRANT EXECUTE ON FUNCTION platform.scope_open_for_test TO ${logins.map(({ name }) => name).join(', ')};
     -- The taker has nothing to call in this schema, and is asked under a scope here as the others.
     GRANT USAGE ON SCHEMA platform TO rcm_queue`,
  );
  return database;
}

test('platform step scope: for each login, the policies that would let it through are exactly these [ADR-002, LD-197, SR-P2-014]', async () => {
  const database = await withTestOpener();
  server.sql(
    database,
    `INSERT INTO identity.practice (id, firm_id, state)
     VALUES ('${uuid(501)}', '${firm(1)}', 'active'), ('${uuid(502)}', '${firm(1)}', 'active'),
            ('${uuid(503)}', '${firm(2)}', 'active');
     INSERT INTO settings.setting (firm_id, practice_id, key, value, version, replaced_version, weakens, reason, set_by)
     SELECT firm_id, id, 'sample.key', 'one', 1, 0, false, 'invented', firm_id FROM identity.practice`,
  );
  // The own account of a firm has the identifier of the firm.
  const rowOfFirm = (of: number): Record<string, string> => ({
    id: firm(of),
    firm_id: firm(of),
    account_id: firm(of),
    practice_id: uuid(501),
  });
  const staff: Stated = {
    firm: firm(1),
    account: firm(1),
    all: true,
    permissions: ['firm.location.manage', 'practice.assign', 'user.invite', 'user.role.assign'],
  };
  const through: Record<string, string[]> = {};
  for (const { name } of logins) {
    await connected(server.url(database, name), async (on) => {
      // The control: a member of the staff with every right passes each of them.
      const { rows: all } = await on.query<{ table: string; command: string }>(policiesOf(name));
      assert.deepEqual(
        await passing(on, name, staff, rowOfFirm(1)),
        all.map(({ table, command }) => `${table} ${command}`),
      );
      through[name] = await passing(on, name, runScope(1), rowOfFirm(1));
      // Also with an account and with every permission, which no opener gives such a scope.
      assert.deepEqual(
        await passing(on, name, { ...staff, kind: 'platform', origin: 'platform' }, rowOfFirm(1)),
        [],
        name,
      );
      assert.deepEqual(await passing(on, name, runScope(1), rowOfFirm(2)), [], name);
    });
  }
  // Every policy of a login asks whether the scope is of a member of the staff.
  assert.deepEqual(through, {
    rcm_migration: [],
    rcm_application: [],
    rcm_resolve: [],
    rcm_sign_in: [],
    rcm_emergency: [],
    rcm_queue: [],
    rcm_job_interactive: [],
    rcm_job_normal: [],
    rcm_job_bulk: [],
  });

  // The same with rows: none, of its own firm neither.
  const seen = async (on: Client, column: string, table: string): Promise<string[]> =>
    (
      await on.query<{ value: string }>(`SELECT ${column}::text AS value FROM ${table} ORDER BY 1`)
    ).rows.map(({ value }) => value);
  await connected(server.url(database, 'rcm_application'), (on) =>
    inTransaction(on, async () => {
      await on.query(opens(runScope(1)));
      assert.deepEqual(await seen(on, 'id', 'identity.firm'), []);
      assert.deepEqual(await seen(on, 'id', 'identity.practice'), []);
      assert.deepEqual(await seen(on, 'practice_id', 'settings.setting'), []);
      for (const table of [
        ...[
          ...['account', 'invitation', 'location_setting', 'practice_assignment'],
          ...['role_grant', 'session'],
        ].map((name) => `identity.${name}`),
        'platform.request_key',
        'platform.request_key_outcome',
      ]) {
        const told = await attempt(on, `SELECT FROM ${table}`);
        assert.ok(told === 0 || told === notPermitted, table);
      }
      const sets = `INSERT INTO settings.setting (firm_id, key, value, version, replaced_version, weakens, reason)
                    VALUES ('${firm(1)}', 'sample.other', 'one', 1, 0, false, 'invented')`;
      assert.equal(await attempt(on, sets), notPermitted);
      assert.equal(await attempt(on, sets.replace(firm(1), firm(2))), notPermitted);
    }),
  );
  await connected(server.url(database, 'rcm_emergency'), async (on) => {
    await inTransaction(on, async () => {
      await on.query(opens(runScope(1)));
      assert.deepEqual(await seen(on, 'practice_id', 'settings.setting'), []);
    });
    // One more policy that asks for the firm alone is seen, for this login as for any.
    server.sql(
      database,
      `CREATE POLICY invented ON platform.request_key FOR SELECT TO rcm_emergency
         USING (firm_id = (SELECT platform.scope_firm()))`,
    );
    assert.deepEqual(await passing(on, 'rcm_emergency', runScope(1), rowOfFirm(1)), [
      'platform.request_key SELECT',
    ]);
  });
});

/** Every function that runs with its owner's rights and that a login may call. */
const definersOfLogins = (database: string): string[] =>
  server
    .sql(
      database,
      `SELECT p.oid::regprocedure FROM pg_proc p
        WHERE p.prosecdef AND p.proname <> 'scope_open_for_test'
          AND EXISTS (SELECT FROM unnest('{${logins.map(({ name }) => name).join(',')}}'::name[]) AS of (login)
                       WHERE has_function_privilege(of.login, p.oid, 'EXECUTE'))`,
    )
    .split('\n')
    .sort();

const enqueue = 'queue.enqueue(uuid,text,text,uuid,timestamp with time zone,smallint)';
const jobOpen =
  'queue.job_open(text,boolean,uuid[],text,text,uuid,timestamp with time zone,smallint)';
/**
 * What each of them does under the scope of a run of the platform. One that is not here has
 * not been judged. `none` is what it tells without a scope, and `run` with that one.
 */
const judged: Record<
  string,
  {
    verdict: 'refuses' | 'asks no scope' | 'passes';
    as?: string;
    call: string;
    none: string | null;
    run: string | null;
  }
> = {
  // A file is checked by a step of a job of its firm, and here is none.
  'files.check_begin(uuid)': {
    verdict: 'refuses',
    as: 'rcm_job_normal',
    call: `(SELECT outcome FROM files.check_begin('${uuid(1)}'))`,
    none: notPermitted,
    run: notPermitted,
  },
  'files.check_fail(uuid,text)': {
    verdict: 'refuses',
    as: 'rcm_job_normal',
    call: `(SELECT outcome FROM files.check_fail('${uuid(1)}', 'worker_failed'))`,
    none: notPermitted,
    run: notPermitted,
  },
  'files.check_object(uuid)': {
    verdict: 'refuses',
    as: 'rcm_job_normal',
    call: `(SELECT state FROM files.check_object('${uuid(1)}'))`,
    none: notPermitted,
    run: notPermitted,
  },
  'files.check_refuse(uuid,text)': {
    verdict: 'refuses',
    as: 'rcm_job_normal',
    call: `(SELECT outcome FROM files.check_refuse('${uuid(1)}', 'failed_scan'))`,
    none: notPermitted,
    run: notPermitted,
  },
  'files.check_seal(uuid,text,jsonb)': {
    verdict: 'refuses',
    as: 'rcm_job_normal',
    call: `(SELECT outcome FROM files.check_seal('${uuid(1)}', 'pdf', '[]'))`,
    none: notPermitted,
    run: notPermitted,
  },
  'files.check_wait(uuid,text)': {
    verdict: 'refuses',
    as: 'rcm_job_normal',
    call: `files.check_wait('${uuid(1)}', 'scanner_down')`,
    none: notPermitted,
    run: notPermitted,
  },
  'files.object_record(uuid,uuid,uuid,bigint,bytea,uuid)': {
    verdict: 'refuses',
    as: 'rcm_job_normal',
    call: `files.object_record('${uuid(1)}', '${uuid(2)}', '${uuid(3)}', 1, sha256('a'), '${uuid(4)}')`,
    none: notPermitted,
    run: notPermitted,
  },
  // A document is read by a step of a job of its firm, and let go by a person of its staff.
  'files.read_begin(uuid)': {
    verdict: 'refuses',
    as: 'rcm_job_normal',
    call: `(SELECT outcome FROM files.read_begin('${uuid(1)}'))`,
    none: notPermitted,
    run: notPermitted,
  },
  'files.read_fail(uuid,text)': {
    verdict: 'refuses',
    as: 'rcm_job_normal',
    call: `(SELECT outcome FROM files.read_fail('${uuid(1)}', 'worker_failed'))`,
    none: notPermitted,
    run: notPermitted,
  },
  'files.read_object(uuid)': {
    verdict: 'refuses',
    as: 'rcm_job_normal',
    call: `(SELECT state FROM files.read_object('${uuid(1)}'))`,
    none: notPermitted,
    run: notPermitted,
  },
  'files.read_release(uuid)': {
    verdict: 'refuses',
    call: `(SELECT outcome FROM files.read_release('${uuid(1)}'))`,
    none: notPermitted,
    run: notPermitted,
  },
  'files.read_store(uuid,jsonb)': {
    verdict: 'refuses',
    as: 'rcm_job_normal',
    call: `(SELECT outcome FROM files.read_store('${uuid(1)}', '{}'))`,
    none: notPermitted,
    run: notPermitted,
  },
  'files.text_object_record(uuid,uuid,uuid,bigint,bytea,uuid)': {
    verdict: 'refuses',
    as: 'rcm_job_normal',
    call: `files.text_object_record('${uuid(1)}', '${uuid(2)}', '${uuid(3)}', 1, sha256('a'), '${uuid(4)}')`,
    none: notPermitted,
    run: notPermitted,
  },
  // The flags of a text are for a person of the staff.
  'files.flags_of(uuid,uuid)': {
    verdict: 'refuses',
    call: `(SELECT count(*) FROM files.flags_of('${uuid(1)}', '${uuid(2)}'))`,
    none: notPermitted,
    run: notPermitted,
  },
  'files.flag_resolve(uuid,text)': {
    verdict: 'refuses',
    call: `(SELECT outcome FROM files.flag_resolve('${uuid(1)}', 'confirmed_against_image'))`,
    none: notPermitted,
    run: notPermitted,
  },
  // The kind of a document is decided by a person, and proposed by a step of a job of its firm.
  'files.kind_decide(uuid,text,text)': {
    verdict: 'refuses',
    call: `(SELECT outcome FROM files.kind_decide('${uuid(1)}', 'other', 'corrected'))`,
    none: notPermitted,
    run: notPermitted,
  },
  'files.kind_propose(uuid,text,numeric)': {
    verdict: 'refuses',
    as: 'rcm_job_normal',
    call: `(SELECT outcome FROM files.kind_propose('${uuid(1)}', 'other', 0.5))`,
    none: notPermitted,
    run: notPermitted,
  },
  // The masks of a page are set by a person, and here is none.
  'files.mask_mark(uuid,uuid,text,boolean,jsonb)': {
    verdict: 'refuses',
    call: `(SELECT mask FROM files.mask_mark('${uuid(1)}', '${uuid(2)}', 'card', true, NULL))`,
    none: notPermitted,
    run: notPermitted,
  },
  'files.mask_confirm(uuid,uuid,uuid)': {
    verdict: 'refuses',
    call: `(SELECT mask FROM files.mask_confirm('${uuid(1)}', '${uuid(2)}', '${uuid(3)}'))`,
    none: notPermitted,
    run: notPermitted,
  },
  'files.mask_correct(uuid,uuid,uuid,boolean,jsonb)': {
    verdict: 'refuses',
    call: `(SELECT mask FROM files.mask_correct('${uuid(1)}', '${uuid(2)}', '${uuid(3)}', true, NULL))`,
    none: notPermitted,
    run: notPermitted,
  },
  'files.mask_enlarge(uuid,uuid,uuid,boolean,jsonb)': {
    verdict: 'refuses',
    call: `(SELECT mask FROM files.mask_enlarge('${uuid(1)}', '${uuid(2)}', '${uuid(3)}', true, NULL))`,
    none: notPermitted,
    run: notPermitted,
  },
  'files.masks_of(uuid,uuid)': {
    verdict: 'refuses',
    call: `(SELECT count(*) FROM files.masks_of('${uuid(1)}', '${uuid(2)}'))`,
    none: notPermitted,
    run: notPermitted,
  },
  // Documents are shown to the staff of a firm, and here is none.
  'files.part_download(uuid)': {
    verdict: 'passes',
    call: `(SELECT count(*) FROM files.part_download('${uuid(1)}'))`,
    none: '0',
    run: '0',
  },
  'files.page_open(uuid)': {
    verdict: 'passes',
    call: `(SELECT count(*) FROM files.page_open('${uuid(1)}'))`,
    none: '0',
    run: '0',
  },
  'files.page_keep_masked(uuid,integer,uuid,bytea)': {
    verdict: 'refuses',
    call: `files.page_keep_masked('${uuid(1)}', 1, '${uuid(2)}', sha256('a'))`,
    none: notReady,
    run: notReady,
  },
  'files.part_open(uuid)': {
    verdict: 'passes',
    call: `(SELECT count(*) FROM files.part_open('${uuid(1)}'))`,
    none: '0',
    run: '0',
  },
  'files.parts_count(uuid,text[],text[])': {
    verdict: 'passes',
    call: 'files.parts_count(NULL, NULL, NULL)',
    none: '0',
    run: '0',
  },
  'files.parts_list(uuid,text[],text[],uuid,integer)': {
    verdict: 'passes',
    call: '(SELECT count(*) FROM files.parts_list(NULL, NULL, NULL, NULL, 10))',
    none: '0',
    run: '0',
  },
  // Periods and holds are those of a firm, set by a person of its staff.
  'files.retention_years(uuid,text)': {
    verdict: 'refuses',
    call: `files.retention_years('${uuid(1)}', 'other')`,
    none: notPermitted,
    run: notPermitted,
  },
  'files.retention_lengthen(text,integer)': {
    verdict: 'refuses',
    call: `(SELECT was FROM files.retention_lengthen('other', 9))`,
    none: notPermitted,
    run: notPermitted,
  },
  'files.hold_set(text,uuid,uuid,text)': {
    verdict: 'refuses',
    call: `files.hold_set('firm', NULL, NULL, 'invented')`,
    none: notPermitted,
    run: notPermitted,
  },
  'files.retention_versions(text)': {
    verdict: 'passes',
    call: '(SELECT count(*) FROM files.retention_versions(NULL))',
    none: '0',
    run: '0',
  },
  'files.holds_of(uuid,uuid,integer)': {
    verdict: 'passes',
    call: '(SELECT count(*) FROM files.holds_of(NULL, NULL, 10))',
    none: '0',
    run: '0',
  },
  'files.erasure_due()': {
    verdict: 'passes',
    call: '(SELECT count(*) FROM files.erasure_due())',
    none: '0',
    run: '0',
  },
  // A document is taken out of use and brought back by a person, and here is none.
  'files.part_remove(uuid,integer,text)': {
    verdict: 'refuses',
    call: `(SELECT removal_id FROM files.part_remove('${uuid(1)}', 1, 'wrong_patient'))`,
    none: notPermitted,
    run: notPermitted,
  },
  'files.part_restore(uuid)': {
    verdict: 'refuses',
    call: `(SELECT state_now FROM files.part_restore('${uuid(1)}'))`,
    none: notPermitted,
    run: notPermitted,
  },
  'files.file_give_up(uuid,uuid,text)': {
    verdict: 'refuses',
    call: `files.file_give_up('${uuid(1)}', '${uuid(2)}', 'failed_file_given_up')`,
    none: notPermitted,
    run: notPermitted,
  },
  'files.removals_of(uuid,integer)': {
    verdict: 'refuses',
    call: '(SELECT count(*) FROM files.removals_of(NULL, 10))',
    none: notPermitted,
    run: notPermitted,
  },
  // A file is received from a person, and here is none.
  'files.receive_file(uuid,uuid,uuid,bytea,bytea,bigint,text)': {
    verdict: 'refuses',
    call: `(SELECT outcome FROM files.receive_file('${uuid(1)}', '${uuid(1)}', '${uuid(1)}', '', '', 1, 'invented'))`,
    none: notPermitted,
    run: notPermitted,
  },
  // A ticket is of a person, and here is none: nothing to issue, and none is known.
  'files.ticket_issue(uuid,bytea,bytea,interval)': {
    verdict: 'refuses',
    call: `(SELECT count(*) FROM files.ticket_issue('${uuid(1)}', '', '', '60 seconds'))`,
    none: '23514',
    run: '23514',
  },
  'files.ticket_take(uuid,bytea)': {
    verdict: 'passes',
    call: "(SELECT outcome FROM files.ticket_take(NULL, ''))",
    none: 'unknown',
    run: 'unknown',
  },
  'files.upload_bytes_awaited()': {
    verdict: 'passes',
    call: 'files.upload_bytes_awaited()',
    none: '0',
    run: '0',
  },
  'platform.answering_version(text,date,date)': {
    verdict: 'asks no scope',
    call: `platform.answering_version('invented', '2026-01-01', '2026-01-01')`,
    none: null,
    run: null,
  },
  // The one that writes: an event of the platform would be of nobody (LD 200).
  'platform.audit_append(text,text,uuid,text,uuid,uuid,integer,jsonb,integer,integer,bytea,uuid,text,integer,jsonb,uuid,uuid,inet,text)':
    {
      verdict: 'refuses',
      call: `platform.audit_append('setting.change', 'done') IS NOT NULL`,
      none: notPermitted,
      run: notPermitted,
    },
  // A run of the platform is of no one firm's day, also when it concerns a firm (LD 206).
  'platform.firm_midnight(date)': {
    verdict: 'refuses',
    call: `platform.firm_midnight('2027-01-15')`,
    none: notPermitted,
    run: notPermitted,
  },
  'platform.firm_today()': {
    verdict: 'refuses',
    call: 'platform.firm_today()',
    none: notPermitted,
    run: notPermitted,
  },
  'platform.holiday_day(text,date[],date)': {
    verdict: 'asks no scope',
    call: `(SELECT count(*) FROM platform.holiday_day('invented', '{2026-01-01}', '2026-01-01'))`,
    none: '1',
    run: '1',
  },
  // The readers tell what the scope says; that it has no account is told as nothing.
  'platform.scope_account()': {
    verdict: 'passes',
    call: 'platform.scope_account()',
    none: null,
    run: null,
  },
  'platform.scope_all()': {
    verdict: 'passes',
    call: 'platform.scope_all()',
    none: null,
    run: 'true',
  },
  'platform.scope_begin(text)': {
    verdict: 'refuses',
    call: `(SELECT count(*) FROM platform.scope_begin('invented'))`,
    none: '0',
    run: alreadyUnderWay,
  },
  // Under a scope it opens no other: it is the first of its transaction.
  'platform.scope_begin_step(uuid,bytea)': {
    verdict: 'refuses',
    as: 'rcm_job_normal',
    call: `(SELECT answer FROM platform.scope_begin_step('${uuid(1)}', sha256('invented')))`,
    none: 'gone',
    run: alreadyUnderWay,
  },
  'platform.scope_firm()': {
    verdict: 'passes',
    call: 'platform.scope_firm()',
    none: null,
    run: firm(1),
  },
  'platform.scope_has(text)': {
    verdict: 'passes',
    call: `platform.scope_has('claim.read')`,
    none: null,
    run: 'false',
  },
  'platform.scope_reaches(text,uuid)': {
    verdict: 'passes',
    call: `platform.scope_reaches('claim.read', '${uuid(501)}')`,
    none: null,
    run: 'false',
  },
  // For the migration run: a new key, whatever the scope.
  'platform.scope_key_renew()': {
    verdict: 'asks no scope',
    as: 'rcm_migration',
    call: 'platform.scope_key_renew()',
    none: '',
    run: '',
  },
  'platform.scope_is_of_staff()': {
    verdict: 'passes',
    call: 'platform.scope_is_of_staff()',
    none: null,
    run: 'false',
  },
  'platform.scope_kind()': {
    verdict: 'passes',
    call: 'platform.scope_kind()',
    none: null,
    run: 'platform',
  },
  'platform.scope_origin()': {
    verdict: 'passes',
    call: 'platform.scope_origin()',
    none: null,
    run: 'platform',
  },
  'platform.scope_practices()': {
    verdict: 'passes',
    call: 'platform.scope_practices()',
    none: null,
    run: '{}',
  },
  'platform.scope_purpose()': {
    verdict: 'passes',
    call: 'platform.scope_purpose()',
    none: null,
    run: 'metering',
  },
  'platform.scope_session()': {
    verdict: 'passes',
    call: 'platform.scope_session()',
    none: null,
    run: null,
  },
  // Those of sessions ask for a person of the staff.
  'platform.session_end(uuid)': {
    verdict: 'refuses',
    call: `platform.session_end('${uuid(1)}')`,
    none: notPermitted,
    run: notPermitted,
  },
  // It goes by the token of a session alone, and here no session is named.
  'platform.session_resolve(text,text,boolean)': {
    verdict: 'asks no scope',
    as: 'rcm_resolve',
    call: `(SELECT count(*) FROM platform.session_resolve('${'A'.repeat(43)}', 'staff', true))`,
    none: '0',
    run: '0',
  },
  // A sign-in begins before anybody is known, so in no scope, and ends in the scope of its own
  // begin alone.
  'platform.challenge_keep(text,text,text)': {
    verdict: 'asks no scope',
    as: 'rcm_sign_in',
    call: `(SELECT count(*) FROM platform.challenge_keep('approval', '${'A'.repeat(43)}', '${'A'.repeat(43)}'))`,
    none: '1',
    run: '1',
  },
  'platform.sign_in_begin(text,text,text)': {
    verdict: 'refuses',
    as: 'rcm_sign_in',
    call: `(SELECT count(*) FROM platform.sign_in_begin('A', 'A', 'A'))`,
    none: '0',
    run: alreadyUnderWay,
  },
  'platform.session_open(text,bigint,boolean,text,text,inet,text)': {
    verdict: 'refuses',
    as: 'rcm_sign_in',
    call: `platform.session_open('A', 1, false, '${'A'.repeat(43)}', NULL, '203.0.113.7', NULL)`,
    none: notPermitted,
    run: notPermitted,
  },
  'platform.sign_in_failed(text,text,inet)': {
    verdict: 'refuses',
    as: 'rcm_sign_in',
    call: `(SELECT count(*) FROM platform.sign_in_failed('A', 'form', '203.0.113.7'))`,
    none: notPermitted,
    run: notPermitted,
  },
  'platform.sessions_end_of(uuid)': {
    verdict: 'refuses',
    call: `platform.sessions_end_of('${uuid(1)}')`,
    none: notPermitted,
    run: notPermitted,
  },
  'platform.sessions_of_self()': {
    verdict: 'refuses',
    call: '(SELECT count(*) FROM platform.sessions_of_self())',
    none: notPermitted,
    run: notPermitted,
  },
  // It serves a person of the staff and a job of the firm, and no run of the platform.
  'platform.notice_raise(text,uuid,text,uuid,integer,date,text)': {
    verdict: 'refuses',
    call: `platform.notice_raise('NT-04', NULL, 'account', '${uuid(1)}', 1, NULL, 'one')`,
    none: notPermitted,
    run: notPermitted,
  },
  // And these a person of the staff alone, who reads what was told to them.
  'platform.notices_of_self(uuid,integer)': {
    verdict: 'refuses',
    call: '(SELECT count(*) FROM platform.notices_of_self(NULL, 20))',
    none: notPermitted,
    run: notPermitted,
  },
  'platform.notices_unopened_of_self()': {
    verdict: 'refuses',
    call: 'platform.notices_unopened_of_self()',
    none: notPermitted,
    run: notPermitted,
  },
  'platform.notice_open_of_self(uuid)': {
    verdict: 'refuses',
    call: `platform.notice_open_of_self('${uuid(1)}')`,
    none: notPermitted,
    run: notPermitted,
  },
  // As do those that say who may see which practice.
  'platform.practice_assign(uuid,uuid)': {
    verdict: 'refuses',
    call: `(SELECT assignment FROM platform.practice_assign('${uuid(1)}', '${uuid(1)}'))`,
    none: notPermitted,
    run: notPermitted,
  },
  'platform.practice_unassign(uuid,uuid)': {
    verdict: 'refuses',
    call: `(SELECT assignment FROM platform.practice_unassign('${uuid(1)}', '${uuid(1)}'))`,
    none: notPermitted,
    run: notPermitted,
  },
  'platform.practices_assign_all(uuid)': {
    verdict: 'refuses',
    call: `(SELECT assignment FROM platform.practices_assign_all('${uuid(1)}'))`,
    none: notPermitted,
    run: notPermitted,
  },
  'platform.practices_unassign_all(uuid)': {
    verdict: 'refuses',
    call: `(SELECT assignment FROM platform.practices_unassign_all('${uuid(1)}'))`,
    none: notPermitted,
    run: notPermitted,
  },
  // And those that say who holds which role.
  'platform.role_give(uuid,text)': {
    verdict: 'refuses',
    call: `(SELECT role_grant FROM platform.role_give('${uuid(1)}', 'biller'))`,
    none: notPermitted,
    run: notPermitted,
  },
  'platform.role_end(uuid,text)': {
    verdict: 'refuses',
    call: `(SELECT role_grant FROM platform.role_end('${uuid(1)}', 'biller'))`,
    none: notPermitted,
    run: notPermitted,
  },
  // And those that say whom a firm invites.
  'platform.invitation_make(text,text)': {
    verdict: 'refuses',
    call: `platform.invitation_make('a@sample.example', NULL)`,
    none: notPermitted,
    run: notPermitted,
  },
  'platform.invitation_again(uuid)': {
    verdict: 'refuses',
    call: `platform.invitation_again('${uuid(1)}')`,
    none: notPermitted,
    run: notPermitted,
  },
  'platform.invitation_revoke(uuid)': {
    verdict: 'refuses',
    call: `platform.invitation_revoke('${uuid(1)}')`,
    none: notPermitted,
    run: notPermitted,
  },
  // These two ask for a member of the staff.
  [enqueue]: {
    verdict: 'refuses',
    call: `queue.enqueue('${firm(1)}', 'sample.kind', 'sample', '${uuid(1)}', now(), 5::smallint)`,
    none: 'not_allowed',
    run: 'not_allowed',
  },
  [jobOpen]: {
    verdict: 'refuses',
    call: `(SELECT answer FROM queue.job_open('sample.run', true, '{}', 'sample.kind', 'sample', '${uuid(1)}', now(), 5::smallint))`,
    none: 'not_allowed',
    run: 'not_allowed',
  },
  // It goes by the tokens alone: a step's worker keeps its lease under a scope and without.
  'queue.extend(uuid[],bytea[])': {
    verdict: 'asks no scope',
    as: 'rcm_job_normal',
    call: `(SELECT count(*) FROM queue.extend('{}', '{}'))`,
    none: '0',
    run: '0',
  },
  // Those of the taker, and the stop of a job, run where no scope is open.
  'queue.job_settle(integer)': {
    verdict: 'refuses',
    as: 'rcm_queue',
    call: `queue.job_settle(1)`,
    none: '0',
    run: alreadyUnderWay,
  },
  'queue.job_stop(uuid,bytea)': {
    verdict: 'refuses',
    as: 'rcm_job_normal',
    call: `queue.job_stop('${uuid(1)}', sha256('invented'))`,
    none: 'gone',
    run: alreadyUnderWay,
  },
  'queue.platform_job_settle(integer)': {
    verdict: 'refuses',
    as: 'rcm_queue',
    call: `queue.platform_job_settle(1)`,
    none: '0',
    run: alreadyUnderWay,
  },
  // The ends of a firm's step ask for the scope of a job.
  'queue.step_fail(uuid,bytea)': {
    verdict: 'refuses',
    as: 'rcm_job_normal',
    call: `queue.step_fail('${uuid(1)}', sha256('invented'))`,
    none: notPermitted,
    run: notPermitted,
  },
  'queue.step_finish(uuid,bytea)': {
    verdict: 'refuses',
    as: 'rcm_job_normal',
    call: `queue.step_finish('${uuid(1)}', sha256('invented'))`,
    none: notPermitted,
    run: notPermitted,
  },
  'queue.step_retry(uuid,bytea,integer,boolean)': {
    verdict: 'refuses',
    as: 'rcm_job_normal',
    call: `queue.step_retry('${uuid(1)}', sha256('invented'), 0, true)`,
    none: notPermitted,
    run: notPermitted,
  },
  'queue.sweep(integer)': {
    verdict: 'refuses',
    as: 'rcm_queue',
    call: `queue.sweep(1)`,
    none: '0',
    run: alreadyUnderWay,
  },
  'queue.take(text,text,text[],integer,integer)': {
    verdict: 'refuses',
    as: 'rcm_queue',
    call: `(SELECT count(*) FROM queue.take('bulk', 'node', '{sample.kind}', 1, 1))`,
    none: '0',
    run: alreadyUnderWay,
  },
};

test('platform step scope: every function with the rights of its owner that a login may call is judged under it [ADR-002, LD-197, SR-P2-014]', async () => {
  const database = await withTestOpener();
  assert.deepEqual(definersOfLogins(database), Object.keys(judged).sort());
  server.sql(
    database,
    `INSERT INTO platform.operation (name, permissions, proof, second_person, release)
     VALUES ('sample.run', '{claim.work}', 'none', 'none', 'a1b2c3d')`,
  );
  for (const [id, { verdict, as = 'rcm_application', call: asks, none, run }] of Object.entries(
    judged,
  )) {
    await connected(server.url(database, as), async (on) => {
      const told = async (scope: Stated | null): Promise<string | null> =>
        await inTransaction(on, async () => {
          if (scope !== null) await on.query(opens(scope));
          try {
            const { rows } = await on.query<{ value: string | null }>(
              `SELECT (${asks})::text AS value`,
            );
            return rows[0]?.value ?? null;
          } catch (error) {
            return (error as DatabaseError).code ?? 'no code';
          }
        });
      assert.deepEqual([await told(null), await told(runScope(1))], [none, run], id);
    });
    // The verdict says what was told: a refusal is an error or the word for it.
    const isRefusal = run === 'not_allowed' || /^[0-9A-Z]{5}$/.test(run ?? '');
    assert.equal(verdict === 'refuses', isRefusal, id);
    if (verdict === 'asks no scope') assert.equal(run, none, id);
  }
  // The two of the queue refuse for the kind of the scope alone: a member of the staff with
  // all the rest gets the job and the step, and the same scope of the platform does not.
  const person: Stated = { ...runScope(1), account: firm(1), permissions: ['claim.work'] };
  await connected(server.url(database, 'rcm_application'), async (on) => {
    for (const [kind, answers] of [
      ['staff', ['opened', 'queued']],
      ['platform', ['not_allowed', 'not_allowed']],
    ] as const) {
      await inTransaction(on, async () => {
        await on.query(opens({ ...person, kind, origin: 'person' }));
        const { rows } = await on.query<{ opened: string; queued: string }>(
          `SELECT ${judged[jobOpen]?.call ?? ''} AS opened, ${judged[enqueue]?.call ?? ''} AS queued`,
        );
        assert.deepEqual([rows[0]?.opened, rows[0]?.queued], answers, kind);
      });
    }
  });
  // One that comes is seen, whichever login may call it.
  server.sql(
    database,
    `CREATE FUNCTION platform.invented() RETURNS integer LANGUAGE sql SECURITY DEFINER
       SET search_path = pg_catalog, pg_temp RETURN 1;
     REVOKE ALL ON FUNCTION platform.invented() FROM PUBLIC;
     GRANT EXECUTE ON FUNCTION platform.invented() TO rcm_emergency`,
  );
  assert.deepEqual(
    definersOfLogins(database).filter((id) => !Object.hasOwn(judged, id)),
    ['platform.invented()'],
  );
});

test('platform step scope: no login has one without becoming an owner [ADR-002, ADR-014, LD-197, SR-P2-014]', async () => {
  const of = leasedRun(server, shared);
  const writes = `SELECT platform.scope_write('${firm(1)}', NULL, 'platform', 'platform', true, '{}', '{}', '{}', NULL, 'metering')`;
  await inOne(shared, async (holder) => {
    assert.equal((await openRun(holder, of)).answer, 'opened');
    const { rows } = await holder.query<{ value: string }>(
      'SELECT current_setting(name) AS value FROM unnest($1::text[]) WITH ORDINALITY AS s (name, at) ORDER BY at',
      [carrierNames],
    );
    const carried = rows.map(({ value }) => value);
    assert.ok((carried[0]?.length ?? 0) > 300);
    // Who puts the settings there by hand has no scope, with those of a real one even while
    // it is open, and with a number of the transaction or without.
    for (const { name, actsAsOwners } of logins) {
      await connected(server.url(shared, name), (on) =>
        inTransaction(on, async () => {
          await on.query('SET TRANSACTION READ WRITE');
          await on.query(
            'SELECT set_config(s.name, s.value, true) FROM unnest($1::text[], $2::text[]) AS s (name, value)',
            [carrierNames, carried],
          );
          for (const given of ['without', 'with']) {
            if (given === 'with') await on.query('SELECT pg_current_xact_id()');
            // A login that may not ask the readers has no policy that asks them either.
            const told = await attempt(on, 'SELECT 1 WHERE platform.scope_firm() IS NULL');
            assert.ok(told === 1 || told === notPermitted, `${name} ${given}: ${String(told)}`);
            const firms = await attempt(on, 'SELECT id FROM identity.firm');
            assert.ok(firms === 0 || firms === notPermitted, `${name} ${given}: ${String(firms)}`);
          }
          assert.equal(await attempt(on, writes), notPermitted, name);
        }),
      );
      // The migration login may become every owner, that of the scope too, and then writes
      // whatever scope it likes: that is its known power, by which it makes the functions. No
      // other login becomes one.
      await connected(server.url(shared, name), (on) =>
        inTransaction(on, async () => {
          const becomes = await attempt(on, `SET LOCAL ROLE ${scopeOwner}`);
          assert.equal(typeof becomes, actsAsOwners ? 'number' : 'string', name);
          if (!actsAsOwners) {
            assert.equal(becomes, notPermitted, name);
            return;
          }
          await on.query(writes);
          const { kind, firm: of } = await scopeOf(on);
          assert.deepEqual([kind, of], ['platform', firm(1)]);
        }),
      );
    }
  });
});

/**
 * The opener waits for a step that another transaction holds, `change` is committed, and the
 * step is let go. The transaction goes on after an error, from before the opener.
 */
const afterWaiting = async (
  database: string,
  of: Proof,
  change: () => void,
  then: (on: Client, given: string) => Promise<void> = () => Promise.resolve(),
): Promise<string> =>
  await connected(server.url(database), async (other) => {
    await other.query('BEGIN');
    await other.query(`SELECT FROM queue.platform_step WHERE id = '${of.id}' FOR NO KEY UPDATE`);
    return await inOne(database, async (on) => {
      await on.query('SAVEPOINT before');
      const opening = openRun(on, of).then(
        (row) => {
          if (!['opened', 'held'].includes(row.answer)) assert.deepEqual(row, untold(row.answer));
          return row.answer;
        },
        (error: unknown) => (error as DatabaseError).code ?? 'no code',
      );
      await waiting(database);
      change();
      await other.query('COMMIT');
      const given = await opening;
      if (/^[0-9]/.test(given)) await on.query('ROLLBACK TO before');
      await then(on, given);
      return given;
    });
  });

test('platform step scope: what changes while the opener waits for the step opens nothing that is of before [ADR-014, LD-192, LD-197]', async () => {
  const database = await madeQueue(server);
  const other = leasedRun(server, database, { of: 2 });
  const noneLeft = async (on: Client, given: string): Promise<void> => {
    if (given !== 'opened') assert.deepEqual(await scopeOf(on), noScope);
    // The transaction has its number, and opens nothing any more.
    assert.equal(await attempt(on, call(other.id, other.token)), alreadyUnderWay);
  };
  const run = (statement: string) => (): void => void server.sql(database, statement);

  // Of a firm: the scope that is written is taken away, and the next transaction is told.
  const ended = leasedRun(server, database);
  const stops = (): void => {
    endJob(database, ended.job, 'stopped');
  };
  assert.equal(await afterWaiting(database, ended, stops, noneLeft), changedMeanwhile);
  assert.equal(await wordOf(database, ended), 'ended');
  for (const [state, restricted] of [
    ['leaving', 'false'],
    ['leaving', 'true'],
    ['closed', 'NULL'],
    ['active', 'false'],
  ] as const) {
    const of = leasedRun(server, database);
    const change = run(setFirm(state, restricted));
    assert.equal(await afterWaiting(database, of, change, noneLeft), changedMeanwhile, state);
    const { answer, firm_state: now, restricted_administration: is } = await answerOf(database, of);
    assert.deepEqual([answer, now, String(is ?? 'NULL')], ['opened', state, restricted]);
  }
  // Rows that only a superuser changes so: another purpose, another firm, no firm.
  for (const [change, next] of [
    [`purpose = 'deletion'`, 'opened'],
    [`concerned_firm_id = '${firm(2)}'`, 'gone'],
    ['concerned_firm_id = NULL', 'gone'],
  ] as const) {
    const of = leasedRun(server, database);
    const changes = (): void => {
      planted(database, `UPDATE identity.platform_job SET ${change} WHERE id = '${of.job}'`);
    };
    assert.equal(await afterWaiting(database, of, changes, noneLeft), changedMeanwhile, change);
    assert.equal(await wordOf(database, of), next, change);
  }

  // Of none: nothing was written, so the second reading answers. The hold stays to the end of
  // the transaction, which opens nothing more.
  const free = (): LeasedRun => leasedRun(server, database, { of: ofNone });
  const over = free();
  const isHeld = (step: string) => async (on: Client, given: string) => {
    await noneLeft(on, given);
    assert.equal(await wanted(database, step), notInTime);
  };
  const finishes = (): void => {
    endJob(database, over.job);
  };
  assert.equal(await afterWaiting(database, over, finishes, isHeld(over.id)), 'ended');
  assert.equal(await wanted(database, over.id), 1, 'let go with its transaction');
  const moved = free();
  const moves = (): void => {
    planted(
      database,
      `UPDATE identity.platform_job SET concerned_firm_id = '${firm(1)}' WHERE id = '${moved.job}'`,
    );
  };
  assert.equal(await afterWaiting(database, moved, moves, isHeld(moved.id)), 'gone');
  // The purpose that is told is the one of the moment after the wait.
  const renamed = free();
  await connected(server.url(database), async (holder) => {
    await holder.query('BEGIN');
    await holder.query(
      `SELECT FROM queue.platform_step WHERE id = '${renamed.id}' FOR NO KEY UPDATE`,
    );
    const given = answerOf(database, renamed);
    await waiting(database);
    planted(
      database,
      `UPDATE identity.platform_job SET purpose = 'health_check' WHERE id = '${renamed.job}'`,
    );
    await holder.query('COMMIT');
    assert.equal((await given).purpose, 'health_check');
  });

  // A wait alone, and what touches nothing of it, take nothing away.
  for (const [of, word] of [
    [leasedRun(server, database), 'opened'],
    [free(), 'held'],
  ] as const) {
    for (const statement of [
      'SELECT 1',
      `UPDATE identity.platform_job SET state = 'running' WHERE id = '${of.job}'`,
      setFirm('leaving', 'false', 2),
      `UPDATE queue.platform_step SET lease_until = now() + interval '3 minutes' WHERE id = '${other.id}'`,
    ]) {
      assert.equal(await afterWaiting(database, of, run(statement)), word, statement);
    }
  }
});

test('platform step scope: a step that changes before it is held opens nothing that can be used [ADR-014, ADR-055]', async () => {
  const database = await madeQueue(server);
  const next = randomBytes(32);
  for (const [sort, given, word] of [
    [ofAFirm, changedMeanwhile, 'opened'],
    [ofNone, 'gone', 'held'],
  ] as const) {
    for (const [what, change] of [
      [
        'taken again',
        `UPDATE queue.platform_step SET lease_hash = sha256('\\x${next.toString('hex')}')`,
      ],
      [
        'failed',
        `UPDATE queue.platform_step SET state = 'failed', failed_code = 'crashes_used_up', failed_at = now(),
                lease_until = NULL, lease_hash = NULL`,
      ],
      ['finished', 'DELETE FROM queue.platform_step'],
    ] as const) {
      const of = leasedRun(server, database, { of: sort });
      await connected(server.url(database), async (other) => {
        await other.query('BEGIN');
        await other.query(`${change} WHERE id = '${of.id}'`);
        await inOne(database, async (on) => {
          await on.query('SAVEPOINT before');
          // It reads the row as it is committed, and waits for it.
          const opening = openRun(on, of).then(
            (row) => {
              assert.deepEqual(row, untold(row.answer));
              return row.answer;
            },
            (error: unknown) => (error as DatabaseError).code,
          );
          await waiting(database);
          await other.query('COMMIT');
          assert.equal(await opening, given, what);
          if (given === changedMeanwhile) {
            await assert.rejects(
              on.query('SELECT 1'),
              { code: '25P02' },
              'the transaction is over',
            );
            await on.query('ROLLBACK TO before');
          }
          assert.deepEqual(await scopeOf(on), noScope, what);
          if (what !== 'taken again') return;
          // A row is locked before it is judged as it has become. Where nothing was raised, who
          // was told "gone" so keeps the next holder out until its transaction ends, which has
          // its identifier.
          const { rows } = await on.query<{ given: string | null }>(
            'SELECT pg_current_xact_id_if_assigned()::text AS given',
          );
          assert.notEqual(rows[0]?.given, null);
          const ofNext = await inOne(database, async (after) => {
            await after.query("SET LOCAL lock_timeout = '50ms'");
            return await attempt(after, call(of.id, next));
          });
          assert.equal(ofNext, given === 'gone' ? notInTime : 1);
        });
      });
      assert.equal(await wordOf(database, of), 'gone', what);
      if (what === 'taken again') {
        assert.equal(await wordOf(database, { id: of.id, token: next }), word, 'the next holder');
      }
    }
    // A row that stays held: the opener waits as long as its caller allows, and opens nothing.
    const of = leasedRun(server, database, { of: sort });
    await connected(server.url(database), (other) =>
      inTransaction(other, async () => {
        await other.query(`SELECT FROM queue.platform_step WHERE id = '${of.id}' FOR UPDATE`);
        await inOne(database, async (on) => {
          await on.query("SET LOCAL lock_timeout = '50ms'");
          assert.equal(await attempt(on, call(of.id, of.token)), notInTime);
          assert.deepEqual(await scopeOf(on), noScope);
        });
      }),
    );
  }
});

test('platform step scope: it is opened first in its transaction, and once [ADR-002, LD-197]', async () => {
  const [ofA, ofB] = [leasedRun(server, shared), leasedRun(server, shared, { of: 2 })];
  const free = leasedRun(server, shared, { of: ofNone });
  const [right, ofOther] = [call(ofA.id, ofA.token), call(ofB.id, ofB.token)];
  const unbound = call(free.id, free.token);
  const wrong = call(nowhere, null);
  await asOwner(shared, async (on) => {
    for (const [first, firmOf] of [
      [right, firm(1)],
      [unbound, null],
    ] as const) {
      await inTransaction(on, async () => {
        assert.equal(await attempt(on, first), 1);
        for (const again of [right, ofOther, unbound, wrong]) {
          assert.equal(await attempt(on, again), alreadyUnderWay);
        }
        assert.equal((await scopeOf(on)).firm, firmOf, 'what the first one gave stands');
        await on.query(`SELECT set_config('rcm.scope_head', '', true)`);
        await on.query('RESET ALL');
        assert.equal(await attempt(on, ofOther), alreadyUnderWay, 'after RESET ALL');
      });
      // A savepoint takes the scope and the hold away, and brings no second opening. That is
      // why an end of a step asks for the token itself.
      await inTransaction(on, async () => {
        await on.query('SAVEPOINT before');
        await on.query(first);
        await on.query('ROLLBACK TO before');
        assert.deepEqual(await scopeOf(on), noScope);
        assert.equal(await wanted(shared, first === right ? ofA.id : free.id), 1);
        assert.equal(
          await attempt(on, ofOther),
          alreadyUnderWay,
          'after a rollback to a savepoint',
        );
      });
    }
    await inTransaction(on, async () => {
      await on.query('SELECT pg_current_xact_id()');
      for (const one of [right, unbound, wrong]) {
        assert.equal(await attempt(on, one), alreadyUnderWay, 'after a write');
      }
      assert.deepEqual(await scopeOf(on), noScope);
    });
    // Before anything is read: while another holds the table, the refusal comes at once.
    await connected(server.url(shared), async (holder) => {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE queue.platform_step IN ACCESS EXCLUSIVE MODE');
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
    // A transaction of another level could read a job that has ended since as open.
    for (const level of ['REPEATABLE READ', 'SERIALIZABLE']) {
      await on.query(`BEGIN ISOLATION LEVEL ${level}`);
      await on.query('SELECT FROM identity.role_key');
      for (const one of [right, unbound, wrong]) {
        assert.equal(await attempt(on, one), alreadyUnderWay, level);
      }
      assert.deepEqual(await scopeOf(on), noScope);
      await on.query('ROLLBACK');
    }
    await inTransaction(on, async () => {
      assert.equal(await attempt(on, ofOther), 1);
      assert.equal((await scopeOf(on)).firm, firm(2), 'the next transaction opens');
    });
  });
});

test('platform step scope: each transaction of a step asks again [ADR-014]', async () => {
  for (const [sort, word] of [
    [ofAFirm, 'opened'],
    [ofNone, 'held'],
  ] as const) {
    const of = leasedRun(server, shared, { of: sort });
    await asOwner(shared, async (on) => {
      const committed = async (): Promise<string> => {
        await on.query('BEGIN');
        const { answer } = await openRun(on, of);
        await on.query('COMMIT');
        assert.deepEqual(await scopeOf(on), noScope, 'nothing of it is left after the commit');
        return answer;
      };
      assert.equal(await committed(), word);
      assert.equal(await committed(), word);
      endJob(shared, of.job, 'stopped');
      assert.equal(await committed(), 'ended');
    });
  }
});

test('platform step scope: two openers with one token come one after the other, and one that is undone holds nothing [ADR-014]', async () => {
  for (const [sort, word] of [
    [ofAFirm, 'opened'],
    [ofNone, 'held'],
  ] as const) {
    const of = leasedRun(server, shared, { of: sort });
    const before = rowOf(shared, of.id);
    await asOwner(shared, async (first) => {
      await inTransaction(first, async () => {
        assert.equal((await openRun(first, of)).answer, word);
        // The same lease and so the same worker: the second waits, and then opens too. That
        // its work has no second effect is for the end of the step.
        const second = wordOf(shared, of);
        await waiting(shared);
        await first.query('ROLLBACK');
        assert.equal(await second, word);
      });
      assert.deepEqual(await scopeOf(first), noScope);
    });
    assert.equal(rowOf(shared, of.id), before);
    assert.equal(await wanted(shared, of.id, 'UPDATE'), 1);
  }
});

test('platform step scope: a job that another transaction holds is read and not waited for [ADR-055]', async () => {
  for (const [sort, word] of [
    [ofAFirm, 'opened'],
    [ofNone, 'held'],
  ] as const) {
    const of = leasedRun(server, shared, { of: sort });
    await connected(server.url(shared), (other) =>
      inTransaction(other, async () => {
        await other.query(
          `UPDATE identity.platform_job SET state = 'running' WHERE id = '${of.job}'`,
        );
        await other.query(`SELECT FROM identity.firm WHERE id = '${firm(1)}' FOR UPDATE`);
        await inOne(shared, async (on) => {
          await on.query("SET LOCAL lock_timeout = '50ms'");
          assert.equal((await openRun(on, of)).answer, word);
        });
      }),
    );
  }
});

test('platform step scope: a purpose of 63 characters is signed whole [ADR-002, LD-192]', async () => {
  const database = await madeQueue(server);
  // The runs there are have shorter ones, from a list; the head has room for this one.
  server.sql(database, 'ALTER TABLE identity.platform_job DROP CONSTRAINT platform_job_purpose');
  const widest = `${'a'.repeat(32)}.${'b'.repeat(30)}`;
  assert.equal(widest.length, 63);
  const of = leasedRun(server, database, { purpose: widest });
  await inOne(database, async (on) => {
    assert.equal((await openRun(on, of)).purpose, widest);
    assert.equal((await scopeOf(on)).purpose, widest);
  });
  // One more is refused and not cut.
  const longer = leasedRun(server, database, { purpose: `${widest}c` });
  await inOne(database, async (on) => {
    assert.equal(await attempt(on, call(longer.id, longer.token)), '22023');
    assert.deepEqual(await scopeOf(on), noScope);
  });
});

test('platform step scope: no login and no other owner opens one or holds an envelope [ADR-014, ADR-003]', async () => {
  const of = leasedRun(server, shared);
  const calls = [
    call(of.id, of.token),
    { text: 'SELECT queue.platform_step_hold($1, $2)', values: [of.id, hashOf(of.token)] },
  ];
  const answers = async (on: Client): Promise<(string | number)[]> => {
    const given: (string | number)[] = [];
    for (const one of calls) given.push(await attempt(on, one));
    return given;
  };
  const refused = [notPermitted, notPermitted];
  for (const { name } of [...logins, ...owners]) {
    const given = await connected(server.url(shared), async (on) => {
      await on.query(`SET ROLE ${name}`);
      return await inTransaction(on, () => answers(on));
    });
    // The owner of the queue may call what it owns; it is no way to a scope.
    const expected = { [scopeOwner]: [1, 1], [queueOwner]: [notPermitted, 1] }[name];
    assert.deepEqual(given, expected ?? refused, name);
  }
  // The logins themselves, too, and not only a superuser that takes their name.
  for (const { name } of logins) {
    await connected(server.url(shared, name), (on) =>
      inTransaction(on, async () => {
        await on.query('SET TRANSACTION READ WRITE');
        assert.deepEqual(await answers(on), refused, name);
      }),
    );
  }
  assert.deepEqual(
    functions
      .filter(({ name }) => /platform_step_hold|scope_begin_platform_step/.test(name))
      .map(({ name, arguments: types, owner, definer, execute }) =>
        [name, ...types, owner, definer, ...execute].join(' '),
      )
      .sort(),
    [
      'platform.scope_begin_platform_step uuid bytea rcm_owner_scope true',
      'queue.platform_step_hold uuid bytea rcm_owner_queue true rcm_owner_scope',
    ],
  );
});

test('platform step scope: its owner reads what it asks and changes nothing of the queue [ADR-014, ADR-002]', async () => {
  const asked = [
    ...['id', 'firm_id', 'platform_job_id', 'step_kind', 'subject_kind', 'subject_id'],
    ...['lease_hash', 'state'],
  ];
  assert.deepEqual(
    tables
      .find(({ name }) => name === 'queue.platform_step')
      ?.ownerReads?.find(({ owner }) => owner === scopeOwner)?.columns,
    asked,
  );
  const of = leasedRun(server, shared);
  await inOne(shared, async (on) => {
    const { rows } = await on.query<{ name: string; may: boolean }>(
      `SELECT attname AS name, has_column_privilege(attrelid, attnum, 'SELECT') AS may FROM pg_attribute
        WHERE attrelid = 'queue.platform_step'::regclass AND attnum > 0 AND NOT attisdropped`,
    );
    assert.deepEqual(
      rows
        .filter(({ may }) => may)
        .map(({ name }) => name)
        .sort(),
      [...asked].sort(),
    );
    for (const statement of [
      'UPDATE queue.platform_step SET state = state',
      'DELETE FROM queue.platform_step',
      'INSERT INTO queue.platform_step DEFAULT VALUES',
      'UPDATE identity.platform_job SET state = state',
      'DELETE FROM identity.platform_job',
      // A lock on a row asks for the right to change it, which this owner does not hold.
      ...['UPDATE', 'NO KEY UPDATE', 'SHARE', 'KEY SHARE'].map(
        (clause) => `SELECT id FROM queue.platform_step WHERE id = '${of.id}' FOR ${clause}`,
      ),
    ]) {
      assert.equal(await attempt(on, statement), notPermitted, statement);
    }
  });
});

test('platform step scope: an envelope is held by the hash of its token alone, and says whether it is [ADR-014, ADR-055]', async () => {
  const database = await madeQueue(server);
  const [of, failed] = [leasedRun(server, database), leasedRun(server, database)];
  const hash = hashOf(of.token);
  const isHeld = async (on: Client, step: string | null, by: Buffer | null): Promise<unknown> =>
    (
      await on.query<{ held: unknown }>('SELECT queue.platform_step_hold($1, $2) AS held', [
        step,
        by,
      ])
    ).rows[0]?.held;
  server.sql(
    database,
    `ALTER TABLE queue.platform_step DROP CONSTRAINT platform_step_failed_without_lease;
     UPDATE queue.platform_step SET state = 'failed', failed_code = 'crashes_used_up', failed_at = now()
      WHERE id = '${failed.id}'`,
  );
  await inOne(database, async (on) => {
    for (const [step, by] of [
      [nowhere, hash],
      [of.id, hashOf(failed.token)],
      [of.id, of.token],
      [null, hash],
      [of.id, null],
      // A step that has failed is held by nobody, also if it kept its lease.
      [failed.id, hashOf(failed.token)],
    ] as const) {
      assert.equal(await isHeld(on, step, by), false);
    }
    assert.equal(await wanted(database, of.id), 1, 'none of these held it');
    assert.equal(await isHeld(on, of.id, hash), true);
    assert.equal(await wanted(database, of.id), notInTime);
    // What only refers to the row does not wait for it.
    assert.equal(await wanted(database, of.id, 'KEY SHARE'), 1);
  });
});

test('platform step scope: the check reports a right that was given and a body that was changed [ADR-014, ADR-005]', async () => {
  const database = await madeQueue(server);
  assert.deepEqual(await catalogueDifferences(server.url(database)), []);
  server.sql(
    database,
    `GRANT EXECUTE ON FUNCTION platform.scope_begin_platform_step TO rcm_application;
     GRANT EXECUTE ON FUNCTION queue.platform_step_hold TO rcm_application;
     GRANT UPDATE (lease_hash) ON queue.platform_step TO rcm_owner_scope;
     GRANT SELECT (step_key) ON queue.platform_step TO rcm_owner_scope;
     CREATE OR REPLACE FUNCTION queue.platform_step_hold(step uuid, hash bytea) RETURNS boolean
       LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp RETURN true;
     ALTER FUNCTION platform.scope_begin_platform_step SECURITY INVOKER`,
  );
  assert.deepEqual(await catalogueDifferences(server.url(database)), [
    'platform.scope_begin_platform_step(uuid,bytea): its definition is not the one in function-bodies.json',
    'platform.scope_begin_platform_step(uuid,bytea): rcm_application may execute it, and functions.ts does not say so',
    "platform.scope_begin_platform_step(uuid,bytea): runs with its caller's rights, and functions.ts says its owner's",
    'queue.platform_step: rcm_owner_scope SELECT(step_key) is held and not declared',
    'queue.platform_step: rcm_owner_scope UPDATE(lease_hash) is held and not declared',
    'queue.platform_step_hold(uuid,bytea): its definition is not the one in function-bodies.json',
    'queue.platform_step_hold(uuid,bytea): rcm_application may execute it, and functions.ts does not say so',
  ]);
});

interface Node {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  Plans?: Node[];
}
const nodesOf = (node: Node): Node[] => [node, ...(node.Plans ?? []).flatMap(nodesOf)];

test('platform step scope: among 100,000 steps that wait it reads one row of each table, whatever the session knew [ADR-014, NFR-PERF]', async (t) => {
  for (const known of ['as it is', 'one row', 'nothing'] as const) {
    const database = await madeQueue(server);
    const runs = [leasedRun(server, database), leasedRun(server, database, { of: ofNone })];
    const words = ['opened', 'held'];
    await connected(server.url(database), async (on) => {
      const analyze = 'ANALYZE queue.platform_step; ANALYZE identity.platform_job';
      const opened = async (): Promise<void> => {
        for (const [index, run] of runs.entries()) {
          await inTransaction(on, async () => {
            assert.equal((await openRun(on, run)).answer, words[index]);
          });
        }
      };
      // The plans that a session made when there was next to nothing, and would keep: with what
      // the server knew of one row then, or with nothing known.
      if (known !== 'as it is') {
        if (known === 'one row') server.sql(database, analyze);
        for (let round = 0; round < 12; round += 1) await opened();
      }
      server.sql(
        database,
        `INSERT INTO identity.platform_job (purpose, run_key, concerned_firm_id, state, recurring)
         SELECT 'metering', sha256(int4send(n)), '${firm(2)}', 'queued', false FROM generate_series(1, 10000) n;
         INSERT INTO queue.platform_step
           (firm_id, platform_job_id, class, runtime, step_kind, subject_kind, subject_id, step_key, priority,
            due_at, crashes, failures, max_crashes, max_failures, state)
         SELECT j.concerned_firm_id, j.id, 'bulk', 'node', 'sample.run_kind', 'sample', uuidv7(), sha256(int4send(n)),
                5, now(), 0, 0, 5, 3, 'ready'
           FROM (SELECT id, concerned_firm_id FROM identity.platform_job WHERE concerned_firm_id = '${firm(2)}'
                  ORDER BY id LIMIT 10000) AS j, generate_series(1, 10) n;
         ${known === 'as it is' ? analyze : ''}`,
      );
      assert.equal(server.sql(database, 'SELECT count(*) FROM queue.platform_step'), '100002');

      for (const [index, run] of runs.entries()) {
        const times: number[] = [];
        for (let round = 0; round < 200; round += 1) {
          await inTransaction(on, async () => {
            const started = performance.now();
            await openRun(on, run);
            times.push(performance.now() - started);
          });
        }
        times.sort((a, b) => a - b);
        const at = (part: number): string =>
          (times[Math.floor(times.length * part)] ?? 0).toFixed(2);
        t.diagnostic(`${known}, ${words[index] ?? ''}: median ${at(0.5)} ms, 95th ${at(0.95)} ms`);
      }

      const plans: Node[] = [];
      on.on('notice', ({ message = '' }) => {
        if (message.includes('plan:')) {
          plans.push((JSON.parse(message.slice(message.indexOf('{'))) as { Plan: Node }).Plan);
        }
      });
      await on.query(`LOAD 'auto_explain'; SET auto_explain.log_min_duration = 0;
                      SET auto_explain.log_analyze = on; SET auto_explain.log_format = json;
                      SET auto_explain.log_nested_statements = on; SET client_min_messages = log`);
      await opened();
      await on.query('SET client_min_messages = warning');
      const read = plans
        .flatMap(nodesOf)
        .filter((node) => node['Node Type'].includes('Scan'))
        .filter((node) =>
          ['platform_step', 'platform_job', 'firm'].includes(node['Relation Name'] ?? ''),
        );
      // The step and its hold, the job and its firm two times: for each of the two.
      assert.ok(read.length >= 10, String(read.length));
      for (const node of read) {
        const what = `${known} ${JSON.stringify(node)}`;
        assert.match(node['Node Type'], /^Index (?:Only )?Scan$/, what);
        const rows = node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0);
        assert.ok(rows * node['Actual Loops'] <= 1, what);
      }
    });
  }
});
