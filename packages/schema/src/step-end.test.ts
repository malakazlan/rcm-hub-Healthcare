import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { startServer } from '@rcm/test-db';
import type { Client } from 'pg';
import { catalogueDifferences } from './check-catalogue.ts';
import { functions } from './functions.ts';
import { logins, owners } from './roles.ts';
import { attempt, connected, inTransaction } from './test-support/client.ts';
import {
  extend,
  firm,
  madeQueue,
  oneMoreJob,
  openStep,
  put,
  queueOwner,
  take,
  uuid,
  type Taken,
} from './test-support/queue.ts';

const server = startServer();
after(() => {
  server.stop();
});

const notPermitted = '42501';
const wrongArgument = '22023';
const underWay = '25001';
const notInTime = '55P03';

type Proof = Pick<Taken, 'id' | 'token'>;

/** A database whose jobs have their practices known, so that their steps can be opened. */
async function made(firms?: number): Promise<string> {
  const database = await madeQueue(server, firms);
  server.sql(database, 'UPDATE identity.job SET practices_resolved = true');
  return database;
}
/** Work as a superuser: each function runs with the rights of its owner all the same. */
const on = <T>(database: string, work: (client: Client) => Promise<T>): Promise<T> =>
  connected(server.url(database), async (client) => {
    await client.query("SET lock_timeout = '10s'");
    return await work(client);
  });
/** One transaction of a step, which opens its scope first and is kept. */
async function inStep<T>(client: Client, step: Proof, work: () => Promise<T>): Promise<T> {
  await client.query('BEGIN');
  assert.equal(await openStep(client, step), 'opened');
  const given = await work();
  await client.query('COMMIT');
  return given;
}

const finishing = (id: string | null, token: Buffer | null) => ({
  text: 'SELECT queue.step_finish($1, $2) AS answer',
  values: [id, token] as unknown[],
});
const retrying = (
  id: string | null,
  token: Buffer | null,
  wait: number | null = 0,
  counted: boolean | null = true,
) => ({
  text: 'SELECT queue.step_retry($1, $2, $3, $4) AS answer',
  values: [id, token, wait, counted] as unknown[],
});
const failing = (id: string | null, token: Buffer | null) => ({
  text: 'SELECT queue.step_fail($1, $2) AS answer',
  values: [id, token] as unknown[],
});
const three = { finish: finishing, retry: retrying, fail: failing };
const ends = Object.entries(three);
const said = async (client: Client, call: ReturnType<typeof finishing>): Promise<string> =>
  (await client.query<{ answer: string }>(call)).rows[0]?.answer ?? '';
const finish = (client: Client, { id, token }: Proof) => said(client, finishing(id, token));
const retry = (client: Client, { id, token }: Proof, wait = 0, counted = true) =>
  said(client, retrying(id, token, wait, counted));
const fail = (client: Client, { id, token }: Proof) => said(client, failing(id, token));

/** So many steps of a firm, taken. */
async function taken(
  client: Client,
  database: string,
  count: number,
  more: Record<string, string> = {},
  of = 1,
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
  more: Record<string, string> = {},
  of = 1,
): Promise<Taken> {
  const [step] = await taken(client, database, 1, more, of);
  assert.ok(step);
  return step;
}

type Row = Record<string, unknown>;
const rows = (database: string, text: string): Row[] =>
  JSON.parse(
    server.sql(database, `SELECT coalesce(jsonb_agg(r), '[]') FROM (${text}) AS r`),
  ) as Row[];
const stepOf = (database: string, id: string): Row | undefined =>
  rows(database, `SELECT * FROM queue.step WHERE id = '${id}'`)[0];
const jobOf = (database: string, id = firm(1)): string =>
  server.sql(
    database,
    `SELECT state || CASE WHEN finished_at IS NULL THEN '' ELSE ' and over' END FROM identity.job WHERE id = '${id}'`,
  );
/** Every row that an end could change, to say that nothing did. */
const all = (database: string, where = 'true'): Row[] =>
  rows(
    database,
    ['queue.step', 'queue.platform_step', 'identity.job']
      .map((table) => `SELECT to_jsonb(t) AS row FROM ${table} AS t WHERE ${where}`)
      .join(' UNION ALL ') + ' ORDER BY 1',
  );
const moment = async (client: Client): Promise<string> =>
  (await client.query<{ at: string }>('SELECT clock_timestamp()::text AS at')).rows[0]?.at ?? '';
/** Whether a column of a row is an instant between two others, so many seconds later. */
const isBetween = (
  database: string,
  what: { table: string; id: string; column: string },
  [from, to]: [string, string],
  later = 0,
): boolean =>
  server.sql(
    database,
    `SELECT ${what.column} BETWEEN '${from}'::timestamptz + interval '${String(later)} seconds'
                              AND '${to}'::timestamptz + interval '${String(later)} seconds'
       FROM ${what.table} WHERE id = '${what.id}'`,
  ) === 't';

/** Until so many sessions of the database wait for another transaction. */
async function waiting(database: string, count = 1): Promise<void> {
  await connected(server.url('postgres'), async (client) => {
    const started = Date.now();
    for (;;) {
      const { rows: found } = await client.query<{ count: number }>(
        `SELECT count(*)::integer AS count FROM pg_stat_activity
          WHERE datname = $1 AND wait_event_type = 'Lock'`,
        [database],
      );
      if (found[0]?.count === count) return;
      assert.ok(Date.now() - started < 8000, 'nobody waits for the lock');
      await pause(10);
    }
  });
}
/** Whether a row can be locked now by somebody else. */
const isFree = (database: string, table: string, id: string): Promise<boolean> =>
  connected(server.url(database), (client) =>
    inTransaction(
      client,
      async () =>
        (await attempt(
          client,
          `SELECT FROM ${table} WHERE id = '${id}' FOR NO KEY UPDATE NOWAIT`,
        )) === 1,
    ),
  );
/** A scope that no opener derived, as a superuser alone can write it. */
const writeScope = (client: Client, kind: string, of = 1) =>
  client.query(
    `SELECT platform.scope_write('${firm(of)}', '${firm(of)}', '${kind}', 'person', false, '{}', '{}', '{}', 'sample.run')`,
  );
const enqueue = async (client: Client, job: string, subject: number): Promise<string> =>
  (
    await client.query<{ answer: string }>(
      `SELECT queue.enqueue($1, 'sample.kind', 'sample', $2, '2026-01-01 00:00:00+00', 5::smallint) AS answer`,
      [job, uuid(subject)],
    )
  ).rows[0]?.answer ?? '';

const waits = { lease_until: null, lease_hash: null, crashes: 0 };
/** A step that has failed holds no lease, and its kind no more. */
const over = {
  state: 'failed',
  lease_until: null,
  lease_hash: null,
  waits_kind: null,
  waits_of: null,
  waits_from: null,
};

test('step end: a finished step is gone, and the last one of its job ends the job [ADR-014, FR-P2-067]', async () => {
  const database = await made();
  await on(database, async (client) => {
    const [first, last] = await taken(client, database, 2);
    assert.ok(first && last);
    await inStep(client, first, async () => {
      assert.equal(await finish(client, first), 'finished');
    });
    assert.equal(stepOf(database, first.id), undefined);
    // The first end of the job's steps: it runs, and no more is written of it.
    assert.equal(jobOf(database), 'running');
    // Its token is good for nothing any more.
    assert.deepEqual(await extend(client, [first]), [{ id: first.id, answer: 'gone' }]);
    assert.equal(await openStep(client, first), 'gone');
    let [from, to] = ['', ''];
    await inStep(client, last, async () => {
      assert.equal(await finish(client, first), 'gone');
      from = await moment(client);
      assert.equal(await finish(client, last), 'job_done');
      to = await moment(client);
    });
    assert.deepEqual(rows(database, 'SELECT id FROM queue.step'), []);
    assert.equal(jobOf(database), 'done and over');
    assert.ok(
      isBetween(database, { table: 'identity.job', id: firm(1), column: 'finished_at' }, [
        from,
        to,
      ]),
      'the job ended at the call, and not when its transaction began',
    );
    assert.equal(await openStep(client, last), 'gone');
    assert.deepEqual(await extend(client, [last]), [{ id: last.id, answer: 'gone' }]);
    assert.equal(jobOf(database, firm(2)), 'queued', 'the job of the other firm is as it was');
  });
});

test('step end: a job whose only step finishes is done without having run [ADR-014]', async () => {
  const database = await made();
  await on(database, async (client) => {
    // Steps of other jobs, of the same firm and of another, are none of this one.
    put(server, database, {
      of: 1,
      more: { job_id: `'${oneMoreJob(server, database, 1)}'`, class: "'normal'" },
    });
    put(server, database, { of: 2, more: { class: "'normal'" } });
    const step = await one(client, database);
    assert.equal(await inStep(client, step, () => finish(client, step)), 'job_done');
    assert.equal(jobOf(database), 'done and over');
    assert.equal(rows(database, 'SELECT id FROM queue.step').length, 2);
  });
});

test('step end: any step that is left keeps its job from being done, one that failed too [ADR-014]', async () => {
  const database = await made(3);
  const left: Record<string, string>[] = [
    { due_at: "now() + interval '1 day'" },
    { state: "'failed'", failed_code: "'crashes_used_up'", failed_at: 'now()' },
    {
      due_at: "now() + interval '1 day'",
      lease_until: "now() + interval '1 hour'",
      lease_hash: "sha256('invented')",
    },
  ];
  await on(database, async (client) => {
    for (const [at, more] of left.entries()) {
      put(server, database, { of: at + 1, more });
      const step = await one(client, database, {}, at + 1);
      assert.equal(await inStep(client, step, () => finish(client, step)), 'finished');
      assert.equal(jobOf(database, firm(at + 1)), 'running');
    }
  });
});

test('step end: of two last steps that finish together one ends the job, in both orders [ADR-014, ADR-055]', async () => {
  const database = await made(3);
  await on(database, (a) =>
    on(database, async (b) => {
      for (const [of, [early, late]] of [
        [1, [a, b]],
        [2, [b, a]],
      ] as const) {
        const [first, second] = await taken(early, database, 2, {}, of);
        assert.ok(first && second);
        const [byEarly, byLate] = of === 1 ? [first, second] : [second, first];
        await early.query('BEGIN');
        await late.query('BEGIN');
        assert.equal(await openStep(early, byEarly), 'opened');
        assert.equal(await openStep(late, byLate), 'opened');
        assert.equal(await finish(early, byEarly), 'finished');
        const end = finish(late, byLate);
        await waiting(database);
        await early.query('COMMIT');
        assert.equal(await end, 'job_done');
        await late.query('COMMIT');
        assert.equal(jobOf(database, firm(of)), 'done and over');
        assert.deepEqual(
          rows(database, `SELECT id FROM queue.step WHERE firm_id = '${firm(of)}'`),
          [],
        );
      }

      // The one that came first is undone: its step is still there and the job is not over.
      const [first, second] = await taken(a, database, 2, {}, 3);
      assert.ok(first && second);
      await a.query('BEGIN');
      await b.query('BEGIN');
      assert.equal(await openStep(a, first), 'opened');
      assert.equal(await openStep(b, second), 'opened');
      assert.equal(await finish(a, first), 'finished');
      const end = finish(b, second);
      await waiting(database);
      await a.query('ROLLBACK');
      assert.equal(await end, 'finished');
      await b.query('COMMIT');
      assert.equal(jobOf(database, firm(3)), 'running');
      assert.equal(await inStep(a, first, () => finish(a, first)), 'job_done');
    }),
  );
});

test('step end: many steps of one job that finish at once end it once, in many rounds [ADR-014, ADR-055]', async () => {
  const database = await made();
  await on(database, (a) =>
    on(database, (b) =>
      on(database, (c) =>
        on(database, async (d) => {
          const workers = [a, b, c, d];
          const jobs = Array.from({ length: 15 }, () => oneMoreJob(server, database, 1));
          for (const job of jobs) {
            const steps = await taken(a, database, 4, { job_id: `'${job}'` });
            const answers = await Promise.all(
              workers.map((client, at) => {
                const step = steps[at];
                assert.ok(step);
                return inStep(client, step, () => finish(client, step));
              }),
            );
            assert.deepEqual(answers.sort(), ['finished', 'finished', 'finished', 'job_done']);
          }
          assert.deepEqual(rows(database, 'SELECT id FROM queue.step'), []);
          assert.deepEqual(
            rows(
              database,
              `SELECT state, count(*) FROM identity.job GROUP BY state ORDER BY state`,
            ),
            [
              { state: 'done', count: 15 },
              { state: 'queued', count: 2 },
            ],
          );
        }),
      ),
    ),
  );
});

test('step end: a step that goes back waits as long as it is told, and is taken again with another token [ADR-014, NFR-RES-05]', async () => {
  const database = await made();
  await on(database, async (client) => {
    for (const wait of [0, 1, 86_400]) {
      for (const counted of [true, false]) {
        const job = oneMoreJob(server, database, 1);
        const step = await one(client, database, {
          job_id: `'${job}'`,
          crashes: '2',
          failures: '1',
        });
        const before = stepOf(database, step.id);
        assert.equal(before?.crashes, 3);
        await client.query('BEGIN');
        assert.equal(await openStep(client, step), 'opened');
        // The wait is from the call, however long the transaction was before it.
        await client.query('SELECT pg_sleep(0.05)');
        const from = await moment(client);
        assert.equal(await retry(client, step, wait, counted), 'waits');
        const to = await moment(client);
        await client.query('COMMIT');
        const now = stepOf(database, step.id);
        assert.deepEqual(now, {
          ...before,
          ...waits,
          // A failure of its own ends the count of the crashes; any other takes back this take.
          crashes: counted ? 0 : 2,
          failures: counted ? 2 : 1,
          due_at: now?.due_at,
        });
        assert.ok(
          isBetween(
            database,
            { table: 'queue.step', id: step.id, column: 'due_at' },
            [from, to],
            wait,
          ),
        );
        assert.equal(jobOf(database, job), 'running');
        // The old token is nobody's.
        assert.equal(await openStep(client, step), 'gone');
        assert.deepEqual(await extend(client, [step]), [{ id: step.id, answer: 'gone' }]);

        // Asked of the long wait alone, which no slow machine reaches; and nobody waits here:
        // the day is taken off.
        if (wait === 86_400) assert.deepEqual(await take(client), []);
        if (wait > 0) {
          server.sql(database, "UPDATE queue.step SET due_at = due_at - interval '1 day'");
        }
        const [again] = await take(client);
        assert.ok(again);
        assert.equal(again.id, step.id);
        assert.notDeepEqual(again.token, step.token);
        assert.equal(stepOf(database, step.id)?.crashes, counted ? 1 : 3);
        await inStep(client, again, async () => {
          assert.equal(await finish(client, step), 'gone');
          assert.equal(await finish(client, again), 'job_done');
        });
      }
    }
  });
});

test('step end: a retry that is not counted takes back its own take, and no crash [ADR-014, NFR-RES-06]', async () => {
  const database = await made();
  await on(database, async (client) => {
    const [id] = put(server, database, { of: 1 });
    const crashes = (): unknown => stepOf(database, String(id))?.crashes;
    const again = async (): Promise<Taken> => {
      const [step] = await take(client);
      assert.ok(step);
      assert.equal(step.id, id);
      return step;
    };
    const dies = async (): Promise<void> => {
      await again();
      server.sql(database, "UPDATE queue.step SET lease_until = now() - interval '1 second'");
    };
    const goesBack = async (): Promise<void> => {
      const step = await again();
      assert.equal(await inStep(client, step, () => retry(client, step, 0, false)), 'waits');
    };
    // Its worker dies four times of the five that are allowed, whatever comes between them.
    for (let crash = 1; crash <= 4; crash += 1) {
      await dies();
      for (let round = 0; round < 3; round += 1) await goesBack();
      assert.equal(crashes(), crash);
    }
    await dies();
    assert.deepEqual(await take(client), []);
    assert.equal(stepOf(database, String(id))?.failed_code, 'crashes_used_up');

    // One that only goes back, and never crashes, does so for ever: with one crash allowed.
    const patient = await one(client, database, {
      job_id: `'${oneMoreJob(server, database, 1)}'`,
      max_crashes: '1',
    });
    let step = patient;
    for (let round = 0; round < 10; round += 1) {
      assert.equal(await inStep(client, step, () => retry(client, step, 0, false)), 'waits');
      assert.equal(stepOf(database, patient.id)?.crashes, 0);
      const [next] = await take(client);
      assert.ok(next);
      step = next;
    }
    // Below none there is nothing to take back.
    server.sql(database, `UPDATE queue.step SET crashes = 0 WHERE id = '${patient.id}'`);
    assert.equal(await inStep(client, step, () => retry(client, step, 0, false)), 'waits');
    assert.equal(stepOf(database, patient.id)?.crashes, 0);
  });
});

test('step end: the last failure that is allowed is told and changes nothing [ADR-014]', async () => {
  const database = await made();
  await on(database, async (client) => {
    for (const [failures, most] of [
      [2, 3],
      [0, 1],
      // Not to be there, and used up all the same.
      [3, 3],
      [19, 20],
    ] as const) {
      const job = oneMoreJob(server, database, 1);
      const counts = { failures: String(failures), max_failures: String(most) };
      const step = await one(client, database, { job_id: `'${job}'`, ...counts });
      const before = all(database);
      await inStep(client, step, async () => {
        assert.equal(await retry(client, step, 60), 'used_up');
      });
      assert.deepEqual(all(database), before);
      // Without a count it goes back, as often as its caller lets it.
      await inStep(client, step, async () => {
        assert.equal(await retry(client, step, 0, false), 'waits');
      });
      assert.equal(stepOf(database, step.id)?.failures, failures);
      const [again] = await take(client);
      assert.ok(again);
      // The handler of the failure and the end of the step are of one transaction.
      await inStep(client, again, async () => {
        assert.equal(await retry(client, again), 'used_up');
        assert.equal(await fail(client, again), 'failed');
      });
      assert.equal(jobOf(database, job), 'failed and over');
      assert.equal(stepOf(database, step.id)?.failures, most);
    }
    // One before the last is counted, and is none too many.
    const step = await one(client, database, { failures: '1' });
    await inStep(client, step, async () => {
      assert.equal(await retry(client, step), 'waits');
    });
    assert.equal(stepOf(database, step.id)?.failures, 2);
  });
});

test('step end: a step that fails for good ends its job and what waits in it [ADR-014, SR-P2-038]', async () => {
  const database = await made();
  await on(database, async (client) => {
    const other = oneMoreJob(server, database, 1);
    const [step, leased, held] = await taken(client, database, 3, { failures: '1' });
    assert.ok(step && leased && held);
    const [waiting1 = '', waiting2 = ''] = put(server, database, {
      of: 1,
      count: 2,
      more: { due_at: "now() + interval '1 day'", failures: '1', crashes: '2' },
    });
    const [earlier = ''] = put(server, database, {
      of: 1,
      more: {
        state: "'failed'",
        failed_code: "'crashes_used_up'",
        failed_at: "'2026-01-01'",
        crashes: '5',
      },
    });
    const [ofOther = ''] = put(server, database, { of: 1, more: { job_id: `'${other}'` } });
    const [ofB = ''] = put(server, database, { of: 2 });
    const kept = [earlier, ofOther, ofB, held.id];
    const before = new Map(
      [...kept, step.id, leased.id, waiting1, waiting2].map((id) => [id, stepOf(database, id)]),
    );
    await on(database, async (runs) => {
      await runs.query('BEGIN');
      assert.equal(await openStep(runs, held), 'opened');
      let [from, to] = ['', ''];
      await inStep(client, step, async () => {
        from = await moment(client);
        assert.equal(await fail(client, step), 'failed');
        to = await moment(client);
      });
      const at = stepOf(database, step.id)?.failed_at;
      assert.ok(at);
      assert.deepEqual(stepOf(database, step.id), {
        ...before.get(step.id),
        ...over,
        crashes: 0,
        failures: 3,
        failed_code: 'failures_used_up',
        failed_at: at,
      });
      // Those that waited, one under a lease that no transaction holds among them.
      for (const id of [leased.id, waiting1, waiting2]) {
        assert.deepEqual(stepOf(database, id), {
          ...before.get(id),
          ...over,
          failed_code: 'job_ended',
          failed_at: at,
        });
      }
      for (const id of kept) assert.deepEqual(stepOf(database, id), before.get(id));
      assert.equal(jobOf(database), 'failed and over');
      assert.ok(
        isBetween(database, { table: 'identity.job', id: firm(1), column: 'finished_at' }, [
          from,
          to,
        ]),
      );
      assert.equal(jobOf(database, other), 'queued');
      assert.equal(jobOf(database, firm(2)), 'queued');
      await runs.query('COMMIT');
      // The one that ran finds its job over, at its extension and at its next transaction.
      assert.deepEqual(await extend(runs, [held]), [{ id: held.id, answer: 'ended' }]);
      assert.equal(await openStep(runs, held), 'ended');
    });
    assert.equal(await openStep(client, step), 'gone');
    assert.deepEqual(await extend(client, [step, leased]), [
      { id: step.id, answer: 'gone' },
      { id: leased.id, answer: 'gone' },
    ]);
    // Nothing of the job is handed out any more, however late it is.
    server.sql(database, "UPDATE queue.step SET due_at = now() - interval '1 day'");
    assert.deepEqual((await take(client)).map(({ id }) => id).sort(), [ofOther, ofB].sort());
  });
});

test('step end: two steps of one job that fail together, or one beside one that finishes, stop nobody [ADR-014, ADR-055]', async () => {
  const database = await made(3);
  await on(database, (a) =>
    on(database, async (b) => {
      for (const [of, otherEnd, answer] of [
        [1, fail, 'failed'],
        [2, finish, 'finished'],
        [3, retry, 'waits'],
      ] as const) {
        const [first, second] = await taken(a, database, 2, {}, of);
        assert.ok(first && second);
        await a.query('BEGIN');
        await b.query('BEGIN');
        assert.equal(await openStep(a, first), 'opened');
        assert.equal(await openStep(b, second), 'opened');
        assert.equal(await fail(a, first), 'failed');
        const end = otherEnd(b, second);
        await waiting(database);
        await a.query('COMMIT');
        assert.equal(await end, answer);
        await b.query('COMMIT');
        assert.equal(jobOf(database, firm(of)), 'failed and over');
        assert.equal(stepOf(database, first.id)?.failed_code, 'failures_used_up');
        assert.equal(
          stepOf(database, second.id)?.failed_code,
          { failed: 'failures_used_up', finished: undefined, waits: null }[answer],
        );
      }
    }),
  );
});

test('step end: a step that fails for good waits for another end of its job, and ends the job after it [ADR-014, ADR-055]', async () => {
  const database = await made();
  await on(database, (a) =>
    on(database, async (b) => {
      for (const [of, firstEnd, answer] of [
        [1, finish, 'finished'],
        [2, retry, 'waits'],
      ] as const) {
        const [first, second] = await taken(a, database, 2, {}, of);
        assert.ok(first && second);
        await a.query('BEGIN');
        await b.query('BEGIN');
        assert.equal(await openStep(a, first), 'opened');
        assert.equal(await openStep(b, second), 'opened');
        assert.equal(await firstEnd(a, first), answer);
        const end = fail(b, second);
        await waiting(database);
        await a.query('COMMIT');
        assert.equal(await end, 'failed');
        await b.query('COMMIT');
        assert.equal(jobOf(database, firm(of)), 'failed and over');
        assert.equal(stepOf(database, second.id)?.failed_code, 'failures_used_up');
        // The one that went back was held while the other looked: it waits on, for nothing.
        assert.equal(stepOf(database, first.id)?.state, answer === 'waits' ? 'ready' : undefined);
      }
      const [left] = await take(a);
      assert.ok(left);
      assert.equal(await openStep(a, left), 'ended');
    }),
  );
});

test('step end: a job that ended meanwhile stays as it ended, whatever its last step says [ADR-014, SR-P2-038]', async () => {
  const database = await made();
  await on(database, async (client) => {
    for (const state of ['done', 'failed', 'stopped']) {
      for (const [end, answer] of [
        [finish, 'finished'],
        [retry, 'waits'],
        [fail, 'failed'],
      ] as const) {
        const job = oneMoreJob(server, database, 1);
        const step = await one(client, database, { job_id: `'${job}'` });
        const ended = (): Row[] => rows(database, `SELECT * FROM identity.job WHERE id = '${job}'`);
        await inStep(client, step, async () => {
          server.sql(
            database,
            `UPDATE identity.job SET state = '${state}', finished_at = '2026-01-01',
                    end_cause = ${state === 'stopped' ? "'user_gone'" : 'NULL'} WHERE id = '${job}'`,
          );
          const before = ended();
          assert.equal(await end(client, step), answer);
          assert.deepEqual(ended(), before);
        });
        assert.equal(jobOf(database, job), `${state} and over`);
        if (answer === 'waits') {
          const [again] = await take(client);
          assert.ok(again);
          assert.equal(await openStep(client, again), 'ended');
          server.sql(database, `DELETE FROM queue.step WHERE id = '${again.id}'`);
        }
      }
    }
  });
});

/** How often the transaction has read each table and index that a step or a job stands on. */
async function reads(client: Client): Promise<Record<string, number>> {
  const { rows: found } = await client.query<{ name: string; count: number }>(
    `SELECT c.relname AS name, pg_stat_get_xact_numscans(c.oid)::integer AS count
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname IN ('queue', 'identity') AND c.relkind IN ('r', 'i')
        AND pg_stat_get_xact_numscans(c.oid) > 0`,
  );
  return Object.fromEntries(found.map(({ name, count }) => [name, count]));
}

test('step end: whoever does not hold the token is told "gone", with the same reads, and changes nothing [ADR-014, SR-P2-014]', async () => {
  const database = await made();
  await on(database, async (client) => {
    const [own, of, other, planted] = await taken(client, database, 4);
    assert.ok(own && of && other && planted);
    const failed = await one(client, database);
    const short = of.token.subarray(0, 31);
    const run = put(server, database, {
      of: 1,
      platform: true,
      more: {
        lease_until: "now() + interval '1 hour'",
        lease_hash: `sha256('\\x${of.token.toString('hex')}')`,
      },
    })[0];
    server.sql(
      database,
      `UPDATE queue.step SET lease_hash = sha256('\\x${short.toString('hex')}') WHERE id = '${planted.id}';
       -- A step that has failed holds no lease. That its state is asked too shows without the rule.
       ALTER TABLE queue.step DROP CONSTRAINT step_failed_without_lease;
       UPDATE queue.step SET state = 'failed', failed_code = 'crashes_used_up', failed_at = now()
        WHERE id = '${failed.id}'`,
    );
    put(server, database, { of: 1, count: 2000, more: { class: "'normal'" } });
    server.sql(database, 'ANALYZE queue.step');
    const before = all(database);
    for (const [name, call] of ends) {
      await inStep(client, own, async () => {
        for (const [what, id, token] of [
          ['a step that is not there', uuid(999_999), of.token],
          ['a wrong token', of.id, createHash('sha256').update('invented').digest()],
          ['the token of another step', of.id, other.token],
          ['31 bytes', of.id, short],
          ['33 bytes', of.id, Buffer.concat([of.token, Buffer.from([0])])],
          ['nothing', of.id, Buffer.alloc(0)],
          ['what stands in the row', of.id, createHash('sha256').update(of.token).digest()],
          ['31 bytes whose hash stands in the row', planted.id, short],
          ['a step that failed', failed.id, failed.token],
          ['a step of the platform', run ?? '', of.token],
        ] as const) {
          const start = await reads(client);
          assert.equal(await said(client, call(id, token)), 'gone', `${name}: ${what}`);
          const read = Object.entries(await reads(client))
            .map(([table, count]) => [table, count - (start[table] ?? 0)])
            .filter(([, count]) => count !== 0);
          assert.deepEqual(Object.fromEntries(read), { step_pkey: 1 }, `${name}: ${what}`);
        }
      });
      assert.deepEqual(all(database), before, name);
    }
    assert.equal(await inStep(client, of, () => finish(client, of)), 'finished');
  });
});

test('step end: what is not of its form is an error before anything is asked [ADR-014]', async () => {
  const database = await made();
  await on(database, async (client) => {
    const { id, token } = await one(client, database);
    const before = all(database);
    const wrong = [
      ...ends.flatMap(([, call]) => [call(null, token), call(id, null), call(null, null)]),
      ...[null, -1, 86_401].map((wait) => retrying(id, token, wait)),
      retrying(id, token, 0, null),
    ];
    // Without a scope too: the caller is told of its own fault first.
    await inTransaction(client, async () => {
      for (const call of wrong) assert.equal(await attempt(client, call), wrongArgument, call.text);
    });
    await inStep(client, { id, token }, async () => {
      for (const call of wrong) assert.equal(await attempt(client, call), wrongArgument, call.text);
    });
    assert.deepEqual(all(database), before);
  });
});

test('step end: without the scope of a job nothing ends, and nothing is told of the step [ADR-014, ADR-002, SR-P2-014]', async () => {
  const database = await made();
  await on(database, async (client) => {
    const step = await one(client, database);
    const before = all(database);
    const refused = async (scope: string | null): Promise<void> => {
      for (const [name, call] of ends) {
        await inTransaction(client, async () => {
          if (scope !== null) await writeScope(client, scope);
          const start = await reads(client);
          for (const one of [call(step.id, step.token), call(uuid(999_999), step.token)]) {
            await client.query('SAVEPOINT asked');
            await assert.rejects(
              client.query(one),
              { code: notPermitted, message: 'a step ends in the scope of its job' },
              `${name} ${String(scope)}`,
            );
            await client.query('ROLLBACK TO asked');
          }
          assert.deepEqual(await reads(client), start, 'no step was read');
        });
      }
    };
    for (const scope of [null, 'staff', 'portal', 'operator', 'platform', 'link']) {
      await refused(scope);
    }
    assert.deepEqual(all(database), before);
    // The kind is what was missing.
    await inTransaction(client, async () => {
      await writeScope(client, 'job');
      assert.equal(await finish(client, step), 'job_done');
    });
  });
});

/** The head of a scope and its lists, as whoever runs in the transaction can read and set them. */
const carrier = [
  ...['rcm.scope_head', 'rcm.scope_practices', 'rcm.scope_permissions'],
  ...['rcm.scope_permissions_firm', 'rcm.scope_permissions_assigned'],
];
async function carriedNow(client: Client): Promise<string[]> {
  const { rows: found } = await client.query<{ value: string }>(
    `SELECT current_setting(name) AS value FROM unnest($1::text[]) WITH ORDINALITY AS c (name, at) ORDER BY at`,
    [carrier],
  );
  return found.map(({ value }) => value);
}
/** Opens the step, goes back to before that, and puts the scope in its place again: the
 * transaction then has the scope and does not hold the step. */
async function openedWithoutHold(client: Client, database: string, step: Proof): Promise<void> {
  await client.query('BEGIN');
  await client.query('SAVEPOINT start');
  assert.equal(await openStep(client, step), 'opened');
  assert.equal(await isFree(database, 'queue.step', step.id), false);
  const scope = await carriedNow(client);
  await client.query('ROLLBACK TO start');
  assert.equal(await isFree(database, 'queue.step', step.id), true, 'the hold went with it');
  for (const [name, call] of ends) {
    assert.equal(await attempt(client, call(step.id, step.token)), notPermitted, name);
  }
  for (const [at, name] of carrier.entries()) {
    await client.query('SELECT set_config($1, $2, true)', [name, scope[at]]);
  }
}

test('step end: a scope that is put back without the hold of its step ends it as it is now, and once [ADR-014, LD-192]', async () => {
  const database = await made();
  await on(database, (client) =>
    on(database, async (other) => {
      // Nobody else had it: it ends, and is held from then on.
      const step = await one(client, database);
      await openedWithoutHold(client, database, step);
      assert.equal(await retry(client, step), 'waits');
      assert.equal(await isFree(database, 'queue.step', step.id), false);
      await client.query('COMMIT');

      for (const [name, call] of ends) {
        // Taken by another worker in between: it is that worker's.
        const [late] = await take(client);
        assert.ok(late);
        assert.equal(late.id, step.id);
        await openedWithoutHold(client, database, late);
        server.sql(
          database,
          "UPDATE queue.step SET lease_until = now() - interval '1 second', crashes = 1",
        );
        const [next] = await take(other);
        assert.ok(next);
        let before = all(database);
        assert.equal(await said(client, call(late.id, late.token)), 'gone', name);
        await client.query('COMMIT');
        assert.deepEqual(all(database), before, name);

        // Held by another transaction of the same lease: it is waited for, and then judged.
        await other.query('BEGIN');
        await openedWithoutHold(client, database, next);
        assert.equal(await openStep(other, next), 'opened');
        const end = said(client, call(next.id, next.token));
        await waiting(database);
        assert.equal(await retry(other, next), 'waits');
        await other.query('COMMIT');
        before = all(database);
        assert.equal(await end, 'gone', name);
        await client.query('COMMIT');
        assert.deepEqual(all(database), before, name);
        server.sql(database, 'UPDATE queue.step SET failures = 0');
      }
    }),
  );
});

test('step end, two firms: a step of one is not ended from the scope of the other, nor by its end [FR-P2-001, SR-P2-014]', async () => {
  const database = await made();
  await on(database, async (client) => {
    const ofA = await taken(client, database, 3);
    const ofB = await taken(client, database, 3, {}, 2);
    put(server, database, { of: 2, count: 3 });
    const rowsOfB = `'${firm(2)}' = firm_id`;
    const before = all(database, rowsOfB);
    assert.equal(before.length, 7);
    for (const [at, [name, call]] of ends.entries()) {
      const [a, b] = [ofA[at], ofB[at]];
      assert.ok(a && b);
      for (const [own, foreign] of [
        [a, b],
        [b, a],
      ] as const) {
        const everything = all(database);
        await inStep(client, own, async () => {
          assert.equal(await said(client, call(foreign.id, foreign.token)), 'gone', name);
        });
        assert.deepEqual(all(database), everything, name);
      }
    }
    // Its own steps end in each way, and no row of the other firm is another than before.
    for (const [at, end] of [retry, finish, fail].entries()) {
      const step = ofA[at];
      assert.ok(step);
      assert.notEqual(await inStep(client, step, () => end(client, step)), 'gone');
      assert.deepEqual(all(database, rowsOfB), before);
    }
    assert.equal(jobOf(database), 'failed and over');
  });
});

test('step end: after each end of a step a second one in the same transaction is "gone" [ADR-014]', async () => {
  const database = await made();
  await on(database, async (client) => {
    for (const [firstName, first] of ends) {
      for (const [secondName, second] of ends) {
        const job = oneMoreJob(server, database, 1);
        const step = await one(client, database, { job_id: `'${job}'` });
        await client.query('BEGIN');
        assert.equal(await openStep(client, step), 'opened');
        assert.notEqual(await said(client, first(step.id, step.token)), 'gone');
        const now = async (): Promise<unknown[]> =>
          (
            await client.query<{ s: unknown }>(
              `SELECT to_jsonb(s) AS s FROM queue.step s UNION ALL SELECT to_jsonb(j) FROM identity.job j`,
            )
          ).rows;
        const before = await now();
        assert.equal(
          await said(client, second(step.id, step.token)),
          'gone',
          `${firstName}, then ${secondName}`,
        );
        assert.deepEqual(await now(), before);
        await client.query('COMMIT');
        server.sql(database, 'DELETE FROM queue.step');
      }
    }
  });
});

test('step end: an end that is undone leaves the step with whoever holds it [ADR-014, NFR-RES-05]', async () => {
  const database = await made();
  await on(database, async (client) => {
    const [step] = await taken(client, database, 3);
    assert.ok(step);
    const before = all(database);
    for (const [name, call] of ends) {
      await inTransaction(client, async () => {
        assert.equal(await openStep(client, step), 'opened');
        assert.notEqual(await said(client, call(step.id, step.token)), 'gone');
      });
      assert.deepEqual(all(database), before, name);
      // Or a part of the transaction is, and another end follows in it.
      await client.query('BEGIN');
      assert.equal(await openStep(client, step), 'opened');
      await client.query('SAVEPOINT part');
      assert.notEqual(await said(client, call(step.id, step.token)), 'gone');
      await client.query('ROLLBACK TO part');
      assert.equal(await isFree(database, 'queue.step', step.id), false, 'the opener holds it');
      assert.equal(await finish(client, step), 'finished');
      await client.query('ROLLBACK');
      assert.deepEqual(all(database), before, name);
    }
    assert.deepEqual(await extend(client, [step]), [{ id: step.id, answer: 'extended' }]);
    assert.equal(await inStep(client, step, () => finish(client, step)), 'finished');
  });
});

test('step end: a lease that ran out ends its step until another takes it [ADR-014, LD-192]', async () => {
  const database = await made();
  const runOut = "UPDATE queue.step SET lease_until = now() - interval '1 hour'";
  await on(database, async (client) => {
    for (const [name, call] of ends) {
      const late = await one(client, database, {
        job_id: `'${oneMoreJob(server, database, 1)}'`,
      });
      server.sql(database, runOut);
      await inTransaction(client, async () => {
        assert.equal(await openStep(client, late), 'opened');
        assert.notEqual(await said(client, call(late.id, late.token)), 'gone', name);
      });
      const [next] = await take(client);
      assert.ok(next);
      assert.equal(next.id, late.id);
      const before = all(database);
      await inStep(client, next, async () => {
        assert.equal(await said(client, call(late.id, late.token)), 'gone', name);
      });
      assert.deepEqual(all(database), before);
      server.sql(database, 'DELETE FROM queue.step');
    }
  });
});

test('step end: the envelope is held first and the job after it, and a wait that is too long changes nothing [ADR-055, ADR-014]', async () => {
  const database = await made();
  await on(database, (client) =>
    on(database, async (other) => {
      const [step] = await taken(client, database, 2);
      assert.ok(step);
      const before = all(database);
      for (const [name, call] of ends) {
        // The job is another's: the end has its step and waits.
        await other.query('BEGIN');
        await other.query(`SELECT FROM identity.job WHERE id = '${firm(1)}' FOR SHARE`);
        await openedWithoutHold(client, database, step);
        const first = said(client, call(step.id, step.token));
        await waiting(database);
        assert.equal(await isFree(database, 'queue.step', step.id), false, name);
        await other.query('ROLLBACK');
        assert.notEqual(await first, 'gone', name);
        await client.query('ROLLBACK');

        // As long as its caller does, and no longer.
        await other.query('BEGIN');
        await other.query(`SELECT FROM identity.job WHERE id = '${firm(1)}' FOR SHARE`);
        await openedWithoutHold(client, database, step);
        await client.query("SET LOCAL lock_timeout = '50ms'");
        await assert.rejects(said(client, call(step.id, step.token)), { code: notInTime }, name);
        await client.query('ROLLBACK');
        await other.query('ROLLBACK');
        assert.deepEqual(all(database), before, name);

        // The step is another's: the end waits for it and has not touched the job.
        await openedWithoutHold(client, database, step);
        await other.query('BEGIN');
        await other.query(`SELECT FROM queue.step WHERE id = '${step.id}' FOR NO KEY UPDATE`);
        const second = said(client, call(step.id, step.token));
        await waiting(database);
        assert.equal(await isFree(database, 'identity.job', firm(1)), true, name);
        await other.query('ROLLBACK');
        assert.notEqual(await second, 'gone', name);
        await client.query('ROLLBACK');
        assert.deepEqual(all(database), before, name);
      }
    }),
  );
});

test('step end: a job is never done with a step that waits, whoever comes first [ADR-014, ADR-055]', async () => {
  const database = await made();
  await on(database, (client) =>
    on(database, async (person) => {
      const lastOf = async (job: string): Promise<Taken> =>
        await one(client, database, { job_id: `'${job}'` });
      const left = (job: string): number =>
        rows(database, `SELECT id FROM queue.step WHERE job_id = '${job}'`).length;

      // The end first: the person waits, and finds the job over.
      let job = oneMoreJob(server, database, 1);
      let step = await lastOf(job);
      await client.query('BEGIN');
      assert.equal(await openStep(client, step), 'opened');
      assert.equal(await finish(client, step), 'job_done');
      await person.query('BEGIN');
      await writeScope(person, 'staff');
      let queued = enqueue(person, job, 1);
      await waiting(database);
      await client.query('COMMIT');
      assert.equal(await queued, 'not_allowed');
      await person.query('COMMIT');
      assert.deepEqual([jobOf(database, job), left(job)], ['done and over', 0]);

      // The end first, and undone: the step goes in.
      job = oneMoreJob(server, database, 1);
      step = await lastOf(job);
      await client.query('BEGIN');
      assert.equal(await openStep(client, step), 'opened');
      assert.equal(await finish(client, step), 'job_done');
      await person.query('BEGIN');
      await writeScope(person, 'staff');
      queued = enqueue(person, job, 1);
      await waiting(database);
      await client.query('ROLLBACK');
      assert.equal(await queued, 'queued');

      // The person first: the end waits to their commit, and counts the new step.
      await client.query('BEGIN');
      assert.equal(await openStep(client, step), 'opened');
      const end = finish(client, step);
      await waiting(database);
      await person.query('COMMIT');
      assert.equal(await end, 'finished');
      await client.query('COMMIT');
      assert.deepEqual([jobOf(database, job), left(job)], ['running', 1]);
    }),
  );
});

test('step end: a person who queues the same step again meanwhile stops neither [ADR-055, NFR-RES-09]', async () => {
  const database = await made();
  await on(database, (client) =>
    on(database, async (person) => {
      for (const [end, answer, meanwhile] of [
        [finish, 'finished', 'there'],
        [retry, 'waits', 'there'],
        [fail, 'failed', 'there'],
      ] as const) {
        const job = oneMoreJob(server, database, 1);
        await person.query('BEGIN');
        await writeScope(person, 'staff');
        assert.equal(await enqueue(person, job, 1), 'queued');
        await person.query('COMMIT');
        const [step] = await take(client);
        assert.ok(step);
        // The person's act queues two steps: the first holds the job, the second is the one
        // that is ending. Had the end written the step before it had the job, each would
        // wait for the other.
        await person.query('BEGIN');
        await writeScope(person, 'staff');
        assert.equal(await enqueue(person, job, 2), 'queued');
        await client.query('BEGIN');
        assert.equal(await openStep(client, step), 'opened');
        const ending = end(client, step);
        await waiting(database);
        assert.equal(await enqueue(person, job, 1), meanwhile);
        await person.query('COMMIT');
        assert.equal(await ending, answer);
        await client.query('COMMIT');
        if (answer === 'failed') {
          // What the person queued meanwhile is in a job that is over: it opens nothing.
          const [late] = await take(client);
          assert.ok(late);
          assert.equal(await openStep(client, late), 'ended');
        }
        server.sql(database, 'DELETE FROM queue.step');
      }
    }),
  );
});

test('step end: from an older view of the rows nothing ends [ADR-014, ADR-055]', async () => {
  const database = await made();
  await on(database, async (client) => {
    const step = await one(client, database);
    for (const level of ['REPEATABLE READ', 'SERIALIZABLE']) {
      for (const [name, call] of ends) {
        await inTransaction(client, async () => {
          await client.query(`SET TRANSACTION ISOLATION LEVEL ${level}`);
          // No opener writes a scope here, so none can end a step; and were there one, the
          // end would count the steps of the job as they were before.
          assert.equal(
            await attempt(client, {
              text: 'SELECT platform.scope_begin_step($1, $2)',
              values: [step.id, step.token],
            }),
            underWay,
          );
          await writeScope(client, 'job');
          put(server, database, { of: 1, more: { due_at: "now() + interval '1 day'" } });
          const before = all(database);
          assert.equal(await attempt(client, call(step.id, step.token)), underWay, name);
          assert.deepEqual(all(database), before);
        });
      }
    }
    assert.equal(await inStep(client, step, () => finish(client, step)), 'finished');
  });
});

test('step end: who was stopped after the scope was opened still ends the step of this transaction [ADR-014, FR-P2-069]', async () => {
  const database = await made();
  await on(database, async (client) => {
    const [step, next] = await taken(client, database, 2);
    assert.ok(step && next);
    await inStep(client, step, async () => {
      server.sql(
        database,
        `UPDATE identity.account SET state = 'suspended' WHERE id = '${firm(1)}';
         UPDATE identity.firm SET state = 'closed', restricted_administration = NULL WHERE id = '${firm(1)}'`,
      );
      assert.equal(await finish(client, step), 'finished');
    });
    assert.equal(await openStep(client, next), 'firm_closed');
  });
});

const names = ['step_fail', 'step_finish', 'step_retry'];

test('step end: without the scope of its job no login and no other owner ends a step [ADR-014, ADR-003, SR-P2-014]', async () => {
  const database = await made();
  await on(database, async (client) => {
    const step = await one(client, database);
    const calls = ends.map(([, call]) => call(step.id, step.token));
    for (const { name } of [...logins, ...owners].filter((role) => role.name !== queueOwner)) {
      await inTransaction(client, async () => {
        await client.query(`SET LOCAL ROLE ${name}`);
        for (const call of calls) assert.equal(await attempt(client, call), notPermitted, name);
      });
    }
    // The logins themselves, too, and not only a superuser that takes their name.
    for (const { name } of logins) {
      await connected(server.url(database, name), (login) =>
        inTransaction(login, async () => {
          await login.query('SET TRANSACTION READ WRITE');
          for (const call of calls) assert.equal(await attempt(login, call), notPermitted, name);
        }),
      );
    }
  });
  assert.equal(
    server.sql(
      database,
      `SELECT p.proname || ': ' || pg_get_function_result(p.oid) || ' ' || coalesce(p.proacl::text, '') || ' '
              || p.prosecdef || ' ' || array_to_string(p.proconfig, '; ')
         FROM pg_proc p
        WHERE p.pronamespace = 'queue'::regnamespace AND p.proname = ANY ('{${names.join(',')}}')
        ORDER BY p.proname`,
    ),
    names
      .map(
        (name) =>
          `${name}: text {${queueOwner}=X/${queueOwner},rcm_job_interactive=X/${queueOwner},rcm_job_normal=X/${queueOwner},rcm_job_bulk=X/${queueOwner}} true search_path=pg_catalog, pg_temp; enable_seqscan=off; plan_cache_mode=force_custom_plan`,
      )
      .join('\n'),
  );
  assert.deepEqual(
    functions
      .filter(({ name }) => names.includes(name.replace('queue.', '')))
      .map(({ name, arguments: types, owner, definer, execute }) =>
        [name, ...types, owner, definer, ...execute].join(' '),
      )
      .sort(),
    [
      `queue.step_fail uuid bytea ${queueOwner} true rcm_job_interactive rcm_job_normal rcm_job_bulk`,
      `queue.step_finish uuid bytea ${queueOwner} true rcm_job_interactive rcm_job_normal rcm_job_bulk`,
      `queue.step_retry uuid bytea integer boolean ${queueOwner} true rcm_job_interactive rcm_job_normal rcm_job_bulk`,
    ],
  );
});

test('catalogue: an end of a step that is changed, given away or gone is reported [ADR-014, ADR-005]', async () => {
  const database = await madeQueue(server);
  assert.deepEqual(await catalogueDifferences(server.url(database)), []);
  server.sql(
    database,
    `GRANT EXECUTE ON FUNCTION queue.step_finish TO rcm_application;
     GRANT EXECUTE ON FUNCTION queue.step_retry TO rcm_emergency;
     CREATE OR REPLACE FUNCTION queue.step_retry(step uuid, token bytea, wait_seconds integer, counted boolean)
       RETURNS text LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp RETURN 'waits';
     DROP FUNCTION queue.step_fail`,
  );
  assert.deepEqual(await catalogueDifferences(server.url(database)), [
    'queue.step_fail(uuid,bytea): declared in functions.ts and not in the database',
    'queue.step_finish(uuid,bytea): rcm_application may execute it, and functions.ts does not say so',
    'queue.step_retry(uuid,bytea,integer,boolean): its definition is not the one in function-bodies.json',
    'queue.step_retry(uuid,bytea,integer,boolean): rcm_emergency may execute it, and functions.ts does not say so',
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

test('step end: a job with 10,000 steps that wait fails as a whole, and no end reads the steps of another [ADR-014, NFR-PERF]', async (t) => {
  for (const known of ['as it is', 'empty'] as const) {
    const database = await made();
    await on(database, async (client) => {
      // What the server knows of the table is of a moment before: here of the empty one, with
      // the plans that a session made then.
      if (known === 'empty') {
        await client.query('ANALYZE queue.step; ANALYZE identity.job');
        for (let round = 0; round < 8; round += 1) {
          await inTransaction(client, async () => {
            await writeScope(client, 'job');
            for (const [, call] of ends) {
              assert.equal(await said(client, call(uuid(1), Buffer.alloc(32))), 'gone');
            }
          });
        }
      }
      // None of the three is the first of its firm, which any index finds by one look.
      const [, failed, back, finished] = await taken(client, database, 4);
      assert.ok(failed && back && finished);
      const other = oneMoreJob(server, database, 1);
      for (const job of [firm(1), other]) {
        put(server, database, {
          of: 1,
          count: 10_000,
          more: { job_id: `'${job}'`, due_at: "now() + interval '1 day'" },
        });
      }
      if (known === 'as it is') server.sql(database, 'ANALYZE queue.step; ANALYZE identity.job');

      const plans: Node[] = [];
      client.on('notice', ({ message = '' }) => {
        if (message.includes('plan:')) {
          plans.push((JSON.parse(message.slice(message.indexOf('{'))) as { Plan: Node }).Plan);
        }
      });
      const watched = async (step: Taken, end: typeof fail): Promise<string> => {
        plans.length = 0;
        await client.query('BEGIN');
        assert.equal(await openStep(client, step), 'opened');
        await client.query(`LOAD 'auto_explain'; SET auto_explain.log_min_duration = 0;
                            SET auto_explain.log_analyze = on; SET auto_explain.log_format = json;
                            SET auto_explain.log_nested_statements = on; SET client_min_messages = log`);
        const answer = await end(client, step);
        await client.query(
          'SET client_min_messages = warning; SET auto_explain.log_min_duration = -1',
        );
        await client.query('ROLLBACK');
        return answer;
      };
      for (const [step, end, answer, most] of [
        [finished, finish, 'finished', 1],
        [back, retry, 'waits', 1],
        // Four were taken, one of which fails by itself.
        [failed, fail, 'failed', 10_004],
      ] as const) {
        assert.equal(await watched(step, end), answer);
        const read = plans
          .flatMap(nodesOf)
          .filter((node) => ['step', 'job'].includes(node['Relation Name'] ?? ''))
          .filter((node) => node['Node Type'].includes('Scan'));
        assert.ok(read.length > 1);
        for (const node of read) {
          const what = `${known} ${answer} ${JSON.stringify(node)}`;
          assert.match(node['Node Type'], /^(?:Index (?:Only )?Scan|Bitmap Heap Scan)$/, what);
          const count =
            (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0)) * node['Actual Loops'];
          // The envelope of the step itself is one row, whatever else is read.
          assert.ok(count <= (node.Filter?.includes('lease_hash') === true ? 1 : most), what);
        }
      }

      const started = performance.now();
      assert.equal(await inStep(client, failed, () => fail(client, failed)), 'failed');
      t.diagnostic(`${known}: 10,003 others in ${(performance.now() - started).toFixed(0)} ms`);
    });
    assert.equal(
      server.sql(
        database,
        `SELECT job_id = '${firm(1)}', state, failed_code, count(*) FROM queue.step GROUP BY 1, 2, 3 ORDER BY 4, 3`,
      ),
      ['t|failed|failures_used_up|1', 'f|ready||10000', 't|failed|job_ended|10003'].join('\n'),
    );
  }
});
