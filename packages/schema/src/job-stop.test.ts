import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { after, test } from 'node:test';
import { startServer } from '@rcm/test-db';
import type { Client } from 'pg';
import { catalogueDifferences } from './check-catalogue.ts';
import { functions } from './functions.ts';
import { logins, owners } from './roles.ts';
import { attempt, connected, inTransaction } from './test-support/client.ts';
import {
  canLock,
  extend,
  firm,
  madeQueue,
  oneMoreJob,
  openStep,
  put,
  queueOwner,
  readsOf,
  rowsOf,
  take,
  uuid,
  waitingFor,
  type Taken,
} from './test-support/queue.ts';

const server = startServer();
after(() => {
  server.stop();
});

const scopeOwner = 'rcm_owner_scope';
const notPermitted = '42501';
const wrongArgument = '22023';
const underWay = '25001';
const notInTime = '55P03';
const wrongRow = '23514';

type Proof = Pick<Taken, 'id' | 'token'>;
type Row = Record<string, unknown>;

/** The practices of a firm: 1 and 2 are active, 3 is being set up, and its person, who has
 * these three by name, does not have 4. */
const practiceOf = (of: number, which: number): string => uuid(2000 + of * 10 + which);
/** Of the first firm: one who has all practices. */
const admin = uuid(11);

/** Firms with the practices above, a person for each and a job that names the first practice. */
async function made(firms?: number): Promise<string> {
  const database = await madeQueue(server, firms);
  const id = (text: string): string =>
    `('0193a000-0000-7000-8000-' || lpad((${text})::text, 12, '0'))::uuid`;
  const each = `(SELECT id AS firm, right(id::text, 12)::integer AS n FROM identity.firm) AS f`;
  server.sql(
    database,
    `INSERT INTO identity.practice (id, firm_id, state)
     SELECT ${id('2000 + n * 10 + k')}, firm, CASE k WHEN 3 THEN 'setup' ELSE 'active' END
       FROM ${each}, generate_series(1, 4) AS k;
     INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
     SELECT firm, firm, false, ${id('2000 + n * 10 + k')}, 'in_force' FROM ${each}, generate_series(1, 3) AS k;
     INSERT INTO identity.account (id, firm_id, kind, state) VALUES ('${admin}', '${firm(1)}', 'firm_user', 'active');
     INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
     VALUES ('${firm(1)}', '${admin}', true, NULL, 'in_force');
     INSERT INTO identity.job_practice (firm_id, job_id, practice_id)
     SELECT firm, firm, ${id('2000 + n * 10 + 1')} FROM ${each};
     UPDATE identity.job SET practices_resolved = true, practice_count = 1`,
  );
  return database;
}
/** One more job of a firm's person, which names the first practice too. */
function moreJob(database: string, of: number, state?: string): string {
  const job = oneMoreJob(server, database, of, state);
  server.sql(
    database,
    `INSERT INTO identity.job_practice (firm_id, job_id, practice_id)
     VALUES ('${firm(of)}', '${job}', '${practiceOf(of, 1)}');
     UPDATE identity.job SET practice_count = 1 WHERE id = '${job}'`,
  );
  return job;
}

/** What makes the opener refuse a step of a firm, and what the job is then told as its cause. */
interface Reason {
  answer: string;
  cause: string;
  change: (of: number) => string;
  back: (of: number) => string;
}
const personIs = (state: string) => (of: number) =>
  `UPDATE identity.account SET state = '${state}' WHERE id = '${firm(of)}'`;
const assignmentIs =
  (state: string, which = 1) =>
  (of: number) =>
    `UPDATE identity.practice_assignment SET state = '${state}',
            ended_at = ${state === 'ended' ? 'clock_timestamp()' : 'NULL'}
      WHERE account_id = '${firm(of)}' AND practice_id = '${practiceOf(of, which)}'`;
const firmIs = (state: string) => (of: number) =>
  `UPDATE identity.firm SET state = '${state}',
          restricted_administration = ${state === 'closed' ? 'NULL' : 'false'} WHERE id = '${firm(of)}'`;
const personGone: Reason = {
  answer: 'person_stopped',
  cause: 'user_gone',
  change: personIs('suspended'),
  back: personIs('active'),
};
const rightGone: Reason = {
  answer: 'rights_gone',
  cause: 'right_gone',
  change: assignmentIs('ended'),
  back: assignmentIs('in_force'),
};
const firmClosed: Reason = {
  answer: 'firm_closed',
  cause: 'firm_closed',
  change: firmIs('closed'),
  back: firmIs('active'),
};
const reasons = [personGone, rightGone, firmClosed];
const ended = ['done', 'failed', 'stopped'];

/** Work as a superuser: each function runs with the rights of its owner all the same. */
const on = <T>(database: string, work: (client: Client) => Promise<T>): Promise<T> =>
  connected(server.url(database), async (client) => {
    await client.query("SET lock_timeout = '10s'");
    return await work(client);
  });
const stopping = (id: string | null, token: Buffer | null) => ({
  text: 'SELECT queue.job_stop($1, $2) AS answer',
  values: [id, token] as unknown[],
});
const settling = (n: number | null) => ({
  text: 'SELECT queue.job_settle($1) AS answer',
  values: [n] as unknown[],
});
const causing = (id: string | null, hash: Buffer | null) => ({
  text: 'SELECT platform.step_cause($1, $2) AS answer',
  values: [id, hash] as unknown[],
});
const answerTo = async (
  client: Client,
  call: { text: string; values: unknown[] },
): Promise<unknown> => (await client.query<{ answer: unknown }>(call)).rows[0]?.answer;
const stop = (client: Client, { id, token }: Proof) => answerTo(client, stopping(id, token));
const settle = (client: Client, n = 10) => answerTo(client, settling(n));
const finish = ({ id, token }: Proof) => ({
  text: 'SELECT queue.step_finish($1, $2) AS answer',
  values: [id, token] as unknown[],
});
const hashOf = (token: Buffer): Buffer => createHash('sha256').update(token).digest();
/** One transaction of a step, which opens its scope first and is kept. */
async function inStep<T>(client: Client, step: Proof, work: () => Promise<T>): Promise<T> {
  await client.query('BEGIN');
  assert.equal(await openStep(client, step), 'opened');
  const given = await work();
  await client.query('COMMIT');
  return given;
}

/** So many steps of the job of a firm, or of another job of it, taken. */
async function taken(
  client: Client,
  database: string,
  count: number,
  { of = 1, more = {} }: { of?: number; more?: Record<string, string> } = {},
): Promise<Taken[]> {
  const ids = put(server, database, { of, count, more });
  const steps = await take(client, { n: count });
  assert.deepEqual(
    steps.map(({ id }) => id),
    ids,
  );
  return steps;
}
async function one(
  client: Client,
  database: string,
  how: { of?: number; more?: Record<string, string> } = {},
): Promise<Taken> {
  const [step] = await taken(client, database, 1, how);
  assert.ok(step);
  return step;
}

const jobRow = (database: string, id = firm(1)): Row => {
  const [row] = rowsOf(server, database, `SELECT * FROM identity.job WHERE id = '${id}'`);
  assert.ok(row);
  return row;
};
const jobState = (database: string, id = firm(1)): string => {
  const { state, end_cause, finished_at } = jobRow(database, id);
  const parts = [state, end_cause, finished_at === null ? null : 'over'];
  return parts.filter((part) => typeof part === 'string').join(' ');
};
const stepsLeft = (database: string, where = 'true'): string[] =>
  rowsOf(server, database, `SELECT id FROM queue.step WHERE ${where} ORDER BY id`).map(({ id }) =>
    String(id),
  );
/** Every row that a stop or a settling could change, to say that nothing did. */
const all = (database: string, where = 'true'): Row[] =>
  rowsOf(
    server,
    database,
    ['queue.step', 'queue.platform_step', 'identity.job']
      .map((table) => `SELECT to_jsonb(t) AS row FROM ${table} AS t WHERE ${where}`)
      .join(' UNION ALL ') + ' ORDER BY 1',
  );
const moment = async (client: Client): Promise<string> =>
  (await client.query<{ at: string }>('SELECT clock_timestamp()::text AS at')).rows[0]?.at ?? '';
const endedBetween = (database: string, job: string, from: string, to: string): boolean =>
  server.sql(
    database,
    `SELECT finished_at BETWEEN '${from}' AND '${to}' FROM identity.job WHERE id = '${job}'`,
  ) === 't';
/** A scope that no opener derived, as a superuser alone can write it. */
const writeScope = (client: Client, kind: string, of = 1) =>
  client.query(
    `SELECT platform.scope_write('${firm(of)}', '${firm(of)}', '${kind}', 'person', false, '{}', '{}', '{}',
       ${['staff', 'portal', 'operator'].includes(kind) ? 'gen_random_uuid()' : 'NULL'}, 'sample.run')`,
  );
const enqueue = async (client: Client, job: string, subject: number): Promise<unknown> =>
  await answerTo(client, {
    text: `SELECT queue.enqueue($1, 'sample.kind', 'sample', $2, '2026-01-01 00:00:00+00', 5::smallint) AS answer`,
    values: [job, uuid(subject)],
  });
/** A transaction of a person who queues steps, open until it is told to end. */
async function queueing(client: Client, job: string, ...subjects: number[]): Promise<void> {
  await client.query('BEGIN');
  await writeScope(client, 'staff');
  for (const subject of subjects) assert.equal(await enqueue(client, job, subject), 'queued');
}
/** Nothing knows the token any more. */
async function isGone(client: Client, step: Proof): Promise<void> {
  assert.equal(await openStep(client, step), 'gone');
  assert.deepEqual(await extend(client, [step]), [{ id: step.id, answer: 'gone' }]);
  assert.equal(await stop(client, step), 'gone');
}

test('job stop: a job whose step is refused is stopped with its cause, and what waits in it goes [ADR-014, FR-P2-069, SR-P2-038]', async () => {
  const database = await made();
  await on(database, async (client) => {
    const other = moreJob(database, 1);
    const kept = [
      ...put(server, database, { of: 1, more: { job_id: `'${other}'`, class: "'normal'" } }),
      ...put(server, database, { of: 2, more: { class: "'normal'" } }),
    ];
    for (const [at, { answer, cause, change, back }] of reasons.entries()) {
      const job = at === 0 ? firm(1) : moreJob(database, 1);
      const more = { job_id: `'${job}'` };
      const [step, leased] = await taken(client, database, 2, { more });
      assert.ok(step && leased);
      put(server, database, {
        of: 1,
        count: 3,
        more: { ...more, due_at: "now() + interval '1 day'" },
      });
      kept.push(
        ...put(server, database, {
          of: 1,
          more: {
            ...more,
            state: "'failed'",
            failed_code: "'crashes_used_up'",
            failed_at: "'2026-01-01'",
          },
        }),
      );
      const keptRows = all(database, `id::text = ANY ('{${kept.join(',')}}')`);
      const before = jobRow(database, job);
      assert.equal(before.state, 'queued');

      server.sql(database, change(1));
      assert.equal(await openStep(client, step), answer);
      await client.query('BEGIN');
      const from = await moment(client);
      assert.equal(await stop(client, step), 'stopped');
      const to = await moment(client);
      await client.query('COMMIT');

      const now = jobRow(database, job);
      assert.deepEqual(now, {
        ...before,
        state: 'stopped',
        end_cause: cause,
        finished_at: now.finished_at,
      });
      assert.ok(endedBetween(database, job, from, to), 'at the call, and not when it began');
      // Those that waited are gone, the one under a lease that nobody holds among them. The
      // one that failed stays, and so do the steps of another job and of another firm.
      assert.deepEqual(stepsLeft(database), [...kept].sort());
      assert.deepEqual(all(database, `id::text = ANY ('{${kept.join(',')}}')`), keptRows);
      for (const gone of [step, leased]) await isGone(client, gone);
      assert.equal(jobState(database, other), 'queued');
      assert.equal(jobState(database, firm(2)), 'queued');
      // That the reason goes away brings no job back.
      server.sql(database, back(1));
      await isGone(client, step);
      assert.equal(jobState(database, job), `stopped ${cause} over`);
    }
  });
});

test('job stop: a job that runs is stopped as one that is queued [ADR-014]', async () => {
  const database = await made();
  await on(database, async (client) => {
    const [first, step] = await taken(client, database, 2);
    assert.ok(first && step);
    assert.equal(await inStep(client, first, () => answerTo(client, finish(first))), 'finished');
    assert.equal(jobState(database), 'running');
    server.sql(database, personGone.change(1));
    assert.equal(await stop(client, step), 'stopped');
    assert.equal(jobState(database), 'stopped user_gone over');
    assert.deepEqual(stepsLeft(database), []);
  });
});

test('job stop: of a job that ended before only the steps go, and it stays as it ended [ADR-014, SR-P2-038]', async () => {
  const database = await made();
  await on(database, async (client) => {
    for (const state of ended) {
      // Whether there would be another cause now or not.
      for (const { change, back } of [
        { change: () => 'SELECT 1', back: () => 'SELECT 1' },
        firmClosed,
      ]) {
        const job = moreJob(database, 1);
        const more = { job_id: `'${job}'` };
        const step = await one(client, database, { more });
        put(server, database, {
          of: 1,
          count: 2,
          more: { ...more, due_at: "now() + interval '1 day'" },
        });
        const [failed = ''] = put(server, database, {
          of: 1,
          more: {
            ...more,
            state: "'failed'",
            failed_code: "'crashes_used_up'",
            failed_at: 'now()',
          },
        });
        server.sql(
          database,
          `UPDATE identity.job SET state = '${state}', finished_at = '2026-01-01',
                  end_cause = ${state === 'stopped' ? "'right_gone'" : 'NULL'} WHERE id = '${job}';
           ${change(1)}`,
        );
        const before = jobRow(database, job);
        assert.equal(await openStep(client, step), 'ended');
        assert.equal(await stop(client, step), 'removed', state);
        assert.deepEqual(jobRow(database, job), before);
        assert.deepEqual(stepsLeft(database, `job_id = '${job}'`), [failed]);
        await isGone(client, step);
        server.sql(database, back(1));
      }
    }
  });
});

test('job stop: a step that would open stops nothing, and is taken again [ADR-014, SR-P2-014]', async () => {
  const database = await made();
  await on(database, async (client) => {
    const [step] = await taken(client, database, 2);
    assert.ok(step);
    put(server, database, { of: 1, more: { due_at: "now() + interval '1 day'" } });
    const before = all(database);
    // While another holds the job it is told so too: nothing of the job is waited for.
    await on(database, async (other) => {
      await other.query('BEGIN');
      await other.query(`SELECT FROM identity.job WHERE id = '${firm(1)}' FOR UPDATE`);
      await client.query("SET lock_timeout = '50ms'");
      assert.equal(await stop(client, step), 'not_stopped');
      await client.query("SET lock_timeout = '10s'");
      await other.query('ROLLBACK');
    });
    assert.deepEqual(all(database), before);
    // A right that was gone and is back again by the time of the call.
    server.sql(database, personGone.change(1));
    assert.equal(await openStep(client, step), 'person_stopped');
    server.sql(database, personGone.back(1));
    assert.equal(await stop(client, step), 'not_stopped');
    assert.deepEqual(all(database), before);

    server.sql(
      database,
      `UPDATE queue.step SET lease_until = now() - interval '1 second' WHERE id = '${step.id}'`,
    );
    const [again] = await take(client);
    assert.ok(again);
    assert.equal(again.id, step.id);
    assert.equal(await stop(client, step), 'gone');
    assert.equal(await inStep(client, again, () => answerTo(client, finish(again))), 'finished');
  });
});

test('job stop: what became true while it waited for the job decides [ADR-014, ADR-055, FR-P2-069]', async () => {
  const database = await made();
  await on(database, (client) =>
    on(database, async (other) => {
      const ends = (job: string, state: string): string =>
        `UPDATE identity.job SET state = '${state}', finished_at = '2026-01-01',
                end_cause = ${state === 'stopped' ? "'import_reversed'" : 'NULL'} WHERE id = '${job}'`;
      for (const [what, first, meanwhile, answer, state, restore] of [
        ['the person is back', personGone, personGone.back, 'not_stopped', 'queued', null],
        ['the right is back', rightGone, rightGone.back, 'not_stopped', 'queued', null],
        ['the firm is open again', firmClosed, firmClosed.back, 'not_stopped', 'queued', null],
        // Another cause, which comes before the one that was there.
        [
          'the firm is closed',
          personGone,
          firmClosed.change,
          'stopped',
          'stopped firm_closed over',
          firmClosed.back,
        ],
        ...ended.map(
          (state) =>
            [
              `the job is ${state}`,
              personGone,
              state,
              'removed',
              state === 'stopped' ? 'stopped import_reversed over' : `${state} over`,
              null,
            ] as const,
        ),
      ] as const) {
        const job = moreJob(database, 1);
        const more = { job_id: `'${job}'` };
        const step = await one(client, database, { more });
        put(server, database, { of: 1, more: { ...more, due_at: "now() + interval '1 day'" } });
        const ofJob = `'${job}' IN (id::text, to_jsonb(t) ->> 'job_id')`;
        const before = all(database, ofJob);
        server.sql(database, first.change(1));
        await other.query('BEGIN');
        await other.query(`SELECT FROM identity.job WHERE id = '${job}' FOR SHARE`);
        const stopped = stop(client, step);
        await waitingFor(server, database);
        // Committed while it waits: by a transaction of its own, or by the one that holds the job.
        if (typeof meanwhile === 'string') await other.query(ends(job, meanwhile));
        else server.sql(database, meanwhile(1));
        await other.query('COMMIT');
        assert.equal(await stopped, answer, what);
        assert.equal(jobState(database, job), state, what);
        const now = all(database, ofJob);
        if (answer === 'not_stopped') assert.deepEqual(now, before, what);
        else assert.deepEqual(stepsLeft(database, `job_id = '${job}'`), [], what);
        server.sql(database, `${first.back(1)}; ${restore === null ? 'SELECT 1' : restore(1)}`);
        if (answer === 'not_stopped') assert.equal(await openStep(client, step), 'opened', what);
        server.sql(database, 'DELETE FROM queue.step');
      }
    }),
  );
});

test('job stop: a step that another transaction holds stays, and stops itself [ADR-014, ADR-055]', async () => {
  const database = await made();
  await on(database, (client) =>
    on(database, async (runs) => {
      const [step, held] = await taken(client, database, 2);
      assert.ok(step && held);
      const before = rowsOf(server, database, `SELECT * FROM queue.step WHERE id = '${held.id}'`);
      await runs.query('BEGIN');
      assert.equal(await openStep(runs, held), 'opened');
      server.sql(database, personGone.change(1));
      assert.equal(await stop(client, step), 'stopped');
      const after = jobRow(database);
      assert.deepEqual(rowsOf(server, database, 'SELECT * FROM queue.step'), before);
      await runs.query('COMMIT');
      assert.deepEqual(await extend(runs, [held]), [{ id: held.id, answer: 'ended' }]);
      assert.equal(await openStep(runs, held), 'ended');
      assert.equal(await stop(runs, held), 'removed');
      assert.deepEqual(stepsLeft(database), []);
      assert.deepEqual(jobRow(database), after);
    }),
  );
});

test('job stop: two steps of one job that stop it at once stop it once, in every order [ADR-014, ADR-055]', async () => {
  const database = await made();
  server.sql(database, personGone.change(1));
  await on(database, (a) =>
    on(database, async (b) => {
      for (const [early, late] of [
        [a, b],
        [b, a],
      ] as const) {
        for (const isUndone of [false, true]) {
          for (const lateHolds of [false, true]) {
            const what = `${String(isUndone)} ${String(lateHolds)}`;
            const job = moreJob(database, 1);
            const [first, second] = await taken(a, database, 2, {
              more: { job_id: `'${job}'` },
            });
            assert.ok(first && second);
            await early.query('BEGIN');
            await late.query('BEGIN');
            // Each has its own step before either has the job, or the first gets both.
            if (lateHolds) {
              await late.query(
                `SELECT FROM queue.step WHERE id = '${second.id}' FOR NO KEY UPDATE`,
              );
            }
            assert.equal(await stop(early, first), 'stopped', what);
            const other = stop(late, second);
            await waitingFor(server, database);
            await early.query(isUndone ? 'ROLLBACK' : 'COMMIT');
            const answer = isUndone ? 'stopped' : lateHolds ? 'removed' : 'gone';
            assert.equal(await other, answer, what);
            await late.query('COMMIT');
            assert.equal(jobState(database, job), 'stopped user_gone over', what);
            // One that was undone was held while the other looked, or was not any more.
            if (isUndone) {
              assert.equal(await stop(early, first), lateHolds ? 'removed' : 'gone', what);
            }
            assert.deepEqual(stepsLeft(database), [], what);
          }
        }
      }
    }),
  );
});

test('job stop: many steps that stop their job at once stop it once, in many rounds [ADR-014, ADR-055]', async () => {
  const database = await made();
  server.sql(database, rightGone.change(1));
  await on(database, (a) =>
    on(database, (b) =>
      on(database, (c) =>
        on(database, async (d) => {
          const workers = [a, b, c, d];
          for (let round = 0; round < 15; round += 1) {
            const job = moreJob(database, 1);
            const more = { job_id: `'${job}'` };
            const steps = await taken(a, database, 4, { more });
            put(server, database, { of: 1, more: { ...more, due_at: "now() + interval '1 day'" } });
            const answers = await Promise.all(
              workers.map((client, at) => {
                const step = steps[at];
                assert.ok(step);
                return stop(client, step);
              }),
            );
            assert.equal(answers.filter((answer) => answer === 'stopped').length, 1);
            assert.ok(
              answers.every((answer) => ['stopped', 'removed', 'gone'].includes(String(answer))),
            );
            assert.equal(jobState(database, job), 'stopped right_gone over');
            assert.deepEqual(stepsLeft(database), []);
          }
        }),
      ),
    ),
  );
});

test('job stop: whoever does not hold the token is told "gone", with the same reads, and changes nothing [ADR-014, SR-P2-014]', async () => {
  const database = await made();
  await on(database, async (client) => {
    const [of, other, planted, again] = await taken(client, database, 4);
    assert.ok(of && other && planted && again);
    const failed = await one(client, database);
    const short = of.token.subarray(0, 31);
    const hex = (token: Buffer): string => `sha256('\\x${token.toString('hex')}')`;
    const run = put(server, database, {
      of: 1,
      platform: true,
      more: { lease_until: "now() + interval '1 hour'", lease_hash: hex(of.token) },
    })[0];
    put(server, database, { of: 1, count: 2000, more: { class: "'normal'" } });
    server.sql(
      database,
      `UPDATE queue.step SET lease_hash = ${hex(short)} WHERE id = '${planted.id}';
       UPDATE queue.step SET lease_hash = sha256('of the next worker') WHERE id = '${again.id}';
       -- A step that has failed holds no lease. That its state is asked too shows without the rule.
       ALTER TABLE queue.step DROP CONSTRAINT step_failed_without_lease;
       UPDATE queue.step SET state = 'failed', failed_code = 'crashes_used_up', failed_at = now()
        WHERE id = '${failed.id}';
       -- The job would be stopped by whoever held one of them.
       ${firmClosed.change(1)};
       ANALYZE queue.step`,
    );
    const before = all(database);
    await inTransaction(client, async () => {
      for (const [what, id, token] of [
        ['a step that is not there', uuid(999_999), of.token],
        ['a wrong token', of.id, hashOf(Buffer.from('invented'))],
        ['the token of another step', of.id, other.token],
        ['31 bytes', of.id, short],
        ['33 bytes', of.id, Buffer.concat([of.token, Buffer.from([0])])],
        ['nothing', of.id, Buffer.alloc(0)],
        ['what stands in the row', of.id, hashOf(of.token)],
        ['31 bytes whose hash stands in the row', planted.id, short],
        ['a step that was taken again', again.id, again.token],
        ['a step that failed', failed.id, failed.token],
        ['a step of the platform', run ?? '', of.token],
        ['the job of the step', firm(1), of.token],
      ] as const) {
        const start = await readsOf(client);
        assert.equal(await answerTo(client, stopping(id, token)), 'gone', what);
        const read = Object.entries(await readsOf(client))
          .map(([table, count]) => [table, count - (start[table] ?? 0)])
          .filter(([, count]) => count !== 0);
        assert.deepEqual(Object.fromEntries(read), { step_pkey: 1 }, what);
      }
    });
    assert.deepEqual(all(database), before);
    assert.equal(await stop(client, of), 'stopped', 'the control');
  });
});

test('job stop: what is not of its form is an error, and so is a scope that is open, before anything is read [ADR-014, ADR-002]', async () => {
  const database = await made();
  await on(database, async (client) => {
    const step = await one(client, database);
    server.sql(database, personGone.change(1));
    const before = all(database);
    const wrong = [stopping(null, step.token), stopping(step.id, null), stopping(null, null)];
    await inTransaction(client, async () => {
      for (const call of wrong) assert.equal(await attempt(client, call), wrongArgument);
      // Its own fault is told to the caller first.
      await writeScope(client, 'job');
      for (const call of wrong) assert.equal(await attempt(client, call), wrongArgument);
    });
    const refused = async (what: string): Promise<void> => {
      const start = await readsOf(client);
      for (const call of [stopping(step.id, step.token), stopping(uuid(999_999), step.token)]) {
        await client.query('SAVEPOINT asked');
        await assert.rejects(
          client.query(call),
          { code: underWay, message: 'a job is stopped where no scope was opened' },
          what,
        );
        await client.query('ROLLBACK TO asked');
      }
      assert.deepEqual(await readsOf(client), start, 'no step was read');
    };
    for (const kind of ['job', 'staff', 'portal', 'operator', 'platform', 'link']) {
      await inTransaction(client, async () => {
        await writeScope(client, kind);
        await refused(kind);
      });
    }
    // The scope of the step itself: it has another way to its end.
    server.sql(database, personGone.back(1));
    await inTransaction(client, async () => {
      assert.equal(await openStep(client, step), 'opened');
      await refused('opened');
    });
    assert.deepEqual(all(database), before);
  });
});

test('job stop: from an older view of the rows no job is stopped and none is settled [ADR-014, ADR-055]', async () => {
  const database = await made();
  await on(database, async (client) => {
    const step = await one(client, database);
    put(server, database, {
      of: 2,
      more: { state: "'failed'", failed_code: "'crashes_used_up'", failed_at: 'now()' },
    });
    server.sql(database, personGone.change(1));
    const before = all(database);
    for (const level of ['REPEATABLE READ', 'SERIALIZABLE']) {
      for (const call of [stopping(step.id, step.token), settling(10)]) {
        await inTransaction(client, async () => {
          await client.query(`SET TRANSACTION ISOLATION LEVEL ${level}`);
          assert.equal(await attempt(client, call), underWay, `${level} ${call.text}`);
        });
      }
    }
    assert.deepEqual(all(database), before);
    assert.equal(await stop(client, step), 'stopped');
    assert.equal(await settle(client), 1);
  });
});

test('job stop: one that is undone changes nothing, and a second one in its transaction is "gone" [ADR-014]', async () => {
  const database = await made();
  await on(database, async (client) => {
    const [step] = await taken(client, database, 3);
    assert.ok(step);
    server.sql(database, firmClosed.change(1));
    const before = all(database);
    await inTransaction(client, async () => {
      assert.equal(await stop(client, step), 'stopped');
      assert.equal(await stop(client, step), 'gone');
    });
    assert.deepEqual(all(database), before);
    await client.query('BEGIN');
    await client.query('SAVEPOINT part');
    assert.equal(await stop(client, step), 'stopped');
    await client.query('ROLLBACK TO part');
    assert.equal(await stop(client, step), 'stopped');
    await client.query('COMMIT');
    assert.deepEqual(stepsLeft(database), []);
  });
});

test('job stop: a lease that ran out stops the job of its step until another takes it [ADR-014, LD-192]', async () => {
  const database = await made();
  await on(database, async (client) => {
    const late = await one(client, database);
    server.sql(
      database,
      `UPDATE queue.step SET lease_until = now() - interval '1 hour'; ${rightGone.change(1)}`,
    );
    await inTransaction(client, async () => {
      assert.equal(await stop(client, late), 'stopped');
    });
    const [next] = await take(client);
    assert.ok(next);
    const before = all(database);
    assert.equal(await stop(client, late), 'gone');
    assert.deepEqual(all(database), before);
    assert.equal(await stop(client, next), 'stopped');
  });
});

test('job stop: of two reasons the job is told the one that the opener tells [ADR-014]', async () => {
  const database = await made();
  await on(database, async (client) => {
    const change = reasons.map((reason) => reason.change(1)).join('; ');
    server.sql(database, change);
    for (const { answer, cause, back } of [firmClosed, personGone, rightGone]) {
      const job = moreJob(database, 1);
      const step = await one(client, database, { more: { job_id: `'${job}'` } });
      assert.equal(await openStep(client, step), answer);
      assert.equal(await stop(client, step), 'stopped');
      assert.equal(jobState(database, job), `stopped ${cause} over`);
      server.sql(database, back(1));
    }
  });
});

test('job stop: the envelope is held first and the job last, and a wait that is too long changes nothing [ADR-055, ADR-014]', async () => {
  const database = await made();
  await on(database, (client) =>
    on(database, async (other) => {
      const [step, leased] = await taken(client, database, 2);
      assert.ok(step && leased);
      server.sql(database, personGone.change(1));
      const before = all(database);
      const free = (table: string, id: string): Promise<boolean> =>
        canLock(server, database, table, id);
      // The job is another's: the stop has the steps, and waits.
      await other.query('BEGIN');
      await other.query(`SELECT FROM identity.job WHERE id = '${firm(1)}' FOR SHARE`);
      await client.query('BEGIN');
      const first = stop(client, step);
      await waitingFor(server, database);
      assert.equal(await free('queue.step', step.id), false);
      assert.equal(await free('queue.step', leased.id), false);
      await other.query('ROLLBACK');
      assert.equal(await first, 'stopped');
      await client.query('ROLLBACK');

      // As long as its caller does, and no longer.
      await other.query('BEGIN');
      await other.query(`SELECT FROM identity.job WHERE id = '${firm(1)}' FOR SHARE`);
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout = '50ms'");
      await assert.rejects(stop(client, step), { code: notInTime });
      await client.query('ROLLBACK');
      await other.query('ROLLBACK');
      assert.deepEqual(all(database), before);

      // The step is another's: the stop waits for it, has touched nothing else, and judges it as
      // it has become.
      await other.query('BEGIN');
      await other.query(
        `UPDATE queue.step SET lease_hash = sha256('of the next worker') WHERE id = '${step.id}'`,
      );
      await client.query('BEGIN');
      const second = stop(client, step);
      await waitingFor(server, database);
      assert.equal(await free('identity.job', firm(1)), true);
      assert.equal(await free('queue.step', leased.id), true);
      await other.query('COMMIT');
      const now = all(database);
      assert.equal(await second, 'gone');
      await client.query('COMMIT');
      assert.deepEqual(all(database), now);
    }),
  );
});

test('job stop: a step that is queued meanwhile stays in the stopped job, opens nothing and removes itself [ADR-014, ADR-055]', async () => {
  const database = await made();
  await on(database, (client) =>
    on(database, async (person) => {
      const job = moreJob(database, 1);
      await queueing(person, job, 1);
      await person.query('COMMIT');
      const [step] = await take(client);
      assert.ok(step);
      server.sql(database, personGone.change(1));
      // The person's act holds the job and queues a step that is there, the one that stops:
      // had the stop written before it had the job, each would wait for the other.
      await queueing(person, job, 2);
      const stopped = stop(client, step);
      await waitingFor(server, database);
      assert.equal(await enqueue(person, job, 1), 'there');
      await person.query('COMMIT');
      assert.equal(await stopped, 'stopped');
      const after = jobRow(database, job);

      const [late] = await take(client);
      assert.ok(late);
      assert.deepEqual(stepsLeft(database), [late.id]);
      assert.equal(await openStep(client, late), 'ended');
      assert.equal(await stop(client, late), 'removed');
      assert.deepEqual(stepsLeft(database), []);
      assert.deepEqual(jobRow(database, job), after);

      // The stop first: the person waits, and finds the job over.
      const next = moreJob(database, 1);
      const last = await one(client, database, { more: { job_id: `'${next}'` } });
      await client.query('BEGIN');
      assert.equal(await stop(client, last), 'stopped');
      await person.query('BEGIN');
      await writeScope(person, 'staff');
      const queued = enqueue(person, next, 1);
      await waitingFor(server, database);
      await client.query('COMMIT');
      assert.equal(await queued, 'not_allowed');
      await person.query('COMMIT');
      assert.deepEqual(stepsLeft(database), []);
    }),
  );
});

test('job stop, two firms: nothing that is handed over reaches another job than that of the token [FR-P2-001, SR-P2-014]', async () => {
  const database = await made();
  await on(database, async (client) => {
    const ofA = await one(client, database);
    const ofB = await one(client, database, { of: 2 });
    const second = moreJob(database, 1);
    const ofSecond = await one(client, database, { more: { job_id: `'${second}'` } });
    // Every one of the three jobs has a reason to be stopped.
    server.sql(database, `${personGone.change(1)}; ${firmClosed.change(2)}`);
    const before = all(database);
    const steps = [ofA, ofB, ofSecond];
    for (const { id, job } of steps) {
      for (const { token } of steps) {
        if (steps.some((step) => step.id === id && step.token === token)) continue;
        for (const named of [id, job]) {
          assert.equal(await stop(client, { id: named, token }), 'gone');
        }
      }
    }
    assert.deepEqual(all(database), before);

    const others = (of: string): Row[] =>
      all(database, `NOT '${of}' IN (id::text, coalesce(to_jsonb(t) ->> 'job_id', ''))`);
    for (const { id, token, job } of steps) {
      const rest = others(job);
      assert.equal(await stop(client, { id, token }), 'stopped');
      assert.deepEqual(others(job), rest);
    }
    assert.deepEqual(
      [firm(1), firm(2), second].map((job) => jobState(database, job)),
      ['stopped user_gone over', 'stopped firm_closed over', 'stopped user_gone over'],
    );
  });
});

/** A step under a lease, of a job of its own that is as the caller says. */
function leased(
  database: string,
  {
    of = 1,
    person = firm(of),
    practices = [],
    resolved = true,
    count = practices?.length ?? 0,
  }: {
    of?: number;
    person?: string;
    practices?: number[] | null;
    resolved?: boolean;
    count?: number;
  } = {},
): Proof & { job: string } {
  const token = randomBytes(32);
  const job = server.sql(
    database,
    `INSERT INTO identity.job (firm_id, started_by, purpose, all_practices, practice_count, practices_resolved, state)
     VALUES ('${firm(of)}', '${person}', 'sample.run', ${String(practices === null)}, ${String(count)}, ${String(resolved)}, 'queued')
     RETURNING id`,
  );
  for (const which of practices ?? []) {
    server.sql(
      database,
      `INSERT INTO identity.job_practice (firm_id, job_id, practice_id)
       VALUES ('${firm(of)}', '${job}', '${practiceOf(of, which)}')`,
    );
  }
  const [id = ''] = put(server, database, {
    of,
    more: {
      job_id: `'${job}'`,
      lease_until: "now() + interval '1 hour'",
      lease_hash: `'\\x${hashOf(token).toString('hex')}'`,
    },
  });
  return { id, token, job };
}
/** What both say of a step, each in a transaction of its own: it is the same, or this fails. */
async function bothSay(client: Client, { id, token }: Proof): Promise<unknown> {
  const opener = await inTransaction(client, () => openStep(client, { id, token }));
  const cause = await inTransaction(client, () => answerTo(client, causing(id, hashOf(token))));
  assert.equal(cause, opener);
  return cause;
}

test('step cause: it says what the opener says, whatever becomes of the person, the firm, the practices and the job [ADR-014, FR-P2-069, LD-192]', async () => {
  const database = await made();
  await on(database, async (client) => {
    // The rights of the first person and of the one who has every practice.
    server.sql(
      database,
      `INSERT INTO identity.permission_key (name, permission_group) VALUES ('claim.read', 'read'), ('claim.work', 'work');
       INSERT INTO identity.permission (name, allows, permission_group, data_class, grantable, widest_scope, agent, release, state)
       SELECT name, 'invented', permission_group, 'C3', 'yes', 'firm', false, 'r1', 'in_force' FROM identity.permission_key;
       INSERT INTO identity.role_key (code, side) VALUES ('biller', 'firm');
       INSERT INTO identity.role (code, name, version, release, state) VALUES ('biller', 'biller', 1, 'r1', 'in_force');
       INSERT INTO identity.role_permission (role_id, permission_id, scope_mark, second_person)
       SELECT r.id, p.id, 'assigned', false FROM identity.role r, identity.permission p;
       INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state)
       VALUES ('${firm(1)}', '${firm(1)}', 'firm_user', 'biller', 'firm', 'in_force'),
              ('${firm(1)}', '${admin}', 'firm_user', 'biller', 'firm', 'in_force')`,
    );
    const three = leased(database, { practices: [1, 2, 3] });
    const none = leased(database);
    const wide = leased(database, { person: admin, practices: null });
    const named = leased(database, { person: admin, practices: [1, 4] });
    const ofB = leased(database, { of: 2, practices: [1] });
    const watched = [three, none, wide, named, ofB];
    const practiceIs = (which: number, state: string): string =>
      `UPDATE identity.practice SET state = '${state}' WHERE id = '${practiceOf(1, which)}'`;
    const allOfAdmin = (state: string): string =>
      `UPDATE identity.practice_assignment SET state = '${state}',
              ended_at = ${state === 'ended' ? 'clock_timestamp()' : 'NULL'} WHERE account_id = '${admin}'`;
    const [opened, person, rights, closed] = [
      'opened',
      'person_stopped',
      'rights_gone',
      'firm_closed',
    ];
    const everyone = watched.map(() => opened);
    const stoppedPerson = [person, person, opened, opened, opened];
    const lost = [rights, opened, opened, opened, opened];
    const closedFirm = [closed, closed, closed, closed, opened];
    const walk: [string, string[]][] = [
      ['SELECT 1', everyone],
      ...['suspended', 'disabled', 'frozen', 'deactivated'].map((state): [string, string[]] => [
        personIs(state)(1),
        stoppedPerson,
      ]),
      [personIs('active')(1), everyone],
      ...['setup', 'suspended_contract', 'suspended_security', 'leaving'].map(
        (state): [string, string[]] => [firmIs(state)(1), everyone],
      ),
      [firmIs('closed')(1), closedFirm],
      [firmIs('active')(1), everyone],
      ['UPDATE identity.firm SET restricted_administration = true', everyone],
      [practiceIs(2, 'archived'), lost],
      [practiceIs(2, 'deleting'), lost],
      [practiceIs(1, 'archived'), [rights, opened, opened, rights, opened]],
      [`${practiceIs(1, 'setup')}; ${practiceIs(2, 'setup')}`, everyone],
      [assignmentIs('ended', 2)(1), lost],
      [assignmentIs('in_force', 2)(1), everyone],
      // A colleague's assignment gives nothing, and one more of the person takes nothing.
      [
        `INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
         VALUES ('${firm(1)}', '${firm(1)}', false, '${practiceOf(1, 4)}', 'in_force')`,
        everyone,
      ],
      // All of them by name are not "all".
      [
        `${allOfAdmin('ended')};
         INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
         SELECT '${firm(1)}', '${admin}', false, id, 'in_force' FROM identity.practice WHERE firm_id = '${firm(1)}'`,
        [opened, opened, rights, opened, opened],
      ],
      [allOfAdmin('ended'), [opened, opened, rights, rights, opened]],
      // A permission, a grant or a role that is lost is asked where the operation runs.
      [
        `UPDATE identity.permission SET state = 'withdrawn' WHERE name = 'claim.work'`,
        [opened, opened, rights, rights, opened],
      ],
      [
        `UPDATE identity.role_grant SET state = 'ended', ended_at = clock_timestamp()`,
        [opened, opened, rights, rights, opened],
      ],
      [`UPDATE identity.role SET state = 'withdrawn'`, [opened, opened, rights, rights, opened]],
      // Wrong in everything, and put right from the front: each answer comes before the next.
      [
        `${assignmentIs('ended', 1)(1)}; ${personIs('disabled')(1)}; ${firmIs('closed')(1)};
         UPDATE identity.job SET state = 'done', finished_at = now() WHERE id IN ('${three.job}', '${ofB.job}')`,
        ['ended', closed, closed, closed, 'ended'],
      ],
      [
        `UPDATE identity.job SET state = 'running', finished_at = NULL WHERE id = '${three.job}'`,
        [closed, closed, closed, closed, 'ended'],
      ],
      [firmIs('active')(1), [person, person, rights, rights, 'ended']],
      [personIs('active')(1), [rights, opened, rights, rights, 'ended']],
      [assignmentIs('in_force', 1)(1), [opened, opened, rights, rights, 'ended']],
      ...ended.map((state): [string, string[]] => [
        `UPDATE identity.job SET state = '${state}', finished_at = now(),
                end_cause = ${state === 'stopped' ? "'user_gone'" : 'NULL'} WHERE id = '${three.job}'`,
        ['ended', opened, rights, rights, 'ended'],
      ]),
    ];
    for (const [change, expected] of walk) {
      server.sql(database, change);
      const said: unknown[] = [];
      for (const of of watched) said.push(await bothSay(client, of));
      assert.deepEqual(said, expected, change);
    }
    server.sql(
      database,
      `UPDATE identity.practice_assignment SET state = 'in_force', ended_at = NULL WHERE account_id = '${admin}'`,
    );

    // A job whose practices are not known yet, or are not as many as it says, or not the person's.
    for (const wrong of [
      { resolved: false },
      { practices: [1, 2], count: 3 },
      { practices: [1, 2], count: 1 },
      { practices: [], count: 2 },
      { practices: null },
      { of: 2, practices: [1, 4] },
    ]) {
      const of = leased(database, wrong);
      assert.equal(await bothSay(client, of), rights, JSON.stringify(wrong));
    }
    // Neither of these is a user of a firm.
    server.sql(
      database,
      `INSERT INTO identity.account (id, firm_id, kind, state)
       VALUES ('${uuid(21)}', '${firm(1)}', 'client_user', 'active'), ('${uuid(22)}', '${firm(1)}', 'restoration', 'active')`,
    );
    for (const other of [uuid(21), uuid(22)]) {
      assert.equal(await bothSay(client, leased(database, { person: other })), person);
    }
    // What is not committed yet is not there.
    await on(database, async (other) => {
      await other.query('BEGIN');
      await other.query(personIs('suspended')(1));
      assert.equal(await bothSay(client, none), opened);
      await other.query('COMMIT');
      assert.equal(await bothSay(client, none), person);
    });
  });
});

test('step cause, two firms: rows that no reference lets in are of no use, as for the opener [FR-P2-001, SR-P2-014]', async () => {
  const database = await made();
  await on(database, async (client) => {
    // The firm is asked at each table by itself: planted as only a superuser can.
    const planted = (statement: string): void => {
      server.sql(database, `SET session_replication_role = 'replica'; ${statement}`);
    };
    const crossed = leased(database);
    planted(`UPDATE queue.step SET firm_id = '${firm(2)}' WHERE id = '${crossed.id}'`);
    assert.equal(await bothSay(client, crossed), 'gone');
    const foreign = leased(database);
    planted(`UPDATE identity.job SET started_by = '${firm(2)}' WHERE id = '${foreign.job}'`);
    assert.equal(await bothSay(client, foreign), 'gone');
    // And stops nothing: it is the one step whose token is right and which is not judged.
    const before = all(database);
    for (const step of [crossed, foreign]) assert.equal(await stop(client, step), 'gone');
    assert.deepEqual(all(database), before);

    const assigned = (of: number, practice: string | null): string =>
      `INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
       VALUES ('${firm(of)}', '${firm(1)}', ${String(practice === null)}, ${practice === null ? 'NULL' : `'${practice}'`}, 'in_force')`;
    const [byName, all_] = [
      leased(database, { practices: [4] }),
      leased(database, { practices: null }),
    ];
    planted(`${assigned(2, practiceOf(1, 4))}; ${assigned(2, null)}`);
    assert.equal(await bothSay(client, byName), 'rights_gone');
    assert.equal(await bothSay(client, all_), 'rights_gone');
    const second = (job: string): string =>
      `job_id = '${job}' AND practice_id = '${practiceOf(1, 2)}'`;
    const mixed = leased(database, { practices: [1, 2] });
    planted(
      `UPDATE identity.job_practice SET practice_id = '${practiceOf(2, 1)}' WHERE ${second(mixed.job)};
       ${assigned(1, practiceOf(2, 1))}`,
    );
    assert.equal(await bothSay(client, mixed), 'rights_gone');
    const strayed = leased(database, { practices: [1, 2] });
    planted(`UPDATE identity.job_practice SET firm_id = '${firm(2)}' WHERE ${second(strayed.job)}`);
    assert.equal(await bothSay(client, strayed), 'rights_gone');
    const added = leased(database, { practices: [1] });
    planted(
      `INSERT INTO identity.job_practice (firm_id, job_id, practice_id)
       VALUES ('${firm(2)}', '${added.job}', '${practiceOf(2, 1)}')`,
    );
    assert.equal(await bothSay(client, added), 'opened');
  });
});

test('step cause: by the hash of the lease alone, and what it reads it neither writes nor holds [ADR-014, ADR-055]', async () => {
  const database = await made();
  await on(database, async (client) => {
    const [of, other, failed] = [leased(database), leased(database), leased(database)];
    const wide = leased(database, { practices: [1] });
    server.sql(
      database,
      `ALTER TABLE queue.step DROP CONSTRAINT step_failed_without_lease;
       UPDATE queue.step SET state = 'failed', failed_code = 'crashes_used_up', failed_at = now()
        WHERE id = '${failed.id}'`,
    );
    const hash = hashOf(of.token);
    for (const [id, by] of [
      [uuid(999_999), hash],
      [of.id, hashOf(other.token)],
      [of.id, of.token],
      [failed.id, hashOf(failed.token)],
      [of.id, null],
      [null, hash],
    ] as const) {
      assert.equal(await answerTo(client, causing(id, by)), 'gone');
    }
    const before = all(database);
    await inTransaction(client, async () => {
      assert.equal(await answerTo(client, causing(wide.id, hashOf(wide.token))), 'opened');
      const { rows } = await client.query<{ given: string | null; kind: string | null }>(
        'SELECT pg_current_xact_id_if_assigned()::text AS given, platform.scope_kind() AS kind',
      );
      assert.deepEqual(rows, [{ given: null, kind: null }], 'nothing written, no scope opened');
      for (const table of [
        'queue.step',
        ...['job', 'firm', 'account', 'practice', 'practice_assignment', 'job_practice'].map(
          (name) => `identity.${name}`,
        ),
      ]) {
        await connected(server.url(database), (second) =>
          inTransaction(second, async () => {
            const count = Number(server.sql(database, `SELECT count(*) FROM ${table}`));
            assert.ok(count > 0);
            const locks = `SELECT FROM ${table} FOR UPDATE NOWAIT`;
            assert.equal(await attempt(second, locks), count, table);
          }),
        );
      }
      // It is asked where locks are held, and more than once, so it has no rule of being first.
      await client.query('SELECT pg_current_xact_id()');
      assert.equal(await answerTo(client, causing(wide.id, hashOf(wide.token))), 'opened');
      server.sql(database, personGone.change(1));
      assert.equal(await answerTo(client, causing(wide.id, hashOf(wide.token))), 'person_stopped');
    });
    assert.deepEqual(all(database), before);
  });
});

/** Ends by the take the one step of a job, which has crashed as often as it may. */
async function crashed(client: Client, database: string, job: string, of = 1): Promise<string> {
  const [id = ''] = put(server, database, {
    of,
    more: { job_id: `'${job}'`, crashes: '5' },
  });
  assert.deepEqual(await take(client), []);
  assert.deepEqual(stepsLeft(database, `id = '${id}' AND failed_code = 'crashes_used_up'`), [id]);
  return id;
}
/** The steps of a job that failed already, put in as they stand. */
const failedOnes = (database: string, job: string, of = 1, count = 1): string[] =>
  put(server, database, {
    of,
    count,
    more: {
      job_id: `'${job}'`,
      state: "'failed'",
      failed_code: "'crashes_used_up'",
      failed_at: 'now()',
    },
  });

test('job settle: a job whose only step crashed for good fails, by the take or by the sweep [ADR-014, LD-191]', async () => {
  const database = await made();
  await on(database, async (client) => {
    assert.equal(await settle(client), 0);
    await crashed(client, database, firm(1));
    const steps = rowsOf(server, database, 'SELECT * FROM queue.step');
    const before = jobRow(database);
    assert.equal(before.state, 'queued');
    await client.query('BEGIN');
    const from = await moment(client);
    assert.equal(await settle(client), 1);
    const to = await moment(client);
    await client.query('COMMIT');
    const now = jobRow(database);
    assert.deepEqual(now, { ...before, state: 'failed', finished_at: now.finished_at });
    assert.ok(endedBetween(database, firm(1), from, to), 'at the call, and not when it began');
    assert.deepEqual(rowsOf(server, database, 'SELECT * FROM queue.step'), steps, 'no step');
    assert.equal(jobState(database, firm(2)), 'queued', 'one without a failed step');
    assert.equal(await settle(client), 0, 'once');
    assert.deepEqual(jobRow(database), now);

    // Of the other firm and running, and ended by the sweep. No scope is asked.
    put(server, database, { of: 2, more: { crashes: '5' } });
    server.sql(database, `UPDATE identity.job SET state = 'running' WHERE id = '${firm(2)}'`);
    const { rows } = await client.query<{ swept: number }>('SELECT queue.sweep(10) AS swept');
    assert.equal(rows[0]?.swept, 1);
    assert.equal(await settle(client), 1);
    assert.equal(jobState(database, firm(2)), 'failed over');
  });
});

test('job settle: a job that ended, one without a step and one with a step that waits are left [ADR-014, SR-P2-038]', async () => {
  const database = await made();
  await on(database, async (client) => {
    for (const state of ended) failedOnes(database, moreJob(database, 1, state));
    moreJob(database, 1);
    const mixed = moreJob(database, 1);
    failedOnes(database, mixed, 1, 3);
    const more = { job_id: `'${mixed}'` };
    const [first = '', last = ''] = put(server, database, { of: 1, count: 2, more });
    const before = all(database);
    assert.equal(await settle(client), 0);
    assert.deepEqual(all(database), before);

    // What waits runs, under a lease too, and the job fails after the last of it.
    const steps = await take(client);
    assert.deepEqual(
      steps.map(({ id }) => id),
      [first, last],
    );
    for (const step of steps) {
      assert.equal(await settle(client), 0);
      assert.equal(await inStep(client, step, () => answerTo(client, finish(step))), 'finished');
      assert.equal(jobState(database, mixed), 'running');
    }
    assert.equal(await settle(client), 1);
    assert.equal(jobState(database, mixed), 'failed over');
  });
});

test('job settle: with a scope open no job is settled, read or told of, whatever its kind [ADR-014, ADR-002, SR-P2-014, LD-202]', async () => {
  const database = await made();
  for (const party of [1, 2]) {
    put(server, database, {
      of: party,
      more: { state: "'failed'", failed_code: "'crashes_used_up'", failed_at: 'now()' },
    });
  }
  const before = all(database);
  await on(database, async (client) => {
    for (const kind of ['job', 'staff', 'portal', 'operator', 'platform', 'link']) {
      await inTransaction(client, async () => {
        await writeScope(client, kind);
        const start = await readsOf(client);
        await client.query('SAVEPOINT asked');
        await assert.rejects(
          client.query(settling(10)),
          { code: underWay, message: 'jobs are settled where no scope is open' },
          kind,
        );
        await client.query('ROLLBACK TO asked');
        assert.deepEqual(await readsOf(client), start, 'no job was read');
      });
    }
    assert.deepEqual(all(database), before);
    assert.equal(await settle(client), 2, 'the control');
  });
});

test('job settle: beside the end of the last step that waits nobody stops, and the job is never done [ADR-014, ADR-055]', async () => {
  const database = await made();
  await on(database, (client) =>
    on(database, async (other) => {
      const waits = async (): Promise<{ job: string; step: Taken }> => {
        const job = moreJob(database, 1);
        failedOnes(database, job);
        return { job, step: await one(client, database, { more: { job_id: `'${job}'` } }) };
      };
      // The end first and still open: the settling passes the job over, without a wait.
      let { job, step } = await waits();
      await client.query('BEGIN');
      assert.equal(await openStep(client, step), 'opened');
      assert.equal(await answerTo(client, finish(step)), 'finished');
      await other.query("SET lock_timeout = '50ms'");
      assert.equal(await settle(other), 0);
      await other.query("SET lock_timeout = '10s'");
      await client.query('COMMIT');
      assert.equal(jobState(database, job), 'running');
      assert.equal(await settle(other), 1);
      assert.equal(jobState(database, job), 'failed over');

      // The settling first and still open: it has left the job, and the end does not wait.
      ({ job, step } = await waits());
      await other.query('BEGIN');
      assert.equal(await settle(other), 0);
      await client.query("SET lock_timeout = '50ms'");
      assert.equal(await inStep(client, step, () => answerTo(client, finish(step))), 'finished');
      await client.query("SET lock_timeout = '10s'");
      await other.query('COMMIT');
      assert.equal(await settle(other), 1);
      assert.equal(jobState(database, job), 'failed over');

      // Both at once, in many rounds.
      for (let round = 0; round < 15; round += 1) {
        ({ job, step } = await waits());
        const last = step;
        const [answer, count] = await Promise.all([
          inStep(client, last, () => answerTo(client, finish(last))),
          settle(other),
        ]);
        assert.equal(answer, 'finished');
        assert.equal(Number(count) + Number(await settle(other)), 1);
        assert.equal(jobState(database, job), 'failed over');
      }
    }),
  );
});

test('job settle: a job that is being queued into is passed over, and settled when it is time [ADR-014, ADR-055]', async () => {
  const database = await made();
  await on(database, (client) =>
    on(database, async (person) => {
      const job = moreJob(database, 1);
      await crashed(client, database, job);
      const other = moreJob(database, 1);
      await crashed(client, database, other);
      await client.query("SET lock_timeout = '50ms'");
      // Undone: the next call finds it as it was. The one beside it is not kept waiting.
      await queueing(person, job, 1);
      assert.equal(await settle(client), 1);
      assert.equal(jobState(database, other), 'failed over');
      await person.query('ROLLBACK');
      // Kept: its new step runs first.
      await queueing(person, job, 1);
      assert.equal(await settle(client), 0);
      await person.query('COMMIT');
      assert.equal(await settle(client), 0);
      const [step] = await take(client);
      assert.ok(step);
      assert.equal(await inStep(client, step, () => answerTo(client, finish(step))), 'finished');
      // The settling first: the person waits, and finds the job over.
      await client.query('BEGIN');
      assert.equal(await settle(client), 1);
      await person.query('BEGIN');
      await writeScope(person, 'staff');
      const queued = enqueue(person, job, 2);
      await waitingFor(server, database);
      await client.query('COMMIT');
      assert.equal(await queued, 'not_allowed');
      await person.query('COMMIT');
      assert.equal(jobState(database, job), 'failed over');
    }),
  );
});

test('job settle: a step that was queued, or an end, between its look and its lock is seen [ADR-014, ADR-055]', async () => {
  const database = await made();
  // Whoever reads a step as the owner of the queue waits here while a test holds the lock: so
  // the settling stands still after it began to look and before it has a job.
  server.sql(
    database,
    `CREATE FUNCTION platform.pause_for_test() RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER
       SET search_path = pg_catalog, pg_temp AS $$ BEGIN PERFORM pg_advisory_xact_lock_shared(4711); RETURN true; END $$;
     GRANT EXECUTE ON FUNCTION platform.pause_for_test() TO ${queueOwner};
     ALTER POLICY ${queueOwner}_select ON queue.step USING (platform.pause_for_test())`,
  );
  await on(database, (client) =>
    on(database, async (other) => {
      const meanwhile = async (change: string): Promise<unknown> => {
        await other.query('SELECT pg_advisory_lock(4711)');
        const settled = settle(client);
        await waitingFor(server, database);
        await other.query(change);
        await other.query('SELECT pg_advisory_unlock(4711)');
        return await settled;
      };
      const job = moreJob(database, 1);
      failedOnes(database, job);
      const copy = `INSERT INTO queue.step (firm_id, job_id, class, runtime, step_kind, subject_kind, subject_id, step_key,
                                            priority, due_at, crashes, failures, max_crashes, max_failures, state)
                    SELECT firm_id, job_id, class, runtime, step_kind, subject_kind, subject_id, sha256('new'),
                           priority, due_at, 0, 0, max_crashes, max_failures, 'ready'
                      FROM queue.step WHERE job_id = '${job}' LIMIT 1`;
      assert.equal(await meanwhile(copy), 0);
      assert.equal(jobState(database, job), 'queued');
      server.sql(database, `DELETE FROM queue.step WHERE state = 'ready'`);
      assert.equal(
        await meanwhile(
          `UPDATE identity.job SET state = 'stopped', end_cause = 'user_gone', finished_at = now() WHERE id = '${job}'`,
        ),
        0,
      );
      assert.equal(jobState(database, job), 'stopped user_gone over');
      const next = moreJob(database, 1);
      failedOnes(database, next);
      assert.equal(await meanwhile('SELECT 1'), 1, 'the control');
    }),
  );
});

test('job settle: as many as it is told, each by one call alone [ADR-014, ADR-055]', async () => {
  const database = await made();
  const jobs = Array.from({ length: 7 }, () => moreJob(database, 1));
  for (const job of jobs) failedOnes(database, job);
  const failed = (): number =>
    jobs.filter((job) => jobState(database, job) === 'failed over').length;
  await on(database, (client) =>
    on(database, async (other) => {
      for (const n of [null, 0, -1, 1001]) {
        assert.equal(
          await inTransaction(client, () => attempt(client, settling(n))),
          wrongArgument,
          String(n),
        );
      }
      assert.equal(failed(), 0);
      assert.equal(await settle(client, 1), 1);
      assert.equal(failed(), 1);
      // Two at once: the second passes over what the first holds and takes the next ones.
      await client.query('BEGIN');
      assert.equal(await settle(client, 2), 2);
      assert.equal(await settle(other, 3), 3);
      await client.query('ROLLBACK');
      assert.equal(failed(), 4);
      assert.equal(await settle(other, 1000), 3);
      assert.equal(failed(), 7);
    }),
  );
});

test('job stop: a job can be told that its firm closed, and nothing that is not listed [ADR-014, SR-P2-012]', async () => {
  const database = await made();
  await on(database, async (client) => {
    const caused = (cause: string): Promise<string | number> =>
      inTransaction(client, () =>
        attempt(client, {
          text: `UPDATE identity.job SET state = 'stopped', finished_at = now(), end_cause = $1 WHERE id = $2`,
          values: [cause, firm(1)],
        }),
      );
    for (const cause of [
      'user_gone',
      'right_gone',
      'practice_archived',
      'import_reversed',
      'firm_closed',
    ]) {
      assert.equal(await caused(cause), 1, cause);
    }
    for (const cause of ['person_stopped', 'rights_gone', 'ended', 'opened', 'Firm_closed', '']) {
      assert.equal(await caused(cause), wrongRow, cause);
    }
  });
  assert.equal(
    server.sql(
      database,
      `SELECT convalidated FROM pg_constraint WHERE conname = 'job_end_cause' AND conrelid = 'identity.job'::regclass`,
    ),
    't',
  );
});

test('job stop: a job stops, the taker settles, and no other login or owner does either or asks for a cause [ADR-014, ADR-003, SR-P2-014]', async () => {
  const database = await made();
  await on(database, async (client) => {
    const step = await one(client, database);
    server.sql(database, personGone.change(1));
    // The settling first: it is refused in a transaction that has written.
    const calls = [
      settling(1),
      stopping(step.id, step.token),
      causing(step.id, hashOf(step.token)),
    ];
    const answers = async (as: Client): Promise<(string | number)[]> => {
      const given: (string | number)[] = [];
      for (const call of calls) given.push(await attempt(as, call));
      return given;
    };
    const refused = calls.map(() => notPermitted);
    const jobs = ['rcm_job_interactive', 'rcm_job_normal', 'rcm_job_bulk'];
    const expected: Record<string, (string | number)[]> = {
      [queueOwner]: [1, 1, 1],
      [scopeOwner]: [notPermitted, notPermitted, 1],
      rcm_queue: [1, notPermitted, notPermitted],
      ...Object.fromEntries(jobs.map((name) => [name, [notPermitted, 1, notPermitted]])),
    };
    for (const { name } of [...logins, ...owners]) {
      await inTransaction(client, async () => {
        await client.query(`SET LOCAL ROLE ${name}`);
        assert.deepEqual(await answers(client), expected[name] ?? refused, name);
      });
    }
    // The logins themselves, too, and not only a superuser that takes their name.
    for (const { name } of logins) {
      await connected(server.url(database, name), (login) =>
        inTransaction(login, async () => {
          await login.query('SET TRANSACTION READ WRITE');
          assert.deepEqual(await answers(login), expected[name] ?? refused, name);
        }),
      );
    }
  });
  const settings =
    'search_path=pg_catalog, pg_temp; enable_seqscan=off; plan_cache_mode=force_custom_plan';
  assert.equal(
    server.sql(
      database,
      `SELECT p.proname || ': ' || pg_get_function_result(p.oid) || ' ' || p.provolatile::text || ' '
              || p.prosecdef || ' ' || coalesce(p.proacl::text, '') || ' ' || array_to_string(p.proconfig, '; ')
         FROM pg_proc p
        WHERE p.proname IN ('job_settle', 'job_stop', 'step_cause') ORDER BY p.proname`,
    ),
    [
      `job_settle: integer v true {${queueOwner}=X/${queueOwner},rcm_queue=X/${queueOwner}} search_path=pg_catalog, pg_temp; enable_seqscan=off; enable_sort=off; plan_cache_mode=force_custom_plan`,
      `job_stop: text v true {${queueOwner}=X/${queueOwner},rcm_job_interactive=X/${queueOwner},rcm_job_normal=X/${queueOwner},rcm_job_bulk=X/${queueOwner}} ${settings}`,
      // One that may not write, and that the server so refuses a lock too.
      `step_cause: text s true {${scopeOwner}=X/${scopeOwner},${queueOwner}=X/${scopeOwner}} ${settings}`,
    ].join('\n'),
  );
  assert.deepEqual(
    functions
      .filter(({ name }) => /\.(?:job_settle|job_stop|step_cause)$/.test(name))
      .map(({ name, arguments: types, owner, definer, execute }) =>
        [name, ...types, owner, definer, ...execute].join(' '),
      )
      .sort(),
    [
      `platform.step_cause uuid bytea ${scopeOwner} true ${queueOwner}`,
      `queue.job_settle integer ${queueOwner} true rcm_queue`,
      `queue.job_stop uuid bytea ${queueOwner} true rcm_job_interactive rcm_job_normal rcm_job_bulk`,
    ],
  );
});

test('catalogue: a stop, a settling or a cause that is changed, given away or gone is reported [ADR-014, ADR-005]', async () => {
  const database = await madeQueue(server);
  assert.deepEqual(await catalogueDifferences(server.url(database)), []);
  server.sql(
    database,
    `GRANT EXECUTE ON FUNCTION queue.job_stop TO rcm_application;
     GRANT EXECUTE ON FUNCTION platform.step_cause TO rcm_emergency;
     CREATE OR REPLACE FUNCTION platform.step_cause(step uuid, hash bytea) RETURNS text
       LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp RETURN 'person_stopped';
     DROP FUNCTION queue.job_settle`,
  );
  assert.deepEqual(await catalogueDifferences(server.url(database)), [
    'platform.step_cause(uuid,bytea): its definition is not the one in function-bodies.json',
    'platform.step_cause(uuid,bytea): rcm_emergency may execute it, and functions.ts does not say so',
    'queue.job_settle(integer): declared in functions.ts and not in the database',
    'queue.job_stop(uuid,bytea): rcm_application may execute it, and functions.ts does not say so',
  ]);
});

interface Node {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  Filter?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  Plans?: Node[];
}
const nodesOf = (node: Node): Node[] => [node, ...(node.Plans ?? []).flatMap(nodesOf)];
/** Every read of a table that the work makes, inside functions too. */
async function readsIn(client: Client, work: () => Promise<void>): Promise<Node[]> {
  const plans: Node[] = [];
  const hear = ({ message = '' }: { message?: string | undefined }): void => {
    if (message.includes('plan:')) {
      plans.push((JSON.parse(message.slice(message.indexOf('{'))) as { Plan: Node }).Plan);
    }
  };
  client.on('notice', hear);
  await client.query(`LOAD 'auto_explain'; SET auto_explain.log_min_duration = 0;
                      SET auto_explain.log_analyze = on; SET auto_explain.log_format = json;
                      SET auto_explain.log_nested_statements = on; SET client_min_messages = log`);
  await work();
  await client.query('SET client_min_messages = warning; SET auto_explain.log_min_duration = -1');
  client.off('notice', hear);
  return plans
    .flatMap(nodesOf)
    .filter((node) => node['Relation Name'] !== undefined && node['Node Type'].includes('Scan'));
}
const isIndexed = /^(?:Index (?:Only )?Scan|Bitmap Heap Scan)$/;
/** How many rows of the table a node has looked at in all. */
const looked = (node: Node): number =>
  (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0)) * node['Actual Loops'];

test('job stop: a job with 10,000 steps that wait goes as a whole, and no step of another is read [ADR-014, NFR-PERF]', async (t) => {
  for (const known of ['as it is', 'empty'] as const) {
    const database = await made();
    await on(database, async (client) => {
      // What the server knows is of a moment before: here of the empty table, with the plans
      // that a session made then.
      if (known === 'empty') {
        await client.query('ANALYZE queue.step; ANALYZE identity.job');
        for (let round = 0; round < 8; round += 1) {
          assert.equal(await stop(client, { id: uuid(1), token: Buffer.alloc(32) }), 'gone');
          assert.equal(await answerTo(client, causing(uuid(1), Buffer.alloc(32))), 'gone');
        }
      }
      const [, step] = await taken(client, database, 2);
      assert.ok(step);
      const other = moreJob(database, 1);
      for (const job of [firm(1), other]) {
        put(server, database, {
          of: 1,
          count: 10_000,
          more: { job_id: `'${job}'`, due_at: "now() + interval '1 day'" },
        });
      }
      server.sql(
        database,
        `INSERT INTO identity.job (firm_id, started_by, purpose, all_practices, practice_count, practices_resolved, state)
         SELECT '${firm(1)}', '${firm(1)}', 'sample.run', false, 0, true, 'queued' FROM generate_series(1, 2000);
         ${personGone.change(1)};
         ${known === 'as it is' ? 'ANALYZE' : 'SELECT 1'}`,
      );
      const read = await readsIn(client, () =>
        inTransaction(client, async () => {
          assert.equal(await stop(client, step), 'stopped');
        }),
      );
      // The other reads are those of the opener: of the person, the firm and the practices.
      const ofQueue = read.filter((node) => ['step', 'job'].includes(node['Relation Name'] ?? ''));
      assert.ok(ofQueue.length > 5);
      for (const node of ofQueue) {
        const what = `${known} ${JSON.stringify(node)}`;
        assert.match(node['Node Type'], isIndexed, what);
        // Two were taken and 10,000 wait. Any other read is of the one step or of its job.
        const isOfAll =
          node['Relation Name'] === 'step' && !(node.Filter?.includes('lease_hash') ?? false);
        assert.ok(looked(node) <= (isOfAll ? 10_002 : 1), what);
      }

      const started = performance.now();
      assert.equal(await stop(client, step), 'stopped');
      t.diagnostic(`${known}: 10,001 others in ${(performance.now() - started).toFixed(0)} ms`);
      assert.equal(stepsLeft(database, `job_id <> '${other}'`).length, 0);
      assert.equal(stepsLeft(database).length, 10_000);
    });
  }
});

test('job settle: among 100,000 steps that wait and 1,000 open jobs it reads what it settles [ADR-014, NFR-PERF]', async (t) => {
  for (const known of ['as it is', 'empty', 'one large job'] as const) {
    const database = await made();
    await on(database, async (client) => {
      if (known === 'empty') {
        await client.query('ANALYZE queue.step; ANALYZE identity.job');
        for (let round = 0; round < 8; round += 1) assert.equal(await settle(client), 0);
      }
      // What the server knows is of a moment before, here too: of the empty tables, or of the
      // time when one job had all the steps.
      // Open jobs without a failed step, of which one has very many that wait; and jobs that
      // failed before, whose steps stay for a time.
      const large = moreJob(database, 1);
      const jobs = (count: number, state: string): string =>
        `INSERT INTO identity.job (firm_id, started_by, purpose, all_practices, practice_count, practices_resolved, state, finished_at)
         SELECT '${firm(1)}', '${firm(1)}', 'sample.run', false, 0, true, '${state}', ${state === 'failed' ? 'now()' : 'NULL'}
           FROM generate_series(1, ${String(count)}) RETURNING id, state`;
      const stepsOf = (from: string, count: number, state: string): string =>
        `INSERT INTO queue.step (firm_id, job_id, class, runtime, step_kind, subject_kind, subject_id, step_key,
                                 priority, due_at, crashes, failures, max_crashes, max_failures, state, failed_code, failed_at)
         SELECT '${firm(1)}', j.id, 'bulk', 'node', 'sample.kind', 'sample', uuidv7(), sha256(uuid_send(gen_random_uuid())),
                5, now(), 0, 0, 5, 3, '${state}', ${state === 'failed' ? "'crashes_used_up', now()" : 'NULL, NULL'}
           FROM ${from} AS j, generate_series(1, ${String(count)})`;
      server.sql(
        database,
        `${stepsOf(`(SELECT '${large}'::uuid AS id)`, 90_000, 'ready')};
         ${known === 'one large job' ? 'ANALYZE' : 'SELECT 1'};
         WITH made AS (${jobs(1000, 'running')}) ${stepsOf('made', 10, 'ready')};
         WITH made AS (${jobs(20_000, 'failed')}) ${stepsOf('made', 1, 'failed')};
         ${known === 'as it is' ? 'ANALYZE' : 'SELECT 1'}`,
      );
      const open = 1003;
      const timed = async (what: string, expected: number): Promise<void> => {
        const started = performance.now();
        assert.equal(await settle(client, 100), expected);
        t.diagnostic(`${known}: ${what} in ${(performance.now() - started).toFixed(1)} ms`);
      };
      const watched = async (expected: number, jobsRead: number): Promise<void> => {
        const read = await readsIn(client, () =>
          inTransaction(client, async () => {
            assert.equal(await settle(client, 100), expected);
          }),
        );
        assert.ok(read.length > 2);
        for (const node of read) {
          const what = `${known} ${JSON.stringify(node)}`;
          assert.match(node['Node Type'], isIndexed, what);
          assert.ok(looked(node) <= jobsRead, what);
          // Of the steps of a job one look says whether there is one.
          if (node['Relation Name'] === 'step') {
            assert.ok(looked(node) <= node['Actual Loops'], what);
          }
        }
        const names = new Set(read.map((node) => node['Index Name']));
        for (const index of ['job_under_way', 'step_failed']) assert.ok(names.has(index), index);
      };
      await watched(0, open);
      await timed('nothing', 0);
      server.sql(
        database,
        `WITH made AS (${jobs(150, 'running')}) ${stepsOf('made', 1, 'failed')};
         ${known === 'as it is' ? 'ANALYZE' : 'SELECT 1'}`,
      );
      await watched(100, open + 150);
      await timed('100 jobs', 100);
      await timed('the other 50', 50);
    });
  }
});
