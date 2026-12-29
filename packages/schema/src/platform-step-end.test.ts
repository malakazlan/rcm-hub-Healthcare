import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { after, test } from 'node:test';
import { startServer } from '@rcm/test-db';
import type { Client, DatabaseError } from 'pg';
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
  oneMoreRun,
  openRun,
  openStep,
  put,
  queueOwner,
  readsOf,
  rowsOf,
  runOf,
  take,
  uuid,
  waitingFor,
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
type Row = Record<string, unknown>;
interface Call {
  text: string;
  values: unknown[];
}

/** Work as a superuser: each function runs with the rights of its owner all the same. */
const on = <T>(database: string, work: (client: Client) => Promise<T>): Promise<T> =>
  connected(server.url(database), async (client) => {
    await client.query("SET lock_timeout = '10s'");
    return await work(client);
  });
/**
 * The same work for each sort of run, in a database of its own: one that names the first firm,
 * and one that names none, whose number is 0.
 */
async function eachSort(
  work: (of: number, database: string, client: Client) => Promise<void>,
): Promise<void> {
  for (const party of [1, 0]) {
    const database = await madeQueue(server);
    await on(database, (client) => work(party, database, client));
  }
}

const calling = (name: string, ...values: unknown[]): Call => ({
  text: `SELECT queue.${name}(${values.map((_, at) => `$${String(at + 1)}`).join(', ')}) AS answer`,
  values,
});
type Ending = (id: string | null, token: Buffer | null) => Call;
const finishing: Ending = (id, token) => calling('platform_step_finish', id, token);
const retrying = (
  id: string | null,
  token: Buffer | null,
  wait: number | null = 0,
  counted: boolean | null = true,
): Call => calling('platform_step_retry', id, token, wait, counted);
const failing: Ending = (id, token) => calling('platform_step_fail', id, token);
const dropping: Ending = (id, token) => calling('platform_job_drop', id, token);
const settling = (n: number | null): Call => calling('platform_job_settle', n);
const ends: [string, Ending][] = [
  ['finish', finishing],
  ['retry', (id, token) => retrying(id, token)],
  ['fail', failing],
];
const answerTo = async (client: Client, call: Call): Promise<unknown> =>
  (await client.query<{ answer: unknown }>(call)).rows[0]?.answer;
const finish = (client: Client, { id, token }: Proof) => answerTo(client, finishing(id, token));
const retry = (client: Client, { id, token }: Proof, wait = 0, counted = true) =>
  answerTo(client, retrying(id, token, wait, counted));
const fail = (client: Client, { id, token }: Proof) => answerTo(client, failing(id, token));
const drop = (client: Client, { id, token }: Proof) => answerTo(client, dropping(id, token));
const settle = (client: Client, n = 10) => answerTo(client, settling(n));

const wordOf = async (client: Client, step: Proof): Promise<string> =>
  (await openRun(client, step)).answer;
/** What the opener says of a step that can be worked. */
const opened = (of: number): string => (of === 0 ? 'held' : 'opened');
const begin = async (client: Client, of: number, step: Proof): Promise<void> => {
  await client.query('BEGIN');
  assert.equal(await wordOf(client, step), opened(of));
};
/** One transaction of a step, which opens it first and is kept. */
async function inStep<T>(
  client: Client,
  of: number,
  step: Proof,
  work: () => Promise<T>,
): Promise<T> {
  await begin(client, of, step);
  const given = await work();
  await client.query('COMMIT');
  return given;
}
/** A scope that no opener derived, as a superuser alone can write it. */
const writeScope = (client: Client, kind: string, of = 1) =>
  client.query(
    kind === 'platform'
      ? `SELECT platform.scope_write('${firm(of)}', NULL, 'platform', 'platform', true, '{}', '{}', '{}', NULL, 'metering')`
      : `SELECT platform.scope_write('${firm(of)}', '${firm(of)}', '${kind}', 'person', false, '{}', '{}', '{}',
         ${['staff', 'portal', 'operator'].includes(kind) ? 'gen_random_uuid()' : 'NULL'}, 'sample.run')`,
  );
/** A transaction with the scope that a step of this sort ends in, and without its envelope. */
const beginUnheld = async (client: Client, of: number, level = 'READ COMMITTED'): Promise<void> => {
  await client.query(`BEGIN ISOLATION LEVEL ${level}`);
  if (of > 0) await writeScope(client, 'platform', of);
};

const late = { due_at: "now() + interval '1 day'" };
const crashedAlready = {
  state: "'failed'",
  failed_code: "'crashes_used_up'",
  failed_at: "'2026-01-01'",
};
/** So many steps of a run, put in. */
const putIn = (
  database: string,
  of: number,
  job: string,
  count = 1,
  more: Record<string, string> = {},
): string[] =>
  put(server, database, {
    of,
    platform: true,
    count,
    more: { platform_job_id: `'${job}'`, ...more },
  });
/** So many steps of a run, taken. */
async function taken(
  client: Client,
  database: string,
  of: number,
  count: number,
  { job = runOf(of), more = {} }: { job?: string; more?: Record<string, string> } = {},
): Promise<Taken[]> {
  const ids = putIn(database, of, job, count, more);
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
  of: number,
  how: { job?: string; more?: Record<string, string> } = {},
): Promise<Taken> {
  const [step] = await taken(client, database, of, 1, how);
  assert.ok(step);
  return step;
}

const stepOf = (database: string, id: string): Row | undefined =>
  rowsOf(server, database, `SELECT * FROM queue.platform_step WHERE id = '${id}'`)[0];
const jobRow = (database: string, id: string): Row => {
  const [row] = rowsOf(server, database, `SELECT * FROM identity.platform_job WHERE id = '${id}'`);
  assert.ok(row);
  return row;
};
const jobOf = (database: string, id: string): string => {
  const { state, finished_at } = jobRow(database, id);
  return `${String(state)}${finished_at === null ? '' : ' and over'}`;
};
const stepsLeft = (database: string, where = 'true'): string[] =>
  rowsOf(server, database, `SELECT id FROM queue.platform_step WHERE ${where} ORDER BY id`).map(
    ({ id }) => String(id),
  );
/** Every row that one of the five could change, to say that nothing did. */
const all = (database: string, where = 'true'): Row[] =>
  rowsOf(
    server,
    database,
    ['queue.step', 'queue.platform_step', 'identity.job', 'identity.platform_job']
      .map((table) => `SELECT to_jsonb(t) AS row FROM ${table} AS t WHERE ${where}`)
      .join(' UNION ALL ') + ' ORDER BY 1',
  );
/** One database is used for many cases, each with the steps that it puts in. */
const noSteps = (database: string): string =>
  server.sql(database, 'DELETE FROM queue.platform_step; DELETE FROM queue.step');
const endRun = (database: string, job: string, state: string): string =>
  server.sql(
    database,
    `UPDATE identity.platform_job SET state = '${state}', finished_at = '2026-01-01' WHERE id = '${job}'`,
  );
const overStates = ['done', 'failed', 'stopped'];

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
const endedBetween = (database: string, id: string, between: [string, string]): boolean =>
  isBetween(database, { table: 'identity.platform_job', id, column: 'finished_at' }, between);

/** Queues a step of a run by its name: the run is opened with the first of them. */
async function enqueue(
  client: Client,
  of: number,
  run: string,
  subject: number,
): Promise<{ answer: string; job: string }> {
  const { rows } = await client.query<{ answer: string; job: string }>(
    `SELECT * FROM queue.enqueue_platform('metering', $1, $2, false, 'sample.run_kind', 'sample', $3,
                                          '2026-01-01 00:00:00+00', 5::smallint)`,
    [run, of === 0 ? null : firm(of), uuid(subject)],
  );
  assert.ok(rows[0]);
  return rows[0];
}
const wordFor = async (client: Client, of: number, run: string, subject: number): Promise<string> =>
  (await enqueue(client, of, run, subject)).answer;

const waits = { lease_until: null, lease_hash: null };
/** A step that has failed holds no lease, and its kind no more. */
const over = {
  state: 'failed',
  ...waits,
  waits_kind: null,
  waits_of: null,
  waits_from: null,
};

test('platform step end: a finished step is gone, and the last one of its run ends the run [ADR-014, FR-P2-070, LD-198]', async () => {
  await eachSort(async (of, database, client) => {
    const job = runOf(of);
    const others = [runOf(of === 0 ? 1 : 0), runOf(2)];
    const [first, last] = await taken(client, database, of, 2);
    assert.ok(first && last);
    await inStep(client, of, first, async () => {
      assert.equal(await finish(client, first), 'finished');
    });
    assert.equal(stepOf(database, first.id), undefined);
    // The first end of the run's steps: it runs, and no more is written of it.
    assert.equal(jobOf(database, job), 'running');
    // Its token is good for nothing any more.
    assert.deepEqual(await extend(client, [first]), [{ id: first.id, answer: 'gone' }]);
    assert.equal(await wordOf(client, first), 'gone');
    assert.equal(await drop(client, first), 'gone');
    const between: [string, string] = ['', ''];
    await inStep(client, of, last, async () => {
      assert.equal(await finish(client, first), 'gone');
      between[0] = await moment(client);
      assert.equal(await finish(client, last), 'job_done');
      between[1] = await moment(client);
    });
    assert.deepEqual(stepsLeft(database), []);
    assert.equal(jobOf(database, job), 'done and over');
    assert.ok(endedBetween(database, job, between), 'at the call, and not when it began');
    assert.equal(await wordOf(client, last), 'gone');
    assert.deepEqual(await extend(client, [last]), [{ id: last.id, answer: 'gone' }]);
    assert.equal(await drop(client, last), 'gone');
    for (const other of others) assert.equal(jobOf(database, other), 'queued', other);
  });
});

test('platform step end: a run whose only step finishes is done without having run [ADR-014, LD-198]', async () => {
  await eachSort(async (of, database, client) => {
    // Steps of other runs, of the same sort and of the others, are none of this one.
    putIn(database, of, oneMoreRun(server, database, of), 1, late);
    for (const other of [0, 2]) {
      if (other !== of) putIn(database, other, runOf(other), 1, late);
    }
    const others = stepsLeft(database);
    const step = await one(client, database, of);
    const before = jobRow(database, runOf(of));
    assert.equal(await inStep(client, of, step, () => finish(client, step)), 'job_done');
    const now = jobRow(database, runOf(of));
    assert.deepEqual(now, { ...before, state: 'done', finished_at: now.finished_at });
    assert.notEqual(now.finished_at, null);
    assert.deepEqual(stepsLeft(database), others);
  });
});

test('platform step end: any step that is left keeps its run from being done, one that failed too [ADR-014, LD-198]', async () => {
  await eachSort(async (of, database, client) => {
    for (const more of [
      late,
      crashedAlready,
      {
        ...late,
        lease_until: "now() + interval '1 hour'",
        lease_hash: "sha256('invented')",
      },
    ] as Record<string, string>[]) {
      const job = oneMoreRun(server, database, of);
      putIn(database, of, job, 1, more);
      const step = await one(client, database, of, { job });
      assert.equal(await inStep(client, of, step, () => finish(client, step)), 'finished');
      assert.equal(jobOf(database, job), 'running');
      noSteps(database);
    }
  });
});

test('platform step end: of two last steps that finish together one ends the run, in both orders [ADR-014, ADR-055, LD-198]', async () => {
  await eachSort((of, database, a) =>
    on(database, async (b) => {
      for (const [early, later] of [
        [a, b],
        [b, a],
      ] as const) {
        for (const isUndone of [false, true]) {
          const job = oneMoreRun(server, database, of);
          const [first, second] = await taken(a, database, of, 2, { job });
          assert.ok(first && second);
          await begin(early, of, first);
          await begin(later, of, second);
          assert.equal(await finish(early, first), 'finished');
          const end = finish(later, second);
          await waitingFor(server, database);
          await early.query(isUndone ? 'ROLLBACK' : 'COMMIT');
          assert.equal(await end, isUndone ? 'finished' : 'job_done');
          await later.query('COMMIT');
          if (isUndone) {
            // Its step is still there and the run is not over.
            assert.equal(jobOf(database, job), 'running');
            assert.equal(await inStep(a, of, first, () => finish(a, first)), 'job_done');
          }
          assert.equal(jobOf(database, job), 'done and over');
          assert.deepEqual(stepsLeft(database), []);
        }
      }
    }),
  );
});

test('platform step end: many steps of one run that finish at once end it once, in many rounds [ADR-014, ADR-055, LD-198]', async () => {
  await eachSort((of, database, a) =>
    on(database, (b) =>
      on(database, (c) =>
        on(database, async (d) => {
          for (let round = 0; round < 10; round += 1) {
            const job = oneMoreRun(server, database, of);
            const steps = await taken(a, database, of, 4, { job });
            const answers = await Promise.all(
              [a, b, c, d].map((client, at) => {
                const step = steps[at];
                assert.ok(step);
                return inStep(client, of, step, () => finish(client, step));
              }),
            );
            assert.deepEqual(answers.sort(), ['finished', 'finished', 'finished', 'job_done']);
            assert.equal(jobOf(database, job), 'done and over');
            assert.deepEqual(stepsLeft(database), []);
          }
        }),
      ),
    ),
  );
});

test('platform step end: a step that goes back waits as long as it is told, and is taken again with another token [ADR-014, NFR-RES-05, LD-198]', async () => {
  await eachSort(async (of, database, client) => {
    for (const wait of [0, 1, 86_400]) {
      for (const counted of [true, false]) {
        const job = oneMoreRun(server, database, of);
        const step = await one(client, database, of, {
          job,
          more: { crashes: '2', failures: '1' },
        });
        const before = stepOf(database, step.id);
        assert.equal(before?.crashes, 3);
        await begin(client, of, step);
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
            { table: 'queue.platform_step', id: step.id, column: 'due_at' },
            [from, to],
            wait,
          ),
        );
        assert.equal(jobOf(database, job), 'running');
        // The old token is nobody's.
        assert.equal(await wordOf(client, step), 'gone');
        assert.deepEqual(await extend(client, [step]), [{ id: step.id, answer: 'gone' }]);
        assert.equal(await drop(client, step), 'gone');

        // Asked of the long wait alone, which no slow machine reaches; and nobody waits here:
        // the day is taken off.
        if (wait === 86_400) assert.deepEqual(await take(client), []);
        if (wait > 0) {
          server.sql(database, "UPDATE queue.platform_step SET due_at = due_at - interval '1 day'");
        }
        const [again] = await take(client);
        assert.ok(again);
        assert.equal(again.id, step.id);
        assert.notDeepEqual(again.token, step.token);
        assert.equal(stepOf(database, step.id)?.crashes, counted ? 1 : 3);
        await inStep(client, of, again, async () => {
          assert.equal(await finish(client, step), 'gone');
          assert.equal(await finish(client, again), 'job_done');
        });
      }
    }
  });
});

test('platform step end: a retry that is not counted takes back its own take, and no crash [ADR-014, NFR-RES-06, LD-198]', async () => {
  await eachSort(async (of, database, client) => {
    const [id = ''] = putIn(database, of, runOf(of));
    const again = async (): Promise<Taken> => {
      const [step] = await take(client);
      assert.ok(step);
      assert.equal(step.id, id);
      return step;
    };
    const dies = async (): Promise<void> => {
      await again();
      server.sql(
        database,
        "UPDATE queue.platform_step SET lease_until = now() - interval '1 second'",
      );
    };
    // Its worker dies four times of the five that are allowed, whatever comes between them.
    for (let crash = 1; crash <= 4; crash += 1) {
      await dies();
      for (let round = 0; round < 3; round += 1) {
        const step = await again();
        assert.equal(await inStep(client, of, step, () => retry(client, step, 0, false)), 'waits');
      }
      assert.equal(stepOf(database, id)?.crashes, crash);
    }
    await dies();
    assert.deepEqual(await take(client), []);
    assert.equal(stepOf(database, id)?.failed_code, 'crashes_used_up');

    // Below none there is nothing to take back.
    const step = await one(client, database, of, { job: oneMoreRun(server, database, of) });
    server.sql(database, `UPDATE queue.platform_step SET crashes = 0 WHERE id = '${step.id}'`);
    assert.equal(await inStep(client, of, step, () => retry(client, step, 0, false)), 'waits');
    assert.equal(stepOf(database, step.id)?.crashes, 0);
  });
});

test('platform step end: the last failure that is allowed is told and changes nothing [ADR-014, LD-198]', async () => {
  await eachSort(async (of, database, client) => {
    for (const [failures, most] of [
      [2, 3],
      [0, 1],
      // Not to be there, and used up all the same.
      [3, 3],
    ] as const) {
      const job = oneMoreRun(server, database, of);
      const step = await one(client, database, of, {
        job,
        more: { failures: String(failures), max_failures: String(most) },
      });
      const before = all(database);
      await inStep(client, of, step, async () => {
        assert.equal(await retry(client, step, 60), 'used_up');
      });
      assert.deepEqual(all(database), before);
      // Without a count it goes back, as often as its caller lets it.
      await inStep(client, of, step, async () => {
        assert.equal(await retry(client, step, 0, false), 'waits');
      });
      assert.equal(stepOf(database, step.id)?.failures, failures);
      const [again] = await take(client);
      assert.ok(again);
      // The handler of the failure and the end of the step are of one transaction.
      await inStep(client, of, again, async () => {
        assert.equal(await retry(client, again), 'used_up');
        assert.equal(await fail(client, again), 'failed');
      });
      assert.equal(jobOf(database, job), 'failed and over');
      assert.equal(stepOf(database, step.id)?.failures, most);
    }
    // One before the last is counted, and is none too many.
    const step = await one(client, database, of, { more: { failures: '1' } });
    assert.equal(await inStep(client, of, step, () => retry(client, step)), 'waits');
    assert.equal(stepOf(database, step.id)?.failures, 2);
  });
});

test('platform step end: a step that fails for good ends its run and what waits in it [ADR-014, SR-P2-038, LD-198]', async () => {
  await eachSort(async (of, database, client) => {
    const job = runOf(of);
    const other = oneMoreRun(server, database, of);
    const [step, leased, held] = await taken(client, database, of, 3, { more: { failures: '1' } });
    assert.ok(step && leased && held);
    const waiting = putIn(database, of, job, 2, { ...late, failures: '1', crashes: '2' });
    const [earlier = ''] = putIn(database, of, job, 1, { ...crashedAlready, crashes: '5' });
    const [ofOther = ''] = putIn(database, of, other);
    const [ofB = ''] = putIn(database, 2, runOf(2));
    const kept = [earlier, ofOther, ofB, held.id];
    const failed = [leased.id, ...waiting];
    const before = new Map(
      [...kept, step.id, ...failed].map((id) => [id, stepOf(database, id)] as const),
    );
    await on(database, async (runs) => {
      await begin(runs, of, held);
      const between: [string, string] = ['', ''];
      await inStep(client, of, step, async () => {
        between[0] = await moment(client);
        assert.equal(await fail(client, step), 'failed');
        between[1] = await moment(client);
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
      for (const id of failed) {
        assert.deepEqual(stepOf(database, id), {
          ...before.get(id),
          ...over,
          failed_code: 'job_ended',
          failed_at: at,
        });
      }
      for (const id of kept) assert.deepEqual(stepOf(database, id), before.get(id));
      assert.equal(jobOf(database, job), 'failed and over');
      assert.ok(endedBetween(database, job, between), 'at the call, and not when it began');
      for (const untouched of [other, runOf(2)]) {
        assert.equal(jobOf(database, untouched), 'queued');
      }
      await runs.query('COMMIT');
      // The one that ran finds its run over, at its extension and at its next transaction, and
      // has itself removed.
      assert.deepEqual(await extend(runs, [held]), [{ id: held.id, answer: 'ended' }]);
      assert.equal(await wordOf(runs, held), 'ended');
      assert.equal(await drop(runs, held), 'removed');
    });
    assert.equal(await wordOf(client, step), 'gone');
    assert.deepEqual(await extend(client, [step, leased]), [
      { id: step.id, answer: 'gone' },
      { id: leased.id, answer: 'gone' },
    ]);
    // Nothing of the run is handed out any more, however late it is.
    server.sql(database, "UPDATE queue.platform_step SET due_at = now() - interval '1 day'");
    assert.deepEqual((await take(client)).map(({ id }) => id).sort(), [ofOther, ofB].sort());
  });
});

test('platform step end: a step that fails for good beside another end of its run stops nobody, in both orders [ADR-014, ADR-055, LD-198]', async () => {
  await eachSort((of, database, a) =>
    on(database, async (b) => {
      const codes = { failed: 'failures_used_up', finished: undefined, waits: null };
      for (const [otherEnd, answer] of [
        [fail, 'failed'],
        [finish, 'finished'],
        [retry, 'waits'],
      ] as const) {
        for (const isFirst of [true, false]) {
          const what = `${answer} ${String(isFirst)}`;
          const job = oneMoreRun(server, database, of);
          const [broken, other] = await taken(a, database, of, 2, { job });
          assert.ok(broken && other);
          await begin(a, of, broken);
          await begin(b, of, other);
          const acts = [() => fail(a, broken), () => otherEnd(b, other)] as const;
          const [early, later] = isFirst ? acts : [acts[1], acts[0]];
          const wanted = isFirst ? ['failed', answer] : [answer, 'failed'];
          assert.equal(await early(), wanted[0], what);
          const end = later();
          await waitingFor(server, database);
          await (isFirst ? a : b).query('COMMIT');
          assert.equal(await end, wanted[1], what);
          await (isFirst ? b : a).query('COMMIT');
          assert.equal(jobOf(database, job), 'failed and over', what);
          assert.equal(stepOf(database, broken.id)?.failed_code, 'failures_used_up', what);
          assert.equal(stepOf(database, other.id)?.failed_code, codes[answer], what);
          noSteps(database);
        }
      }
    }),
  );
});

test('platform step end: a run that ended meanwhile stays as it ended, whatever its last step says [ADR-014, SR-P2-038, LD-198]', async () => {
  await eachSort(async (of, database, client) => {
    for (const state of overStates) {
      for (const [end, answer] of [
        [finish, 'finished'],
        [retry, 'waits'],
        [fail, 'failed'],
      ] as const) {
        const job = oneMoreRun(server, database, of);
        const step = await one(client, database, of, { job });
        await inStep(client, of, step, async () => {
          endRun(database, job, state);
          const before = jobRow(database, job);
          assert.equal(await end(client, step), answer);
          assert.deepEqual(jobRow(database, job), before);
        });
        assert.equal(jobOf(database, job), `${state} and over`);
        if (answer === 'waits') {
          const [again] = await take(client);
          assert.ok(again);
          assert.equal(await wordOf(client, again), 'ended');
        }
        noSteps(database);
      }
    }
  });
});

test('platform step end: whoever does not hold the token is told "gone", with the same reads, whatever the scope [ADR-014, SR-P2-014, LD-198]', async () => {
  await eachSort(async (of, database, client) => {
    const [step, other, planted, again, failed] = await taken(client, database, of, 5);
    assert.ok(step && other && planted && again && failed);
    const { token } = step;
    const short = token.subarray(0, 31);
    const hex = (from: Buffer): string => `sha256('\\x${from.toString('hex')}')`;
    const [ofFirm = ''] = put(server, database, {
      of: 1,
      more: { lease_until: "now() + interval '1 hour'", lease_hash: hex(token) },
    });
    putIn(database, of, oneMoreRun(server, database, of), 2000, { class: "'normal'" });
    server.sql(
      database,
      `UPDATE queue.platform_step SET lease_hash = ${hex(short)} WHERE id = '${planted.id}';
       UPDATE queue.platform_step SET lease_hash = sha256('of the next worker') WHERE id = '${again.id}';
       -- A step that has failed holds no lease. That its state is asked too shows without the rule.
       ALTER TABLE queue.platform_step DROP CONSTRAINT platform_step_failed_without_lease;
       UPDATE queue.platform_step SET state = 'failed', failed_code = 'crashes_used_up', failed_at = now()
        WHERE id = '${failed.id}';
       ANALYZE queue.platform_step`,
    );
    const before = all(database);
    const digest = (from: string | Buffer): Buffer => createHash('sha256').update(from).digest();
    for (const [name, call] of [...ends, ['drop', dropping] as [string, Ending]]) {
      // The three ends are told by the token alone, under any scope; the drop asks for none.
      for (const scope of name === 'drop' ? [null] : [null, 'staff', 'job', 'platform']) {
        await inTransaction(client, async () => {
          if (scope !== null) await writeScope(client, scope);
          for (const [what, id, given] of [
            ['a step that is not there', uuid(999_999), token],
            ['a wrong token', step.id, digest('invented')],
            ['the token of another step', step.id, other.token],
            ['31 bytes', step.id, short],
            ['33 bytes', step.id, Buffer.concat([token, Buffer.from([0])])],
            ['nothing', step.id, Buffer.alloc(0)],
            ['what stands in the row', step.id, digest(token)],
            ['31 bytes whose hash stands in the row', planted.id, short],
            ['a step that was taken again', again.id, again.token],
            ['a step that failed', failed.id, failed.token],
            ['a step of a firm', ofFirm, token],
            ['the run of the step', runOf(of), token],
          ] as const) {
            const said = `${name}, ${String(scope)}: ${what}`;
            const start = await readsOf(client);
            assert.equal(await answerTo(client, call(id, given)), 'gone', said);
            const read = Object.entries(await readsOf(client))
              .map(([table, count]) => [table, count - (start[table] ?? 0)])
              .filter(([, count]) => count !== 0);
            assert.deepEqual(Object.fromEntries(read), { platform_step_pkey: 1 }, said);
          }
        });
      }
      assert.deepEqual(all(database), before, name);
    }
    assert.equal(await inStep(client, of, step, () => finish(client, step)), 'finished');
  });
});

test('platform step end: what is not of its form is an error before anything is asked [ADR-014, LD-198]', async () => {
  await eachSort(async (of, database, client) => {
    const { id, token } = await one(client, database, of);
    const before = all(database);
    const wrong = [
      ...[...ends.map(([, call]) => call), dropping].flatMap((call) => [
        call(null, token),
        call(id, null),
        call(null, null),
      ]),
      ...[null, -1, 86_401].map((wait) => retrying(id, token, wait)),
      retrying(id, token, 0, null),
      ...[null, 0, -1, 1001].map((n) => settling(n)),
    ];
    // In a scope that none of them admits too, and from an older view: the caller is told of
    // its own fault first.
    for (const level of ['READ COMMITTED', 'REPEATABLE READ']) {
      await inTransaction(client, async () => {
        await client.query(`SET TRANSACTION ISOLATION LEVEL ${level}`);
        await writeScope(client, 'staff');
        const start = await readsOf(client);
        for (const call of wrong) {
          assert.equal(await attempt(client, call), wrongArgument, call.text);
        }
        assert.deepEqual(await readsOf(client), start, 'nothing was read');
      });
    }
    assert.deepEqual(all(database), before);
  });
});

test('platform step end: from an older view of the rows nothing ends, nothing goes and nothing is settled [ADR-014, ADR-055, LD-198]', async () => {
  await eachSort(async (of, database, client) => {
    const step = await one(client, database, of);
    const settled = oneMoreRun(server, database, of);
    putIn(database, of, settled, 1, crashedAlready);
    const before = all(database);
    for (const level of ['REPEATABLE READ', 'SERIALIZABLE']) {
      for (const [name, call] of ends) {
        await beginUnheld(client, of, level);
        assert.equal(await attempt(client, call(step.id, step.token)), underWay, name);
        await client.query('ROLLBACK');
      }
      for (const call of [dropping(step.id, step.token), settling(10)]) {
        await beginUnheld(client, 0, level);
        assert.equal(await attempt(client, call), underWay, call.text);
        await client.query('ROLLBACK');
      }
    }
    assert.deepEqual(all(database), before);
    assert.equal(await inStep(client, of, step, () => finish(client, step)), 'job_done');
    assert.equal(await settle(client), 1);
  });
});

test('platform step end: a scope that is not that of the step ends nothing, and only who holds the token is told [ADR-014, ADR-002, SR-P2-014, LD-198]', async () => {
  await eachSort(async (of, database, client) => {
    const step = await one(client, database, of);
    putIn(database, of, runOf(of), 1, late);
    const before = all(database);
    const kinds = ['staff', 'portal', 'operator', 'job', 'platform', 'link'];
    const scopes: [string | null, number][] =
      of === 0
        ? kinds.flatMap((kind) => [1, 2].map((at): [string, number] => [kind, at]))
        : [
            [null, 0],
            ...kinds
              .filter((kind) => kind !== 'platform')
              .map((kind): [string, number] => [kind, 1]),
            ['platform', 2],
          ];
    for (const [kind, at] of scopes) {
      for (const [name, call] of ends) {
        const what = `${name} ${String(kind)} ${String(at)}`;
        await inTransaction(client, async () => {
          if (kind !== null) await writeScope(client, kind, at);
          await client.query('SAVEPOINT asked');
          await assert.rejects(
            client.query(call(step.id, step.token)),
            { code: notPermitted, message: 'a platform step ends in the scope of its job' },
            what,
          );
          await client.query('ROLLBACK TO asked');
          assert.equal(await answerTo(client, call(step.id, Buffer.alloc(32))), 'gone', what);
        });
      }
    }
    assert.deepEqual(all(database), before);
    // The scope is what was missing, and the token is what proves: the opener was not asked.
    await beginUnheld(client, of);
    assert.equal(await finish(client, step), 'finished');
    await client.query('COMMIT');
  });
});

test('platform step end: a scope that was opened for another run of the same firm ends the step all the same, and one of no firm needs none [ADR-014, LD-198]', async () => {
  await eachSort(async (of, database, client) => {
    // Both tokens were handed to one worker, which gains no right by it.
    const own = await one(client, database, of);
    const other = await one(client, database, of, { job: oneMoreRun(server, database, of) });
    await inStep(client, of, own, async () => {
      assert.equal(await finish(client, other), 'job_done');
    });
    assert.deepEqual(stepsLeft(database), [own.id]);
    assert.equal(jobOf(database, runOf(of)), 'queued');
  });
});

test('platform step end: the steps of the firms and those of the platform end each by their own functions [ADR-014, SR-P2-014, LD-198]', async () => {
  await eachSort(async (of, database, client) => {
    server.sql(database, 'UPDATE identity.job SET practices_resolved = true');
    const run = await one(client, database, of);
    put(server, database, { of: 1 });
    const [step] = await take(client);
    assert.ok(step);
    const before = all(database);
    const ofFirms: Ending[] = [
      (id, token) => calling('step_finish', id, token),
      (id, token) => calling('step_retry', id, token, 0, true),
      (id, token) => calling('step_fail', id, token),
    ];
    // A step of the platform, in the scope of a job of a firm and by its right token.
    await inTransaction(client, async () => {
      assert.equal(await openStep(client, step), 'opened');
      for (const call of ofFirms) {
        assert.equal(await answerTo(client, call(run.id, run.token)), 'gone');
      }
    });
    assert.equal(await answerTo(client, calling('job_stop', run.id, run.token)), 'gone');
    // A step of a firm, in the scope of a run and in none.
    await inTransaction(client, async () => {
      assert.equal(await wordOf(client, run), opened(of));
      for (const [name, call] of ends) {
        assert.equal(await answerTo(client, call(step.id, step.token)), 'gone', name);
      }
      // Its own ends refuse the scope of a run, of the same firm as well.
      for (const call of ofFirms) {
        assert.equal(await attempt(client, call(step.id, step.token)), notPermitted);
      }
    });
    assert.equal(await drop(client, step), 'gone');
    assert.deepEqual(all(database), before);
  });
});

test('platform step end, two firms: a run of one is not ended from the scope of the other, nor by its end [FR-P2-001, SR-P2-014, LD-198]', async () => {
  const database = await madeQueue(server);
  await on(database, async (client) => {
    const ofA = await taken(client, database, 1, 3);
    const ofB = await taken(client, database, 2, 3);
    const ofNone = await one(client, database, 0);
    putIn(database, 2, runOf(2), 3, late);
    const isOthers = `to_jsonb(t) ->> 'firm_id' = '${firm(2)}' OR to_jsonb(t) ->> 'concerned_firm_id' = '${firm(2)}'
                      OR to_jsonb(t) ->> 'concerns' = '00000000-0000-0000-0000-000000000000'`;
    const before = all(database, isOthers);
    // Six steps, two runs and a job of B; one step and the run of none.
    assert.equal(before.length, 10);
    for (const [at, [name, call]] of ends.entries()) {
      const [a, b] = [ofA[at], ofB[at]];
      assert.ok(a && b);
      const everything = all(database);
      for (const [own, foreign] of [
        [a, b],
        [b, a],
        [a, ofNone],
      ] as const) {
        await inTransaction(client, async () => {
          assert.equal(await wordOf(client, own), 'opened');
          assert.equal(await attempt(client, call(foreign.id, foreign.token)), notPermitted, name);
        });
      }
      await inTransaction(client, async () => {
        assert.equal(await wordOf(client, ofNone), 'held');
        assert.equal(await attempt(client, call(a.id, a.token)), notPermitted, name);
      });
      assert.deepEqual(all(database), everything, name);
    }
    // Its own steps end in each way, and no row of the others is another than before.
    for (const [at, end] of [retry, finish, fail].entries()) {
      const step = ofA[at];
      assert.ok(step);
      assert.notEqual(await inStep(client, 1, step, () => end(client, step)), 'gone');
      assert.deepEqual(all(database, isOthers), before);
    }
    assert.equal(jobOf(database, runOf(1)), 'failed and over');
  });
});

test('platform step end: after each end of a step a second one in the same transaction is "gone" [ADR-014, LD-198]', async () => {
  await eachSort(async (of, database, client) => {
    for (const [firstName, first] of ends) {
      for (const [secondName, second] of ends) {
        const step = await one(client, database, of, { job: oneMoreRun(server, database, of) });
        await begin(client, of, step);
        assert.notEqual(await answerTo(client, first(step.id, step.token)), 'gone');
        const now = async (): Promise<unknown[]> =>
          (
            await client.query<{ row: unknown }>(
              `SELECT to_jsonb(s) AS row FROM queue.platform_step s
               UNION ALL SELECT to_jsonb(j) FROM identity.platform_job j`,
            )
          ).rows;
        const before = await now();
        const what = `${firstName}, then ${secondName}`;
        assert.equal(await answerTo(client, second(step.id, step.token)), 'gone', what);
        assert.deepEqual(await now(), before, what);
        await client.query('COMMIT');
        noSteps(database);
      }
    }
  });
});

test('platform step end: an end that is undone leaves the step with whoever holds it [ADR-014, NFR-RES-05, LD-198]', async () => {
  await eachSort(async (of, database, client) => {
    const [step] = await taken(client, database, of, 3);
    assert.ok(step);
    const before = all(database);
    for (const [name, call] of ends) {
      await inTransaction(client, async () => {
        assert.equal(await wordOf(client, step), opened(of));
        assert.notEqual(await answerTo(client, call(step.id, step.token)), 'gone');
      });
      assert.deepEqual(all(database), before, name);
      // Or a part of the transaction is, and another end follows in it.
      await begin(client, of, step);
      await client.query('SAVEPOINT part');
      assert.notEqual(await answerTo(client, call(step.id, step.token)), 'gone');
      await client.query('ROLLBACK TO part');
      assert.equal(await finish(client, step), 'finished');
      await client.query('ROLLBACK');
      assert.deepEqual(all(database), before, name);
    }
    assert.deepEqual(await extend(client, [step]), [{ id: step.id, answer: 'extended' }]);
    assert.equal(await inStep(client, of, step, () => finish(client, step)), 'finished');
  });
});

test('platform step end: a lease that ran out ends its step until another takes it [ADR-014, LD-192, LD-198]', async () => {
  await eachSort(async (of, database, client) => {
    const runOut = "UPDATE queue.platform_step SET lease_until = now() - interval '1 hour'";
    for (const [name, call] of ends) {
      const before = await one(client, database, of, { job: oneMoreRun(server, database, of) });
      server.sql(database, runOut);
      await inTransaction(client, async () => {
        assert.equal(await wordOf(client, before), opened(of));
        assert.notEqual(await answerTo(client, call(before.id, before.token)), 'gone', name);
      });
      const [next] = await take(client);
      assert.ok(next);
      assert.equal(next.id, before.id);
      const now = all(database);
      await inStep(client, of, next, async () => {
        assert.equal(await answerTo(client, call(before.id, before.token)), 'gone', name);
      });
      assert.deepEqual(all(database), now);
      noSteps(database);
    }
    // And has it removed when its run is over.
    const last = await one(client, database, of);
    server.sql(database, runOut);
    endRun(database, runOf(of), 'stopped');
    assert.equal(await drop(client, last), 'removed');
  });
});

/** The step's own envelope first, any other and the run after it: the calls that hold both. */
const holding: [string, Ending, boolean][] = [
  ...ends.map(([name, call]): [string, Ending, boolean] => [name, call, true]),
  ['drop', dropping, false],
];

test('platform step end: the envelope is held first and the run last, and a wait that is too long changes nothing [ADR-055, ADR-014, LD-198]', async () => {
  await eachSort((of, database, client) =>
    on(database, async (other) => {
      for (const [name, call, needsScope] of holding) {
        const job = oneMoreRun(server, database, of);
        const [step, leased] = await taken(client, database, of, 2, { job });
        assert.ok(step && leased);
        if (name === 'drop') endRun(database, job, 'failed');
        const before = all(database);
        const free = (table: string, id: string): Promise<boolean> =>
          canLock(server, database, table, id);
        const start = (): Promise<void> => beginUnheld(client, needsScope ? of : 0);
        // The run is another's: the end has its step and waits.
        await other.query('BEGIN');
        await other.query(`SELECT FROM identity.platform_job WHERE id = '${job}' FOR SHARE`);
        await start();
        const first = answerTo(client, call(step.id, step.token));
        await waitingFor(server, database);
        assert.equal(await free('queue.platform_step', step.id), false, name);
        // Those that fail or go with the run are held before it too, and no others are.
        assert.equal(
          await free('queue.platform_step', leased.id),
          !['fail', 'drop'].includes(name),
          name,
        );
        await other.query('ROLLBACK');
        assert.notEqual(await first, 'gone', name);
        await client.query('ROLLBACK');

        // As long as its caller does, and no longer.
        await other.query('BEGIN');
        await other.query(`SELECT FROM identity.platform_job WHERE id = '${job}' FOR SHARE`);
        await start();
        await client.query("SET LOCAL lock_timeout = '50ms'");
        await assert.rejects(
          answerTo(client, call(step.id, step.token)),
          { code: notInTime },
          name,
        );
        await client.query('ROLLBACK');
        await other.query('ROLLBACK');
        assert.deepEqual(all(database), before, name);

        // The step is another's: the end waits for it, has touched nothing else, and judges it
        // as it has become.
        await other.query('BEGIN');
        await other.query(
          `UPDATE queue.platform_step SET lease_hash = sha256('of the next worker') WHERE id = '${step.id}'`,
        );
        await start();
        const second = answerTo(client, call(step.id, step.token));
        await waitingFor(server, database);
        assert.equal(await free('identity.platform_job', job), true, name);
        assert.equal(await free('queue.platform_step', leased.id), true, name);
        await other.query('COMMIT');
        const now = all(database);
        assert.equal(await second, 'gone', name);
        await client.query('COMMIT');
        assert.deepEqual(all(database), now, name);
        noSteps(database);
      }
    }),
  );
});

test('platform step end: a run is never done with a step that waits, whoever comes first [ADR-014, ADR-055, LD-198]', async () => {
  await eachSort((of, database, client) =>
    on(database, async (scheduler) => {
      const started = async (run: string): Promise<{ job: string; step: Taken }> => {
        const { answer, job } = await enqueue(scheduler, of, run, 1);
        assert.equal(answer, 'queued');
        const [step] = await take(client);
        assert.ok(step);
        return { job, step };
      };
      const left = (job: string): number =>
        stepsLeft(database, `platform_job_id = '${job}'`).length;

      // The end first: whoever queues waits, and finds the run over.
      const ended = await started('first');
      await begin(client, of, ended.step);
      assert.equal(await finish(client, ended.step), 'job_done');
      await scheduler.query('BEGIN');
      let queued = wordFor(scheduler, of, 'first', 2);
      await waitingFor(server, database);
      await client.query('COMMIT');
      assert.equal(await queued, 'ended');
      await scheduler.query('COMMIT');
      assert.deepEqual([jobOf(database, ended.job), left(ended.job)], ['done and over', 0]);

      // The end first, and undone: the step goes in.
      const { job, step } = await started('second');
      await begin(client, of, step);
      assert.equal(await finish(client, step), 'job_done');
      await scheduler.query('BEGIN');
      queued = wordFor(scheduler, of, 'second', 2);
      await waitingFor(server, database);
      await client.query('ROLLBACK');
      assert.equal(await queued, 'queued');

      // Whoever queues first: the end waits to their commit, and counts the new step.
      await begin(client, of, step);
      const end = finish(client, step);
      await waitingFor(server, database);
      await scheduler.query('COMMIT');
      assert.equal(await end, 'finished');
      await client.query('COMMIT');
      assert.deepEqual([jobOf(database, job), left(job)], ['running', 1]);
    }),
  );
});

test('platform step end: a step that is queued while its run fails stays in it, opens nothing and is removed [ADR-014, ADR-055, LD-198]', async () => {
  await eachSort((of, database, client) =>
    on(database, async (scheduler) => {
      const { job } = await enqueue(scheduler, of, 'a run', 1);
      const [step] = await take(client);
      assert.ok(step);
      await begin(client, of, step);
      // The run is held and a step goes in that is there, the one that is ending: had the end
      // written it before it had the run, each would wait for the other.
      await scheduler.query('BEGIN');
      assert.equal(await wordFor(scheduler, of, 'a run', 2), 'queued');
      const failed = fail(client, step);
      await waitingFor(server, database);
      assert.equal(await wordFor(scheduler, of, 'a run', 1), 'there');
      await scheduler.query('COMMIT');
      assert.equal(await failed, 'failed');
      await client.query('COMMIT');
      assert.equal(jobOf(database, job), 'failed and over');
      const after = jobRow(database, job);

      const [stray] = await take(client);
      assert.ok(stray);
      assert.deepEqual(stepsLeft(database, "state = 'ready'"), [stray.id]);
      assert.equal(await wordOf(client, stray), 'ended');
      assert.equal(await drop(client, stray), 'removed');
      assert.deepEqual(stepsLeft(database), [step.id]);
      assert.deepEqual(jobRow(database, job), after);
    }),
  );
});

test('platform job drop: of a run that ended the step goes, and what waits in it [ADR-014, SR-P2-038, LD-198]', async () => {
  await eachSort((of, database, client) =>
    on(database, async (runs) => {
      const other = oneMoreRun(server, database, of);
      const kept = [
        ...putIn(database, of, other, 1, late),
        ...putIn(database, 2, runOf(2), 1, late),
      ];
      for (const state of overStates) {
        const job = oneMoreRun(server, database, of);
        const [step, leased, held] = await taken(client, database, of, 3, { job });
        assert.ok(step && leased && held);
        putIn(database, of, job, 2, late);
        // One that failed before stays for whoever looks into it, and so does one that runs.
        kept.push(...putIn(database, of, job, 1, crashedAlready), held.id);
        await begin(runs, of, held);
        endRun(database, job, state);
        const isKept = `id::text = ANY ('{${kept.join(',')}}')`;
        const [before, keptRows] = [jobRow(database, job), all(database, isKept)];
        // In the transaction in which the opener said so, as a worker does it.
        await client.query('BEGIN');
        assert.equal(await wordOf(client, step), 'ended');
        assert.equal(await drop(client, step), 'removed', state);
        assert.equal(await drop(client, step), 'gone', 'a second one');
        await client.query('COMMIT');
        assert.deepEqual(jobRow(database, job), before);
        assert.deepEqual(stepsLeft(database), [...kept].sort());
        assert.deepEqual(all(database, isKept), keptRows);
        for (const gone of [step, leased]) {
          assert.equal(await wordOf(client, gone), 'gone');
          assert.deepEqual(await extend(client, [gone]), [{ id: gone.id, answer: 'gone' }]);
          assert.equal(await drop(client, gone), 'gone');
        }
        // The one that ran removes itself.
        await runs.query('COMMIT');
        assert.equal(await wordOf(runs, held), 'ended');
        assert.equal(await drop(runs, held), 'removed');
        kept.pop();
        assert.deepEqual(stepsLeft(database), [...kept].sort());
      }
      assert.equal(jobOf(database, other), 'queued');
    }),
  );
});

test('platform job drop: a run that has not ended loses nothing, and its step is taken again [ADR-014, SR-P2-014, LD-198]', async () => {
  await eachSort(async (of, database, client) => {
    for (const state of ['queued', 'running']) {
      const job = oneMoreRun(server, database, of, { state });
      const [step] = await taken(client, database, of, 2, { job });
      assert.ok(step);
      putIn(database, of, job, 1, late);
      putIn(database, of, job, 1, crashedAlready);
      const before = all(database);
      assert.equal(await drop(client, step), 'not_ended', state);
      assert.deepEqual(all(database), before, state);
      server.sql(
        database,
        `UPDATE queue.platform_step SET lease_until = now() - interval '1 second' WHERE id = '${step.id}'`,
      );
      const [again] = await take(client);
      assert.ok(again);
      assert.equal(again.id, step.id);
      assert.equal(await drop(client, step), 'gone', state);
      assert.equal(await inStep(client, of, again, () => finish(client, again)), 'finished');
      noSteps(database);
    }
  });
});

test('platform job drop: with a scope open nothing goes, and nothing is told of the step [ADR-014, ADR-002, LD-198]', async () => {
  await eachSort(async (of, database, client) => {
    const step = await one(client, database, of);
    const refused = async (what: string): Promise<void> => {
      const start = await readsOf(client);
      for (const call of [dropping(step.id, step.token), dropping(uuid(999_999), step.token)]) {
        await client.query('SAVEPOINT asked');
        await assert.rejects(
          client.query(call),
          {
            code: underWay,
            message: 'a step of an ended job is removed where no scope was opened',
          },
          what,
        );
        await client.query('ROLLBACK TO asked');
      }
      assert.deepEqual(await readsOf(client), start, 'no step was read');
    };
    // The scope of the step itself: it has another way to its end.
    if (of > 0) {
      await inTransaction(client, async () => {
        assert.equal(await wordOf(client, step), 'opened');
        await refused('opened');
      });
    }
    endRun(database, runOf(of), 'done');
    const before = all(database);
    for (const kind of ['job', 'staff', 'portal', 'operator', 'platform', 'link']) {
      await inTransaction(client, async () => {
        await writeScope(client, kind);
        await refused(kind);
      });
    }
    assert.deepEqual(all(database), before);
    assert.equal(await drop(client, step), 'removed', 'the control');
  });
});

test('platform job drop: one that removes nothing keeps nobody from the other steps of the run, nor from the run [ADR-014, ADR-055, LD-198]', async () => {
  await eachSort((of, database, client) =>
    on(database, async (other) => {
      const job = runOf(of);
      const [step, leased] = await taken(client, database, of, 2, { job });
      assert.ok(step && leased);
      const [due = ''] = putIn(database, of, job);
      const [later = ''] = putIn(database, of, job, 1, late);
      // The run is another's: a drop that has nothing to remove does not wait for it.
      await other.query('BEGIN');
      await other.query(`SELECT FROM identity.platform_job WHERE id = '${job}' FOR UPDATE`);
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout = '50ms'");
      assert.equal(await drop(client, step), 'not_ended');
      await other.query('ROLLBACK');
      // It is still open, and holds its own step alone.
      assert.equal(await canLock(server, database, 'identity.platform_job', job), true);
      assert.equal(await canLock(server, database, 'queue.platform_step', step.id), false);
      assert.deepEqual(
        (await take(other)).map(({ id }) => id),
        [due],
      );
      assert.deepEqual(await extend(other, [leased]), [{ id: leased.id, answer: 'extended' }]);
      assert.equal(await inStep(other, of, leased, () => fail(other, leased)), 'failed');
      for (const id of [due, later]) {
        assert.equal(stepOf(database, id)?.failed_code, 'job_ended');
      }
      assert.deepEqual(stepsLeft(database, "state = 'ready'"), [step.id]);
      await client.query('COMMIT');
      assert.equal(await drop(client, step), 'removed');
    }),
  );
});

test('platform job drop: whether the run has ended is read as it is committed, and once more when it is held [ADR-014, ADR-055, LD-198]', async () => {
  await eachSort((of, database, client) =>
    on(database, async (other) => {
      const ends = (job: string): string =>
        `UPDATE identity.platform_job SET state = 'failed', finished_at = now() WHERE id = '${job}'`;
      for (const isKept of [true, false]) {
        const job = oneMoreRun(server, database, of);
        const [step] = await taken(client, database, of, 2, { job });
        assert.ok(step);
        const before = stepsLeft(database);
        // An end that is not committed is none yet, and is not waited for.
        await other.query('BEGIN');
        await other.query(ends(job));
        assert.equal(await drop(client, step), 'not_ended');
        await other.query(isKept ? 'COMMIT' : 'ROLLBACK');
        assert.deepEqual(stepsLeft(database), before);
        assert.equal(await drop(client, step), isKept ? 'removed' : 'not_ended');
        assert.deepEqual(stepsLeft(database), isKept ? [] : before);
        noSteps(database);
      }
      // No role but a superuser opens an ended run again. Should one do so while the drop waits
      // for the run, its steps are work that is to be done.
      const job = oneMoreRun(server, database, of, { state: 'failed' });
      const [step] = await taken(client, database, of, 3, { job });
      assert.ok(step);
      const before = stepsLeft(database);
      await other.query('BEGIN');
      await other.query(
        `UPDATE identity.platform_job SET state = 'running', finished_at = NULL WHERE id = '${job}'`,
      );
      const dropped = drop(client, step);
      await waitingFor(server, database);
      await other.query('COMMIT');
      assert.equal(await dropped, 'not_ended');
      assert.deepEqual(stepsLeft(database), before);
    }),
  );
});

test('platform job drop: one that is undone changes nothing [ADR-014, LD-198]', async () => {
  await eachSort(async (of, database, client) => {
    const job = oneMoreRun(server, database, of, { state: 'failed' });
    const [step] = await taken(client, database, of, 3, { job });
    assert.ok(step);
    const before = all(database);
    await inTransaction(client, async () => {
      assert.equal(await drop(client, step), 'removed');
    });
    assert.deepEqual(all(database), before);
  });
});

test('platform job drop: many steps of an ended run that go at once leave nothing, in many rounds [ADR-014, ADR-055, LD-198]', async () => {
  await eachSort((of, database, a) =>
    on(database, (b) =>
      on(database, async (c) => {
        for (let round = 0; round < 10; round += 1) {
          const job = oneMoreRun(server, database, of);
          const steps = await taken(a, database, of, 3, { job });
          putIn(database, of, job, 2, late);
          endRun(database, job, 'stopped');
          const answers = await Promise.all(
            [a, b, c].map((client, at) => {
              const step = steps[at];
              assert.ok(step);
              return drop(client, step);
            }),
          );
          assert.ok(answers.includes('removed'));
          assert.ok(answers.every((answer) => ['removed', 'gone'].includes(String(answer))));
          assert.deepEqual(stepsLeft(database), []);
        }
      }),
    ),
  );
});

test('platform job settle: a run whose only step crashed for good fails, by the take or by the sweep [ADR-014, LD-191, LD-198]', async () => {
  await eachSort(async (of, database, client) => {
    assert.equal(await settle(client), 0);
    const job = runOf(of);
    putIn(database, of, job, 1, { crashes: '5' });
    assert.deepEqual(await take(client), []);
    const steps = rowsOf(server, database, 'SELECT * FROM queue.platform_step');
    assert.equal(steps[0]?.failed_code, 'crashes_used_up');
    const before = jobRow(database, job);
    assert.equal(before.state, 'queued');
    await client.query('BEGIN');
    const from = await moment(client);
    assert.equal(await settle(client), 1);
    const to = await moment(client);
    await client.query('COMMIT');
    const now = jobRow(database, job);
    assert.deepEqual(now, { ...before, state: 'failed', finished_at: now.finished_at });
    assert.ok(endedBetween(database, job, [from, to]), 'at the call, and not when it began');
    assert.deepEqual(rowsOf(server, database, 'SELECT * FROM queue.platform_step'), steps);
    assert.equal(jobOf(database, runOf(2)), 'queued', 'one without a failed step');
    assert.equal(await settle(client), 0, 'once');
    assert.deepEqual(jobRow(database, job), now);

    // One that runs, and ended by the sweep. No scope is asked.
    const next = oneMoreRun(server, database, of, { state: 'running' });
    putIn(database, of, next, 1, { crashes: '5' });
    const { rows } = await client.query<{ swept: number }>('SELECT queue.sweep(10) AS swept');
    assert.equal(rows[0]?.swept, 1);
    assert.equal(await settle(client), 1);
    assert.equal(jobOf(database, next), 'failed and over');
  });
});

test('platform job settle: a run that ended, one without a step and one with a step that waits are left, and so are the jobs of the firms [ADR-014, SR-P2-038, LD-198]', async () => {
  await eachSort(async (of, database, client) => {
    for (const state of overStates) {
      putIn(database, of, oneMoreRun(server, database, of, { state }), 1, crashedAlready);
    }
    oneMoreRun(server, database, of);
    put(server, database, {
      of: 1,
      more: { job_id: `'${oneMoreJob(server, database, 1)}'`, ...crashedAlready },
    });
    const mixed = oneMoreRun(server, database, of);
    putIn(database, of, mixed, 3, crashedAlready);
    const steps = putIn(database, of, mixed, 2);
    const before = all(database);
    assert.equal(await settle(client), 0);
    assert.deepEqual(all(database), before);

    // What waits runs, under a lease too, and the run fails after the last of it.
    const running = await take(client);
    assert.deepEqual(
      running.map(({ id }) => id),
      steps,
    );
    for (const step of running) {
      assert.equal(await settle(client), 0);
      assert.equal(await inStep(client, of, step, () => finish(client, step)), 'finished');
      assert.equal(jobOf(database, mixed), 'running');
    }
    assert.equal(await settle(client), 1);
    assert.equal(jobOf(database, mixed), 'failed and over');
  });
});

test('platform job settle: with a scope open no run is settled, read or told of, whatever its kind [ADR-014, ADR-002, SR-P2-014, LD-202]', async () => {
  await eachSort(async (of, database, client) => {
    putIn(database, of, runOf(of), 1, crashedAlready);
    const before = all(database);
    for (const kind of ['job', 'staff', 'portal', 'operator', 'platform', 'link']) {
      await inTransaction(client, async () => {
        await writeScope(client, kind);
        const start = await readsOf(client);
        await client.query('SAVEPOINT asked');
        await assert.rejects(
          client.query('SELECT queue.platform_job_settle(10)'),
          { code: underWay, message: 'jobs are settled where no scope is open' },
          kind,
        );
        await client.query('ROLLBACK TO asked');
        assert.deepEqual(await readsOf(client), start, 'no run was read');
      });
    }
    assert.deepEqual(all(database), before);
    const { rows } = await client.query('SELECT queue.platform_job_settle(10) AS settled');
    assert.deepEqual(rows, [{ settled: 1 }], 'the control');
  });
});

test('platform job settle: a run that is being queued into is passed over, and settled when it is time [ADR-014, ADR-055, LD-198]', async () => {
  await eachSort((of, database, client) =>
    on(database, async (scheduler) => {
      const crashes = async (run: string): Promise<string> => {
        const { job } = await enqueue(scheduler, of, run, 1);
        server.sql(
          database,
          `UPDATE queue.platform_step SET crashes = max_crashes WHERE platform_job_id = '${job}'`,
        );
        assert.deepEqual(await take(client), []);
        return job;
      };
      const job = await crashes('a run');
      const other = await crashes('another');
      await client.query("SET lock_timeout = '50ms'");
      // Undone: the next call finds it as it was. The one beside it is not kept waiting.
      await scheduler.query('BEGIN');
      assert.equal(await wordFor(scheduler, of, 'a run', 2), 'queued');
      assert.equal(await settle(client), 1);
      assert.equal(jobOf(database, other), 'failed and over');
      await scheduler.query('ROLLBACK');
      // Kept: its new step runs first.
      await scheduler.query('BEGIN');
      assert.equal(await wordFor(scheduler, of, 'a run', 2), 'queued');
      assert.equal(await settle(client), 0);
      await scheduler.query('COMMIT');
      assert.equal(await settle(client), 0);
      const [step] = await take(client);
      assert.ok(step);
      assert.equal(await inStep(client, of, step, () => finish(client, step)), 'finished');
      // The settling first: whoever queues waits, and finds the run over.
      await client.query('BEGIN');
      assert.equal(await settle(client), 1);
      await scheduler.query('BEGIN');
      const queued = wordFor(scheduler, of, 'a run', 3);
      await waitingFor(server, database);
      await client.query('COMMIT');
      assert.equal(await queued, 'ended');
      await scheduler.query('COMMIT');
      assert.equal(jobOf(database, job), 'failed and over');
    }),
  );
});

test('platform job settle: a step that was queued, or an end, between its look and its lock is seen [ADR-014, ADR-055, LD-198]', async () => {
  await eachSort(async (of, database, client) => {
    // Whoever reads a step as the owner of the queue waits here while a test holds the lock: so
    // the settling stands still after it began to look and before it has a run.
    server.sql(
      database,
      `CREATE FUNCTION platform.pause_for_test() RETURNS boolean LANGUAGE plpgsql VOLATILE SECURITY DEFINER
         SET search_path = pg_catalog, pg_temp AS $$ BEGIN PERFORM pg_advisory_xact_lock_shared(4711); RETURN true; END $$;
       GRANT EXECUTE ON FUNCTION platform.pause_for_test() TO ${queueOwner};
       ALTER POLICY ${queueOwner}_select ON queue.platform_step USING (platform.pause_for_test())`,
    );
    await on(database, async (other) => {
      const meanwhile = async (change: () => void): Promise<unknown> => {
        await other.query('SELECT pg_advisory_lock(4711)');
        const settled = settle(client);
        await waitingFor(server, database);
        change();
        await other.query('SELECT pg_advisory_unlock(4711)');
        return await settled;
      };
      const job = oneMoreRun(server, database, of);
      putIn(database, of, job, 1, crashedAlready);
      assert.equal(await meanwhile(() => putIn(database, of, job)), 0);
      assert.equal(jobOf(database, job), 'queued');
      server.sql(database, `DELETE FROM queue.platform_step WHERE state = 'ready'`);
      assert.equal(await meanwhile(() => endRun(database, job, 'stopped')), 0);
      assert.equal(jobOf(database, job), 'stopped and over');
      putIn(database, of, oneMoreRun(server, database, of), 1, crashedAlready);
      assert.equal(await meanwhile(() => undefined), 1, 'the control');
    });
  });
});

test('platform job settle: as many as it is told, each by one call alone [ADR-014, ADR-055, LD-198]', async () => {
  await eachSort((of, database, client) =>
    on(database, async (other) => {
      // The first in the order still has a step that waits, and takes nobody's place.
      const mixed = oneMoreRun(server, database, of);
      putIn(database, of, mixed, 1, crashedAlready);
      putIn(database, of, mixed, 1, late);
      const runs = Array.from({ length: 7 }, () => oneMoreRun(server, database, of));
      for (const run of runs) putIn(database, of, run, 1, crashedAlready);
      const failed = (): number =>
        runs.filter((run) => jobOf(database, run) === 'failed and over').length;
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
      assert.equal(jobOf(database, mixed), 'queued');
    }),
  );
});

test('platform step end: a run that the schedule starts again by itself ends as any other, and stays so [ADR-014, FR-P2-070, LD-198]', async () => {
  await eachSort(async (of, database, client) => {
    const started = async (): Promise<{ job: string; before: Row; step: Taken }> => {
      const job = oneMoreRun(server, database, of, { recurring: true });
      return { job, before: jobRow(database, job), step: await one(client, database, of, { job }) };
    };
    for (const [end, state] of [
      [finish, 'done'],
      [fail, 'failed'],
    ] as const) {
      const { job, before, step } = await started();
      await inStep(client, of, step, () => end(client, step));
      const now = jobRow(database, job);
      assert.deepEqual(now, { ...before, state, finished_at: now.finished_at });
      assert.equal(before.recurring, true);
    }
    noSteps(database);
    const dropped = await started();
    assert.equal(await drop(client, dropped.step), 'not_ended');
    endRun(database, dropped.job, 'done');
    assert.equal(await drop(client, dropped.step), 'removed');
    const { job } = await started();
    server.sql(
      database,
      `UPDATE queue.platform_step SET crashes = max_crashes, lease_until = now() - interval '1 second'`,
    );
    assert.deepEqual(await take(client), []);
    assert.equal(await settle(client), 1);
    assert.equal(jobOf(database, job), 'failed and over');
  });
});

/** What a worker, the scheduler or the taker does in one transaction, a statement at a time. */
type Statement = (client: Client) => Promise<unknown>;
type Act = (of: number, run: string, step: Taken) => Statement[];
const ending =
  (end: (client: Client, step: Proof) => Promise<unknown>): Act =>
  (of, _, step) => [
    async (client) => {
      assert.equal(await wordOf(client, step), opened(of));
    },
    (client) => end(client, step),
  ];
/** The acts of this file. Those after them are here for what they do beside one of these. */
const own: [string, Act][] = [
  ['finish', ending(finish)],
  ['retry', ending(retry)],
  ['fail', ending(fail)],
  // Of a run that ended a moment before, whatever the other act had begun by then: of one that
  // has not, a drop holds no more than its step.
  [
    'drop',
    (_, __, step) => [
      (client) =>
        client.query(
          `UPDATE identity.platform_job SET state = 'stopped', finished_at = now()
            WHERE id = $1 AND state IN ('queued', 'running')`,
          [step.job],
        ),
      (client) => client.query('COMMIT; BEGIN'),
      async (client) => {
        assert.match(String(await drop(client, step)), /^(?:removed|gone)$/);
      },
    ],
  ],
  ['settle', () => [(client) => settle(client)]],
];
const acts: [string, Act][] = [
  ...own,
  ['take', () => [(client) => take(client)]],
  ['extend', (_, __, step) => [(client) => extend(client, [step])]],
  ['sweep', () => [(client) => client.query('SELECT queue.sweep(10)')]],
  // A new step, and then the two that are there, of which the other act may be ending one.
  [
    'enqueue',
    (of, run) => [3, 1, 2].map((subject) => (client) => enqueue(client, of, run, subject)),
  ],
  ['open', (_, __, step) => [(client) => wordOf(client, step)]],
];

interface Player {
  client: Client;
  left: Statement[];
  isWaiting: boolean;
  error?: DatabaseError;
}
/**
 * Plays the statements of each in turn, one of the first, one of the second and so on, to the
 * end of both. One that waits for a lock is left waiting, and the other goes on; `release` is
 * done once, when neither can or when both have ended.
 */
async function played(
  watch: Client,
  database: string,
  players: Player[],
  release: () => Promise<unknown>,
): Promise<void> {
  const started = Date.now();
  let isHeld = true;
  /** Whether every statement that has not ended waits for a lock, as far as the server says. */
  const isStill = async (): Promise<boolean> => {
    assert.ok(Date.now() - started < 30_000, 'they come to no end');
    const { rows } = await watch.query<{ count: number }>(
      `SELECT count(*)::integer AS count FROM pg_stat_activity
          WHERE datname = $1 AND wait_event_type = 'Lock'`,
      [database],
    );
    return (rows[0]?.count ?? 0) >= players.filter(({ isWaiting }) => isWaiting).length;
  };
  while (players.some(({ left, isWaiting }) => isWaiting || left.length > 0)) {
    let hasMoved = false;
    for (const player of players) {
      const next = player.isWaiting ? undefined : player.left.shift();
      if (next === undefined) continue;
      hasMoved = true;
      player.isWaiting = true;
      void next(player.client).then(
        () => {
          player.isWaiting = false;
        },
        (error: unknown) => {
          player.error = error as DatabaseError;
          player.left = [];
          player.isWaiting = false;
        },
      );
      while (!(await isStill()));
    }
    if (hasMoved) continue;
    if (isHeld) await release();
    isHeld = false;
    while (!(await isStill()));
  }
  if (isHeld) await release();
}

test('platform step end: whatever two do in one run at once, neither waits for ever, and the run is never done with a step that waits [ADR-055, ADR-014, LD-198]', async (t) => {
  await eachSort((of, database, a) =>
    on(database, (b) =>
      on(database, (holder) =>
        on('postgres', async (watch) => {
          let pairs = 0;
          for (const [at, [firstName, first]] of acts.entries()) {
            for (const [secondAt, [secondName, second]] of acts.entries()) {
              if (at >= own.length && secondAt >= own.length) continue;
              // Each goes on by itself as far as it can, in both orders; or both come to wait for the
              // run with whatever they hold by then.
              for (const isHeld of secondAt < at ? [false] : [false, true]) {
                pairs += 1;
                const what = `${String(of)}: ${firstName}, ${secondName}, ${String(isHeld)}`;
                const run = `run ${String(pairs)}`;
                const { job } = await enqueue(holder, of, run, 1);
                await enqueue(holder, of, run, 2);
                const handed = await take(a);
                const [ofA, ofB] = rowsOf(
                  server,
                  database,
                  'SELECT id FROM queue.platform_step ORDER BY subject_id',
                ).map(({ id }) => handed.find((step) => step.id === id));
                assert.ok(ofA && ofB);
                // One more waits, one has used its crashes up, and one has failed.
                putIn(database, of, job);
                putIn(database, of, job, 1, { crashes: '5' });
                putIn(database, of, job, 1, crashedAlready);

                if (isHeld) {
                  await holder.query('BEGIN');
                  await holder.query(
                    `SELECT FROM identity.platform_job WHERE id = '${job}' FOR NO KEY UPDATE`,
                  );
                }
                const players = (
                  [
                    [a, first(of, run, ofA)],
                    [b, second(of, run, ofB)],
                  ] as const
                ).map(([client, statements]): Player => ({
                  client,
                  left: [...statements, (last) => last.query('COMMIT')],
                  isWaiting: false,
                }));
                await Promise.all([a.query('BEGIN'), b.query('BEGIN')]);
                await played(watch, database, players, () =>
                  holder.query(isHeld ? 'COMMIT' : 'SELECT 1'),
                );
                assert.deepEqual(
                  players.map(({ error }) => error?.message),
                  [undefined, undefined],
                  what,
                );
                if (jobOf(database, job) === 'done and over') {
                  assert.deepEqual(stepsLeft(database, "state = 'ready'"), [], what);
                }
                noSteps(database);
              }
            }
          }
          t.diagnostic(`${String(of)}: ${String(pairs)} pairs`);
        }),
      ),
    ),
  );
});

const names = [
  'platform_job_drop',
  'platform_job_settle',
  'platform_step_fail',
  'platform_step_finish',
  'platform_step_retry',
];

test('platform step end: the taker settles, and no other login or owner ends, removes or settles anything [ADR-014, ADR-003, SR-P2-014, LD-198]', async () => {
  await eachSort(async (of, database, client) => {
    const step = await one(client, database, of);
    const calls = [
      ...[...ends.map(([, call]) => call), dropping].map((call) => call(step.id, step.token)),
      settling(1),
    ];
    const answers = async (as: Client): Promise<(string | number)[]> => {
      const given: (string | number)[] = [];
      for (const call of calls) given.push(await attempt(as, call));
      return given;
    };
    const refused = calls.map(() => notPermitted);
    // The settling is the last of them.
    const settles = [...refused.slice(0, -1), 1];
    const expected = (name: string) => (name === 'rcm_queue' ? settles : refused);
    for (const { name } of [...logins, ...owners].filter((role) => role.name !== queueOwner)) {
      await inTransaction(client, async () => {
        await client.query(`SET LOCAL ROLE ${name}`);
        assert.deepEqual(await answers(client), expected(name), name);
      });
    }
    // The logins themselves, too, and not only a superuser that takes their name.
    for (const { name } of logins) {
      await connected(server.url(database, name), (login) =>
        inTransaction(login, async () => {
          await login.query('SET TRANSACTION READ WRITE');
          assert.deepEqual(await answers(login), expected(name), name);
        }),
      );
    }
    // Their owner alone, and with no more than its rights.
    await inTransaction(client, async () => {
      if (of > 0) await writeScope(client, 'platform');
      await client.query(`SET LOCAL ROLE ${queueOwner}`);
      assert.equal(await finish(client, step), 'job_done');
    });
    assert.equal(
      server.sql(
        database,
        `SELECT p.proname || ': ' || pg_get_function_result(p.oid) || ' ' || p.provolatile::text || ' '
                || p.prosecdef || ' ' || coalesce(p.proacl::text, '') || ' ' || array_to_string(p.proconfig, '; ')
           FROM pg_proc p
          WHERE p.pronamespace = 'queue'::regnamespace AND p.proname = ANY ('{${names.join(',')}}')
          ORDER BY p.proname`,
      ),
      names
        .map((name) => {
          const isSettling = name === 'platform_job_settle';
          return [
            `${name}: ${isSettling ? 'integer' : 'text'} v true {${queueOwner}=X/${queueOwner}${isSettling ? `,rcm_queue=X/${queueOwner}` : ''}} search_path=pg_catalog, pg_temp`,
            'enable_seqscan=off',
            ...(isSettling ? ['enable_sort=off'] : []),
            'plan_cache_mode=force_custom_plan',
          ].join('; ');
        })
        .join('\n'),
    );
  });
  assert.deepEqual(
    functions
      .filter(({ name }) => names.includes(name.replace('queue.', '')))
      .map(({ name, arguments: types, owner, definer, execute }) =>
        [name, ...types, owner, definer, ...execute].join(' '),
      )
      .sort(),
    [
      `queue.platform_job_drop uuid bytea ${queueOwner} true`,
      `queue.platform_job_settle integer ${queueOwner} true rcm_queue`,
      `queue.platform_step_fail uuid bytea ${queueOwner} true`,
      `queue.platform_step_finish uuid bytea ${queueOwner} true`,
      `queue.platform_step_retry uuid bytea integer boolean ${queueOwner} true`,
    ],
  );
});

test('catalogue: an end of a platform step that is changed, given away or gone is reported [ADR-014, ADR-005, LD-198]', async () => {
  const database = await madeQueue(server);
  assert.deepEqual(await catalogueDifferences(server.url(database)), []);
  server.sql(
    database,
    `GRANT EXECUTE ON FUNCTION queue.platform_step_finish TO rcm_application;
     GRANT EXECUTE ON FUNCTION queue.platform_job_drop TO rcm_emergency;
     GRANT EXECUTE ON FUNCTION queue.platform_job_settle TO rcm_application;
     CREATE OR REPLACE FUNCTION queue.platform_step_retry(step uuid, token bytea, wait_seconds integer, counted boolean)
       RETURNS text LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, pg_temp RETURN 'waits';
     DROP FUNCTION queue.platform_step_fail`,
  );
  assert.deepEqual(await catalogueDifferences(server.url(database)), [
    'queue.platform_job_drop(uuid,bytea): rcm_emergency may execute it, and functions.ts does not say so',
    'queue.platform_job_settle(integer): rcm_application may execute it, and functions.ts does not say so',
    'queue.platform_step_fail(uuid,bytea): declared in functions.ts and not in the database',
    'queue.platform_step_finish(uuid,bytea): rcm_application may execute it, and functions.ts does not say so',
    'queue.platform_step_retry(uuid,bytea,integer,boolean): its definition is not the one in function-bodies.json',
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
    .filter((node) => ['platform_step', 'platform_job'].includes(node['Relation Name'] ?? ''))
    .filter((node) => node['Node Type'].includes('Scan'));
}
const isIndexed = /^(?:Index (?:Only )?Scan|Bitmap Heap Scan)$/;
/** How many rows of the table a node has looked at in all. */
const looked = (node: Node): number =>
  (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0)) * node['Actual Loops'];
const analysed = 'ANALYZE queue.platform_step; ANALYZE identity.platform_job';

test('platform step end: a run with 10,000 steps that wait ends as a whole, and no step of another is read [ADR-014, NFR-PERF, LD-198]', async (t) => {
  for (const known of ['as it is', 'empty', 'one large run'] as const) {
    await eachSort(async (of, database, client) => {
      const sort = `${known}, ${of === 0 ? 'no firm' : 'a firm'}`;
      // What the server knows is of a moment before: of the empty table, with the plans that a
      // session made then, or of the time when one run had all the steps.
      if (known === 'empty') {
        await client.query(analysed);
        for (let round = 0; round < 8; round += 1) {
          for (const [, call] of [...ends, ['drop', dropping] as const]) {
            assert.equal(await answerTo(client, call(uuid(1), Buffer.alloc(32))), 'gone');
          }
        }
      }
      const job = runOf(of);
      // None of these is the first of its run, which any index finds by one look.
      const [, failed, back, finished] = await taken(client, database, of, 4);
      assert.ok(failed && back && finished);
      putIn(database, of, job, 10_000, late);
      if (known === 'one large run') server.sql(database, analysed);
      const other = oneMoreRun(server, database, of);
      putIn(database, of, other, 10_000, late);
      server.sql(
        database,
        `INSERT INTO identity.platform_job (purpose, run_key, concerned_firm_id, state, recurring)
         SELECT 'metering', sha256(uuid_send(gen_random_uuid())), concerned_firm_id, 'queued', false
           FROM identity.platform_job, generate_series(1, 2000) WHERE id = '${job}';
         ${known === 'as it is' ? analysed : 'SELECT 1'}`,
      );
      const watched = async (
        [name, call]: readonly [string, Ending],
        step: Taken,
        answer: string,
        most: number,
      ): Promise<void> => {
        await client.query('BEGIN');
        if (name !== 'drop') assert.equal(await wordOf(client, step), opened(of));
        const read = await readsIn(client, async () => {
          assert.equal(await answerTo(client, call(step.id, step.token)), answer);
        });
        await client.query('ROLLBACK');
        assert.ok(read.length > 1);
        for (const node of read) {
          const what = `${sort} ${answer} ${JSON.stringify(node)}`;
          assert.match(node['Node Type'], isIndexed, what);
          // The envelope of the step itself is one row, whatever else is read.
          assert.ok(
            looked(node) <= (node.Filter?.includes('lease_hash') === true ? 1 : most),
            what,
          );
        }
      };
      const [finishes, goesBack, fails] = ends;
      assert.ok(finishes && goesBack && fails);
      await watched(finishes, finished, 'finished', 1);
      await watched(goesBack, back, 'waits', 1);
      await watched(fails, failed, 'failed', 10_004);
      endRun(database, job, 'stopped');
      await watched(['drop', dropping], failed, 'removed', 10_004);

      const timed = async (what: string, work: () => Promise<unknown>): Promise<void> => {
        const started = performance.now();
        await work();
        t.diagnostic(`${sort}: ${what} in ${(performance.now() - started).toFixed(0)} ms`);
      };
      await timed('10,003 others removed', () =>
        inTransaction(client, async () => {
          assert.equal(await drop(client, failed), 'removed');
        }),
      );
      server.sql(
        database,
        `UPDATE identity.platform_job SET state = 'queued', finished_at = NULL WHERE id = '${job}'`,
      );
      await timed('10,003 others failed', async () => {
        assert.equal(await inStep(client, of, failed, () => fail(client, failed)), 'failed');
      });
      assert.equal(
        server.sql(
          database,
          `SELECT platform_job_id = '${job}', state, failed_code, count(*)
             FROM queue.platform_step GROUP BY 1, 2, 3 ORDER BY 4, 3`,
        ),
        ['t|failed|failures_used_up|1', 'f|ready||10000', 't|failed|job_ended|10003'].join('\n'),
      );
    });
  }
});

test('platform job settle: among 100,000 steps that wait and 1,000 open runs it reads what it settles [ADR-014, NFR-PERF, LD-198]', async (t) => {
  for (const known of ['as it is', 'empty', 'one large run'] as const) {
    const database = await madeQueue(server);
    await on(database, async (client) => {
      if (known === 'empty') {
        await client.query(analysed);
        for (let round = 0; round < 8; round += 1) assert.equal(await settle(client), 0);
      }
      // What the server knows is of a moment before, here too: of the empty tables, or of the
      // time when one run had all the steps.
      // Open runs without a failed step, of which one has very many that wait; and runs that
      // failed before, whose steps stay for a time. Every second run names no firm.
      const large = oneMoreRun(server, database, 0);
      const runs = (count: number, state: string): string =>
        `INSERT INTO identity.platform_job (purpose, run_key, concerned_firm_id, state, recurring, finished_at)
         SELECT 'metering', sha256(uuid_send(gen_random_uuid())), CASE n % 2 WHEN 0 THEN '${firm(1)}'::uuid END,
                '${state}', false, ${state === 'failed' ? 'now()' : 'NULL'}
           FROM generate_series(1, ${String(count)}) AS n RETURNING id, concerned_firm_id AS firm`;
      const stepsOf = (from: string, count: number, state: string): string =>
        `INSERT INTO queue.platform_step (firm_id, platform_job_id, class, runtime, step_kind, subject_kind, subject_id,
                                          step_key, priority, due_at, crashes, failures, max_crashes, max_failures,
                                          state, failed_code, failed_at)
         SELECT j.firm, j.id, 'bulk', 'node', 'sample.run_kind', 'sample', uuidv7(), sha256(uuid_send(gen_random_uuid())),
                5, now(), 0, 0, 5, 3, '${state}', ${state === 'failed' ? "'crashes_used_up', now()" : 'NULL, NULL'}
           FROM ${from} AS j, generate_series(1, ${String(count)})`;
      server.sql(
        database,
        `${stepsOf(`(SELECT '${large}'::uuid AS id, NULL::uuid AS firm)`, 90_000, 'ready')};
         ${known === 'one large run' ? analysed : 'SELECT 1'};
         WITH made AS (${runs(1000, 'running')}) ${stepsOf('made', 10, 'ready')};
         WITH made AS (${runs(20_000, 'failed')}) ${stepsOf('made', 1, 'failed')};
         ${known === 'as it is' ? analysed : 'SELECT 1'}`,
      );
      // With the three that every database here has, and the large one.
      const open = 1004;
      const timed = async (what: string, expected: number): Promise<void> => {
        const started = performance.now();
        assert.equal(await settle(client, 100), expected);
        t.diagnostic(`${known}: ${what} in ${(performance.now() - started).toFixed(1)} ms`);
      };
      const watched = async (expected: number, runsRead: number): Promise<void> => {
        const read = await readsIn(client, () =>
          inTransaction(client, async () => {
            assert.equal(await settle(client, 100), expected);
          }),
        );
        assert.ok(read.length > 2);
        for (const node of read) {
          const what = `${known} ${JSON.stringify(node)}`;
          assert.match(node['Node Type'], isIndexed, what);
          assert.ok(looked(node) <= runsRead, what);
          // Of the steps of a run one look says whether there is one.
          if (node['Relation Name'] === 'platform_step') {
            assert.ok(looked(node) <= node['Actual Loops'], what);
          }
        }
        const used = new Set(read.map((node) => node['Index Name']));
        for (const index of ['platform_job_under_way', 'platform_step_failed']) {
          assert.ok(used.has(index), index);
        }
      };
      await watched(0, open);
      await timed('nothing', 0);
      server.sql(
        database,
        `WITH made AS (${runs(150, 'running')}) ${stepsOf('made', 1, 'failed')};
         ${known === 'as it is' ? analysed : 'SELECT 1'}`,
      );
      await watched(100, open + 150);
      await timed('100 runs', 100);
      await timed('the other 50', 50);
    });
  }
});
