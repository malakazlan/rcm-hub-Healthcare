import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { after, test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { poolerPlace, startServer } from '@rcm/test-db';
import { Client, type DatabaseError } from 'pg';
import { renderBootstrap } from './bootstrap.ts';
import { catalogueDifferences } from './check-catalogue.ts';
import { migrationsFolder } from './files.ts';
import { migrate } from './migrate.ts';
import { renderPooler, renderPoolerUsers } from './pooler.ts';
import { logins, owners } from './roles.ts';
import { attempt, connected, inTransaction } from './test-support/client.ts';
import { kinds as scopeKinds } from './test-support/scope.ts';
import {
  asQueue,
  extend,
  firm,
  kinds,
  madeQueue,
  oneMoreJob,
  oneMoreRun,
  put,
  queueOwner,
  readsOf,
  runOf,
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
const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
const ids = (steps: { id: string }[]): string[] => steps.map(({ id }) => id);
const inOrder = (names: string[]): string[] => [...names].sort();

/** Work as the owner of the queue, with a database of its own. */
const withQueue = async <T>(
  work: (client: Client, database: string) => Promise<T>,
  firms?: number,
): Promise<T> => {
  const database = await madeQueue(server, firms);
  return await asQueue(server.url(database), (client) => work(client, database));
};
/** What a query says, in the transaction of the client. */
const told = async <Row extends object>(client: Client, text: string): Promise<Row[]> =>
  (await client.query<Row>(text)).rows;
/** The moment it is, and not that of the transaction, as PostgreSQL writes it. */
const moment = async (client: Client): Promise<string> =>
  (await told<{ at: string }>(client, 'SELECT clock_timestamp()::text AS at'))[0]?.at ?? '';
/** Whether a lease is of 90 seconds from a moment between two others. */
const leaseBetween = (one: string, other: string): string =>
  `lease_until BETWEEN '${one}'::timestamptz + interval '90 seconds' AND '${other}'::timestamptz + interval '90 seconds'`;
/** Lets a lease run out, as if its time had gone by. */
const runOut = (database: string, steps: string[]): string =>
  server.sql(
    database,
    ['step', 'platform_step']
      .map(
        (table) =>
          `UPDATE queue.${table} SET lease_until = now() - interval '1 second'
            WHERE lease_until IS NOT NULL AND id = ANY ('{${steps.join(',')}}');`,
      )
      .join('\n'),
  );
/** Every row of the queue, to say that nothing changed. */
const all = (database: string): string =>
  server.sql(
    database,
    `SELECT s FROM queue.step s ORDER BY id; SELECT s FROM queue.platform_step s ORDER BY id;
     SELECT class, firm_id, served_at FROM queue.turn ORDER BY 1, 2`,
  );

/** How many sessions of a database wait for a lock comes to the number, or the test ends. */
async function waiting(database: string, count: number): Promise<void> {
  await connected(server.url('postgres'), async (client) => {
    const started = Date.now();
    for (;;) {
      const { rows } = await client.query<{ count: number }>(
        `SELECT count(*)::integer AS count FROM pg_stat_activity
          WHERE datname = $1 AND wait_event_type = 'Lock' AND wait_event = 'advisory'`,
        [database],
      );
      if (rows[0]?.count === count) return;
      assert.ok(Date.now() - started < 3000, 'nobody waits for the lock');
      await pause(10);
    }
  });
}

test('take: a due step is handed out once, with a lease of 90 seconds and a token that is kept as its hash [ADR-014, SR-P2-014]', async () => {
  await withQueue(async (client, database) => {
    const [first, second] = put(server, database, { of: 1, count: 2 });
    await client.query('BEGIN');
    // The lease is from the call, however long the transaction or the wait before it was.
    await client.query('SELECT pg_sleep(0.05)');
    const called = await moment(client);
    const taken = await take(client, { n: 1 });
    const answered = await moment(client);
    const [step] = taken;
    assert.ok(step && taken.length === 1);
    // These six and nothing else: no firm, no subject, no purpose.
    assert.deepEqual(step, {
      id: first,
      side: 'firm',
      job: firm(1),
      class: 'bulk',
      kind: 'sample.kind',
      token: step.token,
    });
    assert.equal(step.token.length, 32);
    assert.deepEqual(
      await told(
        client,
        `SELECT id, crashes, failures, state, ${leaseBetween(called, answered)} AS lease,
                encode(lease_hash, 'hex') AS hash FROM queue.step ORDER BY due_at`,
      ),
      [
        {
          id: first,
          crashes: 1,
          failures: 0,
          state: 'ready',
          lease: true,
          hash: sha256(step.token),
        },
        { id: second, crashes: 0, failures: 0, state: 'ready', lease: null, hash: null },
      ],
    );
    await client.query('COMMIT');
    // Each take is of a transaction of its own.
    const [next] = await take(client);
    assert.ok(next);
    assert.equal(next.id, second);
    assert.notDeepEqual(next.token, step.token);
    assert.deepEqual(await take(client), []);
    // Nobody finds the token anywhere: neither as it is nor as text.
    const kept = all(database);
    for (const form of ['hex', 'base64'] as const) {
      assert.ok(!kept.includes(step.token.toString(form)));
    }
  });
});

test('take: many tokens are all different, in all of their bytes [ADR-014, LD-191]', async () => {
  await withQueue(async (client, database) => {
    put(server, database, { of: 1, count: 100 });
    const tokens = (await take(client, { n: 100 })).map(({ token }) => token);
    assert.equal(new Set(tokens.map((token) => token.toString('hex'))).size, 100);
    // Each of the 256 bits is set in some and not in others: none is of a fixed form.
    for (let bit = 0; bit < 256; bit += 1) {
      const set = tokens.filter((token) => ((token[bit >> 3] ?? 0) >> (bit & 7)) & 1).length;
      assert.ok(set > 0 && set < 100, `bit ${String(bit)} is set in ${String(set)}`);
    }
  });
});

test('take: from the strong source of the server and no other [ADR-014, LD-191]', async () => {
  const database = await madeQueue(server);
  const body = server.sql(
    database,
    "SELECT prosrc FROM pg_proc WHERE oid = 'queue.take(text,text,text[],integer,integer)'::regprocedure",
  );
  // Three for each token: one alone has fewer random bits than a token has.
  assert.equal([...body.matchAll(/uuid_send\(gen_random_uuid\(\)\)/g)].length, 3);
  assert.doesNotMatch(body, /\brandom(?:_normal)?\s*\(|md5|setseed|uuidv7/);
});

test('take: a step that is not due, not asked for, failed, leased or held is not handed out [ADR-014]', async () => {
  await withQueue(async (client, database) => {
    const lease = (until: string): Record<string, string> => ({
      lease_until: until,
      lease_hash: "sha256('invented')",
    });
    for (const platform of [false, true]) {
      const no = (more: Record<string, string>): string[] =>
        put(server, database, { of: 1, platform, more });
      no({ due_at: "now() + interval '1 hour'" });
      no({ class: "'normal'" });
      no({ runtime: "'python'" });
      no({ runtime: "'none'" });
      no({ state: "'failed'", failed_code: "'cancelled'", failed_at: 'now()' });
      no(lease("now() + interval '1 hour'"));
      const before = all(database);
      assert.deepEqual(await take(client), []);
      assert.deepEqual(await take(client, { only: ['sample.other', 'sample.never'] }), []);
      assert.equal(all(database), before);
    }
    // Held by another transaction, with a lease that has run out and with none.
    const held = [
      ...put(server, database, { of: 1 }),
      ...put(server, database, { of: 1, more: lease("now() - interval '1 hour'") }),
      ...put(server, database, { of: 1, platform: true }),
    ];
    await connected(server.url(database), async (other) => {
      await other.query('BEGIN');
      for (const table of ['step', 'platform_step']) {
        await other.query(`SELECT FROM queue.${table} WHERE id = ANY ($1) FOR NO KEY UPDATE`, [
          held,
        ]);
      }
      const [free] = put(server, database, { of: 1 });
      assert.deepEqual(ids(await take(client)), [free]);
      assert.deepEqual(await take(client), []);
      await other.query('ROLLBACK');
    });
    assert.deepEqual(inOrder(ids(await take(client))), inOrder(held));
    // Of the kinds that are asked, one that nobody waits for beside one that somebody does.
    const [other] = put(server, database, { of: 2, more: { step_kind: "'sample.other'" } });
    assert.deepEqual(await take(client, { only: ['sample.kind', 'sample.never'] }), []);
    // Behind a step of the same firm of another kind, which stays.
    const [kept] = put(server, database, { of: 2, more: { priority: '0' } });
    assert.deepEqual(ids(await take(client, { only: ['sample.never', 'sample.other'] })), [other]);
    assert.deepEqual(ids(await take(client)), [kept]);
    assert.equal((await take(client, { of: 'normal' })).length, 2);
    assert.equal((await take(client, { runtime: 'python' })).length, 2);
    assert.equal((await take(client, { runtime: 'none' })).length, 2);
  });
});

test('take: a step that is due just now, or whose lease ends just now, is handed out [ADR-014]', async () => {
  await withQueue(async (client, database) => {
    const [due, leased] = put(server, database, { of: 1, count: 2 });
    // The take writes first in its transaction, so another one sets the rows, to the instant
    // that this one has for now or to so much later.
    const takenAt = async (later: string): Promise<Taken[]> =>
      await inTransaction(client, async () => {
        const [now] = await told<{ at: string }>(client, 'SELECT now()::text AS at');
        const instant = `'${String(now?.at)}'::timestamptz + interval '${later}'`;
        server.sql(
          database,
          `UPDATE queue.step SET due_at = ${instant} WHERE id = '${String(due)}';
           UPDATE queue.step SET due_at = '2026-01-01', lease_until = ${instant}, lease_hash = sha256('invented')
            WHERE id = '${String(leased)}'`,
        );
        return await take(client);
      });
    assert.deepEqual(
      inOrder(ids(await takenAt('0 seconds'))),
      inOrder([String(due), String(leased)]),
    );
    // One microsecond more, and both wait.
    assert.deepEqual(await takenAt('1 microsecond'), []);
  });
});

test('take: a clock that goes back makes a step wait longer, and hands none out twice [ADR-014]', async () => {
  await withQueue(async (client, database) => {
    const [step] = put(server, database, { of: 1 });
    assert.equal((await take(client)).length, 1);
    // Taken by a clock that was an hour ahead: the lease is live until that time has come.
    server.sql(database, "UPDATE queue.step SET lease_until = now() + interval '1 hour'");
    server.sql(database, "UPDATE queue.turn SET served_at = clock_timestamp() + interval '1 hour'");
    assert.deepEqual(await take(client), []);
    runOut(database, [String(step)]);
    assert.deepEqual(ids(await take(client)), [step]);
  });
});

test('take: two at once hand out no step twice, and one waits for the other [ADR-014, ADR-055]', async () => {
  await withQueue(async (one, database) => {
    const steps = put(server, database, { of: 1, count: 6 });
    await asQueue(server.url(database), async (two) => {
      await two.query("SET lock_timeout = '5s'");
      await one.query('BEGIN');
      const first = await take(one, { n: 3, cap: 4 });
      const second = take(two, { n: 3, cap: 4 });
      await waiting(database, 1);
      await one.query('COMMIT');
      assert.deepEqual(ids(first), steps.slice(0, 3));
      // And it counts what the first has handed out: one more and the firm is at its cap.
      assert.deepEqual(ids(await second), steps.slice(3, 4));

      // A take of another class goes on beside it, and so does one after a rollback.
      put(server, database, { of: 1, more: { class: "'normal'" } });
      await one.query('BEGIN');
      await take(one);
      assert.equal((await take(two, { of: 'normal' })).length, 1);
      await one.query('ROLLBACK');
    });
  });
});

test('take: two takers in many rounds hand out every step once and never pass the cap [ADR-014, ADR-055]', async () => {
  await withQueue(async (one, database) => {
    const steps = [1, 2, 3, 0].flatMap((of) => put(server, database, { of, count: 60 }));
    const seen: string[] = [];
    const most = new Map<string, number>();
    const work = async (client: Client): Promise<void> => {
      for (;;) {
        await client.query('BEGIN');
        const taken = await take(client, { n: 12, cap: 4 });
        const running = await told<{ party: string; count: number }>(
          client,
          `SELECT party, count(*)::integer AS count
             FROM (SELECT firm_id::text AS party FROM queue.step WHERE lease_until > now()
                   UNION ALL
                   SELECT 'none' FROM queue.platform_step WHERE lease_until > now()) AS held
            GROUP BY party`,
        );
        for (const { party, count } of running) {
          most.set(party, Math.max(most.get(party) ?? 0, count));
        }
        await client.query('COMMIT');
        if (taken.length === 0) {
          const { rows } = await client.query(
            'SELECT FROM queue.step UNION ALL SELECT FROM queue.platform_step',
          );
          if (rows.length === 0) return;
          await pause(1);
          continue;
        }
        seen.push(...ids(taken));
        await pause(1);
        for (const table of ['step', 'platform_step']) {
          await client.query(`DELETE FROM queue.${table} WHERE id = ANY ($1)`, [ids(taken)]);
        }
      }
    };
    await asQueue(server.url(database), (two) => Promise.all([work(one), work(two)]));
    assert.deepEqual(inOrder(seen), inOrder(steps));
    assert.equal(new Set(seen).size, 240);
    assert.equal(most.size, 4);
    for (const [party, count] of most) assert.ok(count <= 4, `${party}: ${String(count)}`);
  }, 3);
});

test('take: from an older view of the rows it is refused, and hands out nothing [ADR-014]', async () => {
  await withQueue(async (one, database) => {
    put(server, database, { of: 1 });
    await asQueue(server.url(database), async (two) => {
      await two.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
      await two.query('SELECT FROM queue.step');
      assert.equal((await take(one)).length, 1);
      await assert.rejects(take(two), { code: '40001' });
      await two.query('ROLLBACK');
    });
  });
});

/** The firms of the steps that were taken, by their numbers, in the order of the answer. */
const firmsOf = (taken: Taken[]): number[] => taken.map(({ job }) => Number(job.slice(-3)) % 1000);
const countOf = (taken: Taken[]): Record<number, number> => {
  const counts: Record<number, number> = {};
  for (const party of firmsOf(taken)) counts[party] = (counts[party] ?? 0) + 1;
  return counts;
};

test('take: a firm with ten times the steps of another gets as many of each take as the other [ADR-014, NFR-PERF-04]', async () => {
  await withQueue(async (client, database) => {
    put(server, database, { of: 1, count: 100 });
    put(server, database, { of: 2, count: 10 });
    for (let round = 0; round < 5; round += 1) {
      assert.deepEqual(countOf(await take(client, { n: 2 })), { 1: 1, 2: 1 });
    }
    // The odd one goes to the firm that was served longest ago, and then to the other.
    assert.deepEqual(countOf(await take(client, { n: 1 })), { 1: 1 });
    assert.deepEqual(countOf(await take(client, { n: 1 })), { 2: 1 });
    assert.deepEqual(countOf(await take(client, { n: 5 })), { 1: 3, 2: 2 });
    // What the other cannot use is not left.
    assert.deepEqual(countOf(await take(client, { n: 10 })), { 1: 8, 2: 2 });
    assert.deepEqual(countOf(await take(client, { n: 4 })), { 1: 4 });
  });
});

test('take: a firm that was never served goes first, and then whoever was served longest ago [ADR-014]', async () => {
  await withQueue(async (client, database) => {
    for (const party of [1, 2, 3, 4]) put(server, database, { of: party, count: 10 });
    put(server, database, { of: 0, count: 10 });
    const minutesAgo = (minutes: number): string => `now() - interval '${String(minutes)} minutes'`;
    server.sql(
      database,
      `INSERT INTO queue.turn (class, firm_id, served_at)
       VALUES ('bulk', '${firm(1)}', ${minutesAgo(1)}), ('bulk', '${firm(2)}', ${minutesAgo(3)}),
              ('bulk', NULL, ${minutesAgo(2)}), ('bulk', '${firm(4)}', ${minutesAgo(4)}),
              ('normal', '${firm(1)}', ${minutesAgo(9)})`,
    );
    const order: number[] = [];
    for (let round = 0; round < 5; round += 1) order.push(...firmsOf(await take(client, { n: 1 })));
    assert.deepEqual(order, [3, 4, 2, 0, 1]);
    // Three rounds and a part: the first of the turn are those that get one more.
    assert.deepEqual(countOf(await take(client, { n: 17 })), { 0: 3, 1: 3, 2: 3, 3: 4, 4: 4 });
    assert.deepEqual(firmsOf(await take(client, { n: 3 })), [2, 0, 1]);
    assert.equal(server.sql(database, "SELECT count(*) FROM queue.turn WHERE class = 'bulk'"), '5');
  }, 4);
});

test('take: within a firm by priority, then by the time it is due, over both tables and every kind [ADR-014]', async () => {
  await withQueue(async (client, database) => {
    const at = (platform: boolean, priority: number, minutes: number, other = false): string =>
      put(server, database, {
        of: 1,
        platform,
        more: {
          priority: String(priority),
          due_at: `now() - interval '${String(minutes)} minutes'`,
          ...(other ? { step_kind: "'sample.other'" } : {}),
        },
      })[0] ?? '';
    const right = [
      at(true, 0, 1),
      at(false, 1, 9),
      at(false, 1, 8, true),
      at(true, 1, 7),
      at(false, 1, 6),
      at(false, 9, 99, true),
    ];
    // Not due, and before all others by its priority.
    put(server, database, {
      of: 1,
      more: { priority: '0', due_at: "now() + interval '1 minute'" },
    });
    await client.query('BEGIN');
    assert.deepEqual(ids(await take(client)), right);
    await client.query('ROLLBACK');
    for (const step of right) assert.deepEqual(ids(await take(client, { n: 1 })), [step]);
  });
});

test('take: a firm at its cap gets nothing while it stays there, and the others go on [ADR-014, NFR-PERF-05]', async () => {
  await withQueue(async (client, database) => {
    put(server, database, { of: 1, count: 10 });
    put(server, database, { of: 1, platform: true, count: 10 });
    put(server, database, { of: 2, count: 2 });
    const first = await take(client, { cap: 3 });
    assert.deepEqual(countOf(first), { 1: 3, 2: 2 });
    for (let round = 0; round < 3; round += 1) {
      assert.deepEqual(await take(client, { cap: 3 }), []);
    }
    // The steps of both tables count together, and those of another child program with them.
    assert.deepEqual(await take(client, { cap: 2 }), []);
    put(server, database, { of: 1, count: 5, more: { runtime: "'python'" } });
    assert.deepEqual(await take(client, { cap: 3, runtime: 'python' }), []);
    // Another class has a cap of its own.
    put(server, database, { of: 1, count: 5, more: { class: "'normal'" } });
    assert.equal((await take(client, { cap: 3, of: 'normal' })).length, 3);
    // One ends, and one may go.
    const [done] = first.filter(({ job }) => job === firm(1));
    server.sql(database, `DELETE FROM queue.step WHERE id = '${String(done?.id)}'`);
    assert.equal((await take(client, { cap: 3 })).length, 1);
    // And one whose lease ran out runs no more: it goes itself.
    const [lost] = await take(client, { cap: 4 });
    runOut(database, [String(lost?.id)]);
    assert.equal((await take(client, { cap: 4 })).length, 1);
    assert.deepEqual(await take(client, { cap: 4 }), []);
  });
});

test('take: a firm that has room for more than its share never gets more than its cap [ADR-014, NFR-PERF-05]', async () => {
  await withQueue(async (client, database) => {
    put(server, database, { of: 1, count: 20 });
    put(server, database, { of: 0, count: 20 });
    put(server, database, { of: 2, count: 1 });
    // 13 for three: 4, 4 and 1. What the third leaves goes round again, as far as the cap.
    assert.deepEqual(countOf(await take(client, { n: 13, cap: 5 })), { 0: 5, 1: 5, 2: 1 });
    assert.deepEqual(await take(client, { n: 13, cap: 5 }), []);
    assert.deepEqual(countOf(await take(client, { n: 13, cap: 6 })), { 0: 1, 1: 1 });
  });
});

test('take: a step inside a long transaction is taken by nobody and counts after its lease ran out [ADR-014, NFR-PERF-05]', async () => {
  for (const platform of [false, true]) {
    await withQueue(async (client, database) => {
      const table = platform ? 'platform_step' : 'step';
      put(server, database, { of: platform ? 0 : 1, platform, count: 10 });
      put(server, database, { of: 2, count: 10 });
      const four = (await take(client, { n: 8, cap: 5 })).filter(({ job }) => job !== firm(2));
      assert.equal(four.length, 4);
      const holders = four.map(() => new Client({ connectionString: server.url(database) }));
      try {
        runOut(database, ids(four));
        for (const [index, holder] of holders.entries()) {
          await holder.connect();
          await holder.query('BEGIN');
          await holder.query(`SELECT FROM queue.${table} WHERE id = $1 FOR NO KEY UPDATE`, [
            four[index]?.id,
          ]);
        }
        const held = (): string =>
          server.sql(
            database,
            `SELECT s FROM queue.${table} s WHERE id = ANY ('{${ids(four).join(',')}}') ORDER BY id`,
          );
        const before = held();
        const started = performance.now();
        // Four run, so one more may, and then none.
        const next = await take(client, { n: 10, cap: 5 });
        assert.deepEqual(countOf(next), platform ? { 0: 1, 2: 1 } : { 1: 1, 2: 1 });
        assert.deepEqual(await take(client, { n: 10, cap: 5 }), []);
        // It was not waited for: far less than the lease of the four, and than a lock is waited for.
        assert.ok(performance.now() - started < 2000);
        assert.equal(held(), before);
        // Two come to their end, one by its commit and one that is cut off: two may go.
        await holders[0]?.query(`DELETE FROM queue.${table} WHERE id = $1`, [four[0]?.id]);
        await holders[0]?.query('COMMIT');
        await holders[1]?.query('ROLLBACK');
        const after = await take(client, { n: 10, cap: 5 });
        assert.equal(after.length, 2);
        // The one that was cut off is due before the others.
        assert.equal(after[0]?.id, four[1]?.id);
        assert.deepEqual(await take(client, { n: 10, cap: 5 }), []);
      } finally {
        await Promise.all(holders.map((holder) => holder.end()));
      }
    });
  }
});

test('take: a step that is never ended counts a crash each time, and fails when they are used up [ADR-014, NFR-RES-06]', async () => {
  for (const platform of [false, true]) {
    await withQueue(async (client, database) => {
      const table = platform ? 'platform_step' : 'step';
      const [step] = put(server, database, { of: 1, platform, more: { max_crashes: '3' } });
      const crashes = (): string =>
        server.sql(database, `SELECT crashes FROM queue.${table} WHERE id = '${String(step)}'`);
      for (const count of ['1', '2', '3']) {
        assert.deepEqual(ids(await take(client)), [step]);
        assert.equal(crashes(), count);
        // Neither a take that finds nothing nor an extension takes one back.
        assert.deepEqual(await take(client), []);
        runOut(database, [String(step)]);
        assert.equal(crashes(), count);
      }
      const [waits] = put(server, database, { of: 1, platform });
      await client.query('BEGIN');
      // It is not handed out; the one behind it is.
      assert.deepEqual(ids(await take(client)), [waits]);
      assert.deepEqual(
        await told(
          client,
          `SELECT state, failed_code, failed_at = now() AS now, crashes, lease_until, lease_hash, waits_kind
             FROM queue.${table} WHERE id = '${String(step)}'`,
        ),
        [
          {
            state: 'failed',
            failed_code: 'crashes_used_up',
            now: true,
            crashes: 3,
            lease_until: null,
            lease_hash: null,
            waits_kind: null,
          },
        ],
      );
      await client.query('COMMIT');
      assert.deepEqual(await take(client), []);
    });
  }
});

test("take: steps whose crashes are used up take nobody's place, and their firm its turn [ADR-014, NFR-PERF-04]", async () => {
  await withQueue(async (client, database) => {
    const used = { crashes: '5', priority: '0' };
    put(server, database, { of: 1, count: 50, more: used });
    const [good] = put(server, database, { of: 2 });
    const state = (): string =>
      server.sql(
        database,
        `SELECT count(*) FILTER (WHERE state = 'failed'),
                (SELECT string_agg(firm_id::text, ',' ORDER BY served_at) FROM queue.turn) FROM queue.step`,
      );
    // One call for one step gives the good one, whose firm has the later turn.
    assert.deepEqual(ids(await take(client, { n: 1 })), [good]);
    assert.equal(state(), `1|${firm(1)},${firm(2)}`);
    // The steps of a firm behind its own used-up ones come in the same call too.
    const [behind] = put(server, database, { of: 1 });
    assert.deepEqual(ids(await take(client, { n: 1 })), [behind]);
    assert.equal(state(), `50|${firm(2)},${firm(1)}`);
  });
});

test('take: ends at most 100 steps in a call, and hands out what waits behind the others [ADR-014, LD-191]', async () => {
  await withQueue(async (client, database) => {
    const used = { crashes: '5', priority: '0' };
    put(server, database, { of: 1, count: 80, more: used });
    put(server, database, { of: 0, count: 80, more: used });
    const waits = [
      ...put(server, database, { of: 1, count: 2 }),
      ...put(server, database, { of: 0 }),
    ];
    const failed = (): string =>
      server.sql(
        database,
        `SELECT count(*) FROM (SELECT state FROM queue.step UNION ALL SELECT state FROM queue.platform_step) s
          WHERE state = 'failed'`,
      );
    assert.deepEqual(inOrder(ids(await take(client))), inOrder(waits));
    assert.equal(failed(), '100');
    assert.deepEqual(await take(client), []);
    assert.equal(failed(), '160');
  });
});

test('sweep: ends the steps whose crashes are used up, as many as it is told, and no other [ADR-014, NFR-RES-06]', async () => {
  await withQueue(async (client, database) => {
    const used = { crashes: '5' };
    const lease = (until: string): Record<string, string> => ({
      lease_until: until,
      lease_hash: "sha256('invented')",
    });
    for (const platform of [false, true]) {
      put(server, database, { of: 1, platform, more: { crashes: '4' } });
      put(server, database, {
        of: 1,
        platform,
        more: { ...used, ...lease("now() + interval '1 hour'") },
      });
    }
    assert.equal(await swept(client, 1000), 0);
    const dead = [
      ...put(server, database, { of: 1, count: 2, more: used }),
      ...put(server, database, {
        of: 2,
        count: 2,
        more: { ...used, ...lease("now() - interval '1 second'"), class: "'reading'" },
      }),
      // Not due for an hour: it has no crash left all the same.
      ...put(server, database, {
        of: 0,
        count: 2,
        more: { ...used, due_at: "now() + interval '1 hour'" },
      }),
    ];
    const failed = (): string =>
      server.sql(
        database,
        `SELECT id FROM (SELECT id, state, failed_code, failed_at, lease_until, lease_hash FROM queue.step
                          UNION ALL SELECT id, state, failed_code, failed_at, lease_until, lease_hash FROM queue.platform_step) s
          WHERE state = 'failed' AND failed_code = 'crashes_used_up' AND failed_at > now() - interval '1 minute'
            AND lease_until IS NULL AND lease_hash IS NULL ORDER BY id`,
      );
    // One that is held is passed over, and not waited for.
    await connected(server.url(database), async (other) => {
      await other.query('BEGIN');
      await other.query('SELECT FROM queue.step WHERE id = $1 FOR NO KEY UPDATE', [dead[0]]);
      assert.equal(await swept(client, 1), 1);
      assert.equal(await swept(client, 3), 3);
      assert.equal(failed().split('\n').length, 4);
      assert.equal(await swept(client, 3), 1);
      assert.equal(await swept(client, 3), 0);
      await other.query('ROLLBACK');
    });
    assert.equal(await swept(client, 3), 1);
    assert.deepEqual(failed().split('\n'), inOrder(dead));
    // It waits for no take.
    await client.query('BEGIN');
    await take(client);
    await asQueue(server.url(database), async (two) => {
      await two.query("SET lock_timeout = '1s'");
      assert.equal(await swept(two, 3), 0);
    });
    await client.query('ROLLBACK');
  });
});
async function swept(client: Client, n: number | null): Promise<number | undefined> {
  const { rows } = await client.query<{ sweep: number }>('SELECT queue.sweep($1)', [n]);
  return rows[0]?.sweep;
}

test('take: a rollback leaves the steps free at once, and a taker that dies after its commit gives them back in 90 seconds [ADR-014, NFR-RES-06]', async () => {
  await withQueue(async (client, database) => {
    const steps = put(server, database, { of: 1, count: 3 });
    const before = all(database);
    await client.query('BEGIN');
    assert.equal((await take(client)).length, 3);
    await client.query('ROLLBACK');
    assert.equal(all(database), before);
    const first = await asQueue(server.url(database), (gone) => take(gone));
    assert.deepEqual(ids(first), steps);
    server.sql(database, "UPDATE queue.step SET lease_until = lease_until - interval '89 seconds'");
    assert.deepEqual(await take(client), []);
    server.sql(database, "UPDATE queue.step SET lease_until = lease_until - interval '1 second'");
    const again = await take(client);
    assert.deepEqual(ids(again), steps);
    assert.equal(server.sql(database, 'SELECT DISTINCT crashes FROM queue.step'), '2');
    assert.notDeepEqual(again[0]?.token, first[0]?.token);
  });
});

test('extend: a lease goes on for whoever holds the token, also one that has run out [ADR-014]', async () => {
  await withQueue(async (client, database) => {
    put(server, database, { of: 1 });
    put(server, database, { of: 1, platform: true });
    put(server, database, { of: 0 });
    const taken = await take(client);
    assert.equal(taken.length, 3);
    for (const minutes of ['+ 1', '- 5']) {
      for (const table of ['step', 'platform_step']) {
        server.sql(
          database,
          `UPDATE queue.${table} SET lease_until = now() ${minutes} * interval '1 minute'`,
        );
      }
      const before = await told(
        client,
        `SELECT id, crashes, lease_hash FROM queue.step
          UNION ALL SELECT id, crashes, lease_hash FROM queue.platform_step ORDER BY 1`,
      );
      await client.query('BEGIN');
      await client.query('SELECT pg_sleep(0.05)');
      const called = await moment(client);
      assert.deepEqual(
        await extend(client, taken),
        inOrder(ids(taken)).map((id) => ({ id, answer: 'extended' })),
      );
      const answered = await moment(client);
      assert.deepEqual(
        await told(
          client,
          `SELECT DISTINCT ${leaseBetween(called, answered)} AS lease
             FROM (SELECT lease_until FROM queue.step UNION ALL SELECT lease_until FROM queue.platform_step) s`,
        ),
        [{ lease: true }],
      );
      await client.query('COMMIT');
      assert.deepEqual(
        await told(
          client,
          `SELECT id, crashes, lease_hash FROM queue.step
            UNION ALL SELECT id, crashes, lease_hash FROM queue.platform_step ORDER BY 1`,
        ),
        before,
      );
    }
    assert.deepEqual(await take(client), []);
  });
});

test('extend: a lease that ends later than 90 seconds from now is not made shorter [ADR-014]', async () => {
  await withQueue(async (client, database) => {
    put(server, database, { of: 1 });
    put(server, database, { of: 0 });
    const taken = await take(client);
    for (const table of ['step', 'platform_step']) {
      server.sql(database, `UPDATE queue.${table} SET lease_until = now() + interval '5 minutes'`);
    }
    const before = all(database);
    for (const { answer } of await extend(client, taken)) assert.equal(answer, 'extended');
    assert.equal(all(database), before);
  });
});

test('extend: a worker whose step was taken again is told so and changes nothing [ADR-014]', async () => {
  for (const party of [1, 0]) {
    await withQueue(async (client, database) => {
      put(server, database, { of: party });
      const [late] = await take(client);
      assert.ok(late);
      runOut(database, [late.id]);
      const [now] = await take(client);
      assert.ok(now);
      const before = all(database);
      assert.deepEqual(await extend(client, [late]), [{ id: late.id, answer: 'gone' }]);
      assert.equal(all(database), before);
      // Both at once, in one call: each token is its own.
      assert.deepEqual(await extend(client, [late, now]), [
        { id: late.id, answer: 'gone' },
        { id: late.id, answer: 'extended' },
      ]);
    });
  }
});

test('extend: a step that its own transaction holds is told so, and is not waited for [ADR-014]', async () => {
  await withQueue(async (client, database) => {
    put(server, database, { of: 1 });
    put(server, database, { of: 0 });
    const taken = await take(client);
    await connected(server.url(database), async (worker) => {
      await worker.query('BEGIN');
      await worker.query('SELECT FROM queue.step FOR NO KEY UPDATE');
      await worker.query('SELECT FROM queue.platform_step FOR NO KEY UPDATE');
      const before = all(database);
      for (const { answer } of await extend(client, taken)) assert.equal(answer, 'held');
      // Only the holder of the token is told that somebody is at it.
      for (const { id } of taken) {
        assert.deepEqual(await extend(client, [{ id, token: randomBytes(32) }]), [
          { id, answer: 'gone' },
        ]);
      }
      assert.equal(all(database), before);
      await worker.query('ROLLBACK');
    });
    for (const { answer } of await extend(client, taken)) assert.equal(answer, 'extended');
  });
});

test('extend: a step whose job is over keeps its lease as it was, and its holder is told [ADR-014]', async () => {
  await withQueue(async (client, database) => {
    const states = ['done', 'failed', 'stopped'];
    for (const party of [1, 2, 3, 4]) {
      put(server, database, { of: party });
      put(server, database, { of: party, platform: true });
    }
    const taken = await take(client);
    const extended = async (): Promise<Record<string, string>> => {
      const answers = new Map((await extend(client, taken)).map(({ id, answer }) => [id, answer]));
      return Object.fromEntries(taken.map((step) => [step.job, answers.get(step.id) ?? '']));
    };
    const told = (over: string): Record<string, string> =>
      Object.fromEntries(
        [1, 2, 3, 4].flatMap((party) =>
          [firm(party), runOf(party)].map((job) => [job, party === 4 ? 'extended' : over]),
        ),
      );
    server.sql(
      database,
      "UPDATE identity.job SET state = 'running'; UPDATE identity.platform_job SET state = 'running'",
    );
    assert.deepEqual(await extended(), told('extended'));
    server.sql(
      database,
      states
        .map(
          (state, index) => `UPDATE identity.job SET state = '${state}', finished_at = now(),
                 end_cause = ${state === 'stopped' ? "'user_gone'" : 'NULL'} WHERE id = '${firm(index + 1)}';
          UPDATE identity.platform_job SET state = '${state}', finished_at = now() WHERE id = '${runOf(index + 1)}';`,
        )
        .join('\n'),
    );
    const leases = (): string =>
      server.sql(
        database,
        `SELECT id, lease_until FROM queue.step WHERE firm_id <> '${firm(4)}' ORDER BY id;
         SELECT id, lease_until FROM queue.platform_step WHERE firm_id <> '${firm(4)}' ORDER BY id`,
      );
    const before = leases();
    assert.deepEqual(await extended(), told('ended'));
    assert.equal(leases(), before);
    // Without the token nobody learns that a job is over.
    for (const { id } of taken) {
      assert.equal((await extend(client, [{ id, token: randomBytes(32) }]))[0]?.answer, 'gone');
    }
  }, 4);
});

test('extend: a wrong token, a step that ended or failed and one that is not there look the same [ADR-014, SR-P2-014]', async () => {
  await withQueue(async (client, database) => {
    for (const party of [1, 0]) put(server, database, { of: party, count: 3 });
    const taken = await take(client);
    const [first, ended, failed] = taken.filter(({ side }) => side === 'firm');
    const [run, endedRun, failedRun] = taken.filter(({ side }) => side === 'platform');
    assert.ok(first && ended && failed && run && endedRun && failedRun);
    server.sql(
      database,
      `DELETE FROM queue.step WHERE id = '${ended.id}'; DELETE FROM queue.platform_step WHERE id = '${endedRun.id}';
       ${['step', 'platform_step']
         .map(
           (
             table,
           ) => `UPDATE queue.${table} SET state = 'failed', failed_code = 'cancelled', failed_at = now(),
                              lease_until = NULL, lease_hash = NULL WHERE id IN ('${failed.id}', '${failedRun.id}');`,
         )
         .join('\n')}`,
    );
    const [waits] = put(server, database, { of: 1 });
    const before = all(database);
    const reads = async (): Promise<Record<string, number>> =>
      Object.fromEntries(
        (
          await told<{ name: string; count: number }>(
            client,
            `SELECT c.relname AS name, pg_stat_get_xact_numscans(c.oid)::integer AS count
               FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname IN ('queue', 'identity', 'platform') AND c.relkind IN ('r', 'i')
                AND pg_stat_get_xact_numscans(c.oid) > 0`,
          )
        ).map(({ name, count }) => [name, count]),
      );
    const seen: Record<string, number>[] = [];
    for (const given of [
      { id: uuid(999_999), token: randomBytes(32) },
      { id: first.id, token: randomBytes(32) },
      { id: run.id, token: randomBytes(32) },
      // The token of another step, and the hash that stands in the row.
      { id: first.id, token: run.token },
      { id: first.id, token: Buffer.from(sha256(first.token), 'hex') },
      ended,
      endedRun,
      failed,
      failedRun,
      { id: String(waits), token: randomBytes(32) },
    ]) {
      await inTransaction(client, async () => {
        const start = await reads();
        assert.deepEqual(await extend(client, [given]), [{ id: given.id, answer: 'gone' }]);
        // What this session read before is counted here until the server has added it up.
        seen.push(
          Object.fromEntries(
            Object.entries(await reads())
              .map(([name, count]): [string, number] => [name, count - (start[name] ?? 0)])
              .filter(([, count]) => count > 0),
          ),
        );
      });
    }
    assert.equal(all(database), before);
    assert.ok(Object.values(seen[0] ?? {}).some((count) => count > 0));
    for (const one of seen) assert.deepEqual(one, seen[0]);
  });
});

test('take, extend, sweep: what is not of its form is an error and changes nothing [ADR-014, LD-191]', async () => {
  await withQueue(async (client, database) => {
    const [step] = put(server, database, { of: 1 });
    const before = all(database);
    const right: unknown[] = ['bulk', 'node', kinds, 10, 5];
    const token = randomBytes(32);
    const id = String(step);
    const taking = (at: number, ...values: unknown[]): [string, unknown[]][] =>
      values.map((value) => [
        'SELECT * FROM queue.take($1, $2, $3, $4, $5)',
        right.map((given, index) => (index === at ? value : given)),
      ]);
    const many = (count: number): string[] =>
      Array.from({ length: count }, (_, n) => `sample.k${String(n)}`);
    for (const [text, values] of [
      ...taking(0, null, '', 'urgent', 'BULK'),
      ...taking(1, null, '', 'ruby'),
      ...taking(2, null, [], [null], ['sample.kind', null], ['Sample.kind'], [''], many(201)),
      ...taking(3, null, 0, -1, 101),
      ...taking(4, null, 0, -1, 1001),
      ...[null, 0, -1, 1001].map((n): [string, unknown[]] => ['SELECT queue.sweep($1)', [n]]),
      ...(
        [
          [null, null],
          [[id], null],
          [null, [token]],
          [[], null],
          [[id], [token, token]],
          [[id], []],
          [[id, id], [token]],
          [[id], [randomBytes(31)]],
          [[id], [randomBytes(33)]],
          [[id], [null]],
          [[null], [token]],
          [many(201).map(() => id), many(201).map(() => token)],
        ] as unknown[][]
      ).map((pair): [string, unknown[]] => ['SELECT * FROM queue.extend($1, $2)', pair]),
    ]) {
      await assert.rejects(
        client.query(text, values),
        (error: DatabaseError) => {
          assert.equal(error.code, wrongArgument, `${text} ${JSON.stringify(values).slice(0, 80)}`);
          // What was given is not said again: it may be a token.
          assert.doesNotMatch(error.message, /urgent|ruby|Sample|\\x/);
          return true;
        },
        `${text} ${JSON.stringify(values).slice(0, 80)}`,
      );
    }
    assert.equal(all(database), before);
    // The ends of what is allowed, and a kind that no release knows.
    assert.deepEqual(await take(client, { only: many(200), n: 100, cap: 1000 }), []);
    assert.deepEqual(await extend(client, []), []);
    assert.equal(
      (
        await extend(
          client,
          Array.from({ length: 200 }, () => ({ id, token })),
        )
      ).length,
      200,
    );
    assert.equal(await swept(client, 1000), 0);
    assert.equal(all(database), before);
    // A kind that is named twice is one.
    assert.equal((await take(client, { only: ['sample.kind', 'sample.kind'] })).length, 1);
  });
});

/** A scope of the first firm that no opener derived, as a superuser alone can write it. */
const writeScope = (client: Client, kind: string) =>
  client.query(
    `SELECT platform.scope_write('${firm(1)}', NULL, '${kind}', 'platform', true, '{}', '{}', '{}',
       ${['staff', 'portal', 'operator'].includes(kind) ? 'gen_random_uuid()' : 'NULL'}, 'sample.run')`,
  );

test('take, sweep: with a scope open nothing is handed out, ended, read or waited for, whatever its kind [ADR-014, ADR-002, SR-P2-014, LD-202]', async () => {
  const database = await madeQueue(server);
  // Steps to hand out and steps to end, of the firm of the scope, of another and of none.
  for (const party of [1, 2, 0]) {
    put(server, database, { of: party, count: 2 });
    put(server, database, { of: party, more: { crashes: '5' } });
  }
  const before = all(database);
  const takes = `SELECT * FROM queue.take('bulk', 'node', '{${kinds.join(',')}}', 10, 100)`;
  const calls = [
    [takes, 'a take runs where no scope is open'],
    ['SELECT queue.sweep(10)', 'a sweep runs where no scope is open'],
  ] as const;
  // Another take is under way until the end: one that asks for its lock waits, and is told so.
  await connected(server.url(database), (other) =>
    inTransaction(other, async () => {
      await other.query('SELECT pg_advisory_xact_lock(14, 3)');
      await connected(server.url(database), async (client) => {
        await client.query("SET lock_timeout = '1s'");
        for (const kind of scopeKinds) {
          await inTransaction(client, async () => {
            await writeScope(client, kind);
            const start = await readsOf(client);
            for (const [text, message] of calls) {
              await client.query('SAVEPOINT asked');
              await assert.rejects(client.query(text), { code: underWay, message }, kind);
              await client.query('ROLLBACK TO asked');
            }
            assert.deepEqual(await readsOf(client), start, 'no step was read');
          });
        }
        // The control: without a scope the take asks for the lock.
        await inTransaction(client, async () => {
          assert.equal(await attempt(client, takes), '55P03');
        });
      });
    }),
  );
  assert.equal(all(database), before);
  // Without a scope both do what they did: on a connection that was refused before, too.
  await connected(server.url(database), async (client) => {
    await inTransaction(client, async () => {
      await writeScope(client, 'job');
      assert.equal(await attempt(client, 'SELECT queue.sweep(10)'), underWay);
    });
    assert.deepEqual(await told(client, 'SELECT queue.sweep(10) AS ended'), [{ ended: 3 }]);
    assert.equal((await take(client)).length, 6);
  });
});

/** The four that work across the firms, each with what it would do in a database of `busy`. */
const ofTheTaker = [
  [`SELECT * FROM queue.take('bulk', 'node', '{${kinds.join(',')}}', 10, 100)`, 3],
  ['SELECT queue.sweep(10) AS count', 3],
  ['SELECT queue.job_settle(10) AS count', 2],
  ['SELECT queue.platform_job_settle(10) AS count', 3],
] as const;
/** Steps to hand out, steps to end and jobs to settle, of two firms and of none. */
async function busy(): Promise<string> {
  const database = await madeQueue(server);
  for (const party of [1, 2, 0]) {
    const more = { state: "'failed'", failed_code: "'crashes_used_up'", failed_at: 'now()' };
    if (party > 0) put(server, database, { of: party, more });
    put(server, database, { of: party, platform: true, more });
    // Of jobs of their own: a job with a step that waits is not settled.
    const [job, run] = [
      party > 0 ? oneMoreJob(server, database, party) : '',
      oneMoreRun(server, database, party),
    ];
    const own = party > 0 ? { job_id: `'${job}'` } : { platform_job_id: `'${run}'` };
    put(server, database, { of: party, more: own });
    put(server, database, { of: party, more: { ...own, crashes: '5' } });
  }
  return database;
}
const everything = (database: string): string =>
  all(database) +
  server.sql(
    database,
    'SELECT j FROM identity.job j ORDER BY id; SELECT j FROM identity.platform_job j ORDER BY id',
  );
const notFirst = { code: underWay, message: /is the first of its transaction that writes$/ };

test('take, sweep, settle: a scope whose holder empties its head hands nothing out either [ADR-002, ADR-014, SR-P2-014, LD-202]', async () => {
  const database = await busy();
  const before = everything(database);
  await connected(server.url(database), async (client) => {
    for (const [text] of ofTheTaker) {
      await inTransaction(client, async () => {
        await writeScope(client, 'job');
        // The head is a setting, so whoever has the scope can change it: no reader finds one.
        await client.query("SELECT set_config('rcm.scope_head', '', true)");
        assert.deepEqual(await told(client, 'SELECT platform.scope_kind() AS kind'), [
          { kind: null },
        ]);
        const start = await readsOf(client);
        await client.query('SAVEPOINT asked');
        await assert.rejects(client.query(text), notFirst, text);
        await client.query('ROLLBACK TO asked');
        assert.deepEqual(await readsOf(client), start, 'nothing was read');
      });
    }
  });
  assert.equal(everything(database), before);
});

test('take, sweep, settle: after a write of its transaction each is refused, also when the write was undone [ADR-002, ADR-014, LD-202]', async () => {
  const database = await busy();
  const before = everything(database);
  await connected(server.url(database), async (client) => {
    for (const [text] of ofTheTaker) {
      await inTransaction(client, async () => {
        await client.query('SAVEPOINT written');
        await client.query("UPDATE identity.firm SET state = 'active'");
        await client.query('SAVEPOINT asked');
        await assert.rejects(client.query(text), notFirst, text);
        await client.query('ROLLBACK TO written');
        await assert.rejects(client.query(text), notFirst, text);
      });
    }
    assert.equal(everything(database), before);
    // The control: each does its work in a transaction of its own, and only once in it.
    for (const [text, count] of ofTheTaker) {
      await inTransaction(client, async () => {
        const rows = await told<{ count?: number }>(client, text);
        assert.equal(rows[0]?.count ?? rows.length, count, text);
        assert.equal(await attempt(client, text), underWay, text);
      });
    }
  });
});

test('take: one that found nothing may be asked again in its transaction, unless it held a row on the way [ADR-014, LD-202]', async () => {
  await withQueue(async (client, database) => {
    const isMarked = async (): Promise<unknown> =>
      (
        await told<{ is: boolean }>(
          client,
          'SELECT pg_current_xact_id_if_assigned() IS NOT NULL AS is',
        )
      )[0]?.is;
    await inTransaction(client, async () => {
      assert.deepEqual(await take(client), []);
      // It has the lock of its class, and that gives a transaction no identifier.
      assert.equal(await isMarked(), false);
      put(server, database, { of: 1 });
      assert.equal((await take(client)).length, 1);
      assert.equal(await isMarked(), true);
    });
    // A row that it holds does. Here the firm is at its cap, and to count what runs a step is
    // held whose lease has run out: nothing is handed out, and the next take is refused.
    const leased = (until: string): Record<string, string> => ({
      crashes: '1',
      lease_until: until,
      lease_hash: "sha256('invented')",
    });
    put(server, database, { of: 2 });
    put(server, database, { of: 2, more: leased("now() + interval '1 hour'") });
    put(server, database, { of: 2, more: leased("'2026-01-01'") });
    server.sql(database, `DELETE FROM queue.step WHERE firm_id = '${firm(1)}'`);
    await inTransaction(client, async () => {
      assert.deepEqual(await take(client, { cap: 1 }), []);
      assert.equal(await isMarked(), true);
      await assert.rejects(take(client, { cap: 1 }), notFirst);
    });
  });
});

test('extend: under a scope of any kind it answers as without one, for the tokens that it is given [ADR-014, LD-202]', async () => {
  const database = await madeQueue(server);
  put(server, database, { of: 1 });
  put(server, database, { of: 2 });
  const [one, two] = await asQueue(server.url(database), (client) => take(client));
  assert.ok(one && two);
  await connected(server.url(database), async (client) => {
    for (const kind of [null, ...scopeKinds]) {
      await inTransaction(client, async () => {
        if (kind !== null) await writeScope(client, kind);
        const answers = await extend(client, [one, { id: two.id, token: one.token }]);
        assert.deepEqual(
          new Map(answers.map(({ id, answer }) => [id, answer])),
          new Map([
            [one.id, 'extended'],
            [two.id, 'gone'],
          ]),
          String(kind),
        );
      });
    }
  });
});

test('take: the steps of firms and of the platform come from both tables, and a waiting step keeps its kind [ADR-014, LD-189]', async () => {
  await withQueue(async (client, database) => {
    const [step] = put(server, database, { of: 1 });
    const [ofFirm] = put(server, database, { of: 1, platform: true });
    const [ofNobody] = put(server, database, { of: 0 });
    const taken = await take(client);
    const byId = new Map(taken.map((one) => [one.id, one]));
    assert.deepEqual(
      [step, ofFirm, ofNobody].map((id) => {
        const { side, job, kind } = byId.get(String(id)) ?? {};
        return [side, job, kind];
      }),
      [
        ['firm', firm(1), 'sample.kind'],
        ['platform', runOf(1), 'sample.run_kind'],
        ['platform', runOf(0), 'sample.run_kind'],
      ],
    );
    assert.equal(taken.length, 3);
    // A taken step holds its kind; one that the take has failed lets it go.
    const gone = "DELETE FROM queue.step_kind WHERE code IN ('sample.kind', 'sample.run_kind')";
    await connected(server.url(database), (admin) =>
      inTransaction(admin, async () => {
        assert.equal(await attempt(admin, gone), '23503');
      }),
    );
    for (const table of ['step', 'platform_step']) {
      server.sql(database, `UPDATE queue.${table} SET crashes = max_crashes, lease_until = now()`);
    }
    assert.deepEqual(await take(client), []);
    await connected(server.url(database), (admin) =>
      inTransaction(admin, async () => {
        assert.equal(await attempt(admin, gone), 2);
      }),
    );
    // The turns are of the firm and of nobody; a take that finds nothing writes none.
    assert.equal(
      server.sql(database, 'SELECT class, firm_id FROM queue.turn ORDER BY firm_id NULLS LAST'),
      `bulk|${firm(1)}\nbulk|`,
    );
    const before = all(database);
    assert.deepEqual(await take(client), []);
    assert.deepEqual(await take(client, { of: 'normal' }), []);
    assert.equal(all(database), before);
  });
});

test('take: of 500 firms with one step each, each is served once [ADR-014, NFR-PERF-04]', async () => {
  await withQueue(async (client, database) => {
    server.sql(
      database,
      `INSERT INTO queue.step (firm_id, job_id, class, runtime, step_kind, subject_kind, subject_id, step_key,
                               priority, due_at, crashes, failures, max_crashes, max_failures, state)
       SELECT id, id, 'bulk', 'node', 'sample.kind', 'sample', id, sha256(uuid_send(id)), 5, now(), 0, 0, 5, 3, 'ready'
         FROM identity.firm`,
    );
    const served: number[] = [];
    for (let round = 0; round < 5; round += 1) {
      const taken = await take(client, { n: 100 });
      assert.equal(taken.length, 100);
      served.push(...taken.map(({ job }) => Number(job.slice(-3))));
    }
    assert.equal(new Set(served).size, 500);
    assert.deepEqual(await take(client, { n: 100 }), []);
  }, 500);
});

const calls = [
  `SELECT * FROM queue.take('bulk', 'node', '{sample.kind}', 1, 1)`,
  `SELECT * FROM queue.extend('{}', '{}')`,
  'SELECT queue.sweep(1)',
  'SELECT queue.lease_time()',
  "SELECT queue.steps_used_up('{}', '{}')",
];

test('take, extend, sweep: the taker takes and sweeps, a job extends, no other login or owner may call them, and they say nothing of a firm [ADR-014, ADR-003, SR-P2-014]', async () => {
  const database = await madeQueue(server);
  // Which of the calls each may make. Each is a transaction of its own, as the take asks.
  const may: Record<string, number[]> = {
    rcm_queue: [0, 2],
    rcm_job_interactive: [1],
    rcm_job_normal: [1],
    rcm_job_bulk: [1],
  };
  for (const { name } of logins) {
    await connected(server.url(database, name), async (client) => {
      for (const [index, call] of calls.entries()) {
        const told = await inTransaction(client, () => attempt(client, call));
        const isMade = may[name]?.includes(index) ?? false;
        assert.equal(told === notPermitted, !isMade, `${name}: ${call}: ${String(told)}`);
        if (isMade) assert.equal(typeof told, 'number', `${name}: ${call}`);
      }
    });
  }
  await connected(server.url(database), async (client) => {
    for (const { name } of owners.filter((owner) => owner.name !== queueOwner)) {
      await inTransaction(client, async () => {
        await client.query(`SET LOCAL ROLE ${name}`);
        for (const call of calls) assert.equal(await attempt(client, call), notPermitted, name);
      });
    }
  });
  assert.equal(
    server.sql(
      database,
      `SELECT p.proname || ': ' || pg_get_function_result(p.oid) || ' ' || coalesce(p.proacl::text, '') || ' ' || p.prosecdef
         FROM pg_proc p WHERE p.pronamespace = 'queue'::regnamespace AND p.proname IN ('take', 'extend', 'sweep')
        ORDER BY p.proname`,
    ),
    [
      `extend: TABLE(id uuid, answer text) {${queueOwner}=X/${queueOwner},rcm_job_interactive=X/${queueOwner},rcm_job_normal=X/${queueOwner},rcm_job_bulk=X/${queueOwner}} true`,
      `sweep: integer {${queueOwner}=X/${queueOwner},rcm_queue=X/${queueOwner}} true`,
      `take: TABLE(id uuid, side text, job uuid, class text, kind text, token bytea) {${queueOwner}=X/${queueOwner},rcm_queue=X/${queueOwner}} true`,
    ].join('\n'),
  );
  // Of the locks that no table holds the owner of the queue has the one it needs.
  assert.equal(
    server.sql(
      database,
      `SELECT p.oid::regprocedure FROM pg_proc p
        WHERE p.proname ~ '^pg_(try_)?advisory' AND has_function_privilege('${queueOwner}', p.oid, 'EXECUTE')`,
    ),
    'pg_advisory_xact_lock(integer,integer)',
  );
});

test('catalogue: a take that is changed, given away or gone is reported [ADR-014, ADR-005]', async () => {
  const database = await madeQueue(server);
  const clean = await catalogueDifferences(server.url(database));
  assert.deepEqual(clean, []);
  server.sql(
    database,
    `GRANT EXECUTE ON FUNCTION queue.take TO rcm_application;
     GRANT EXECUTE ON FUNCTION queue.extend TO PUBLIC;
     CREATE OR REPLACE FUNCTION queue.lease_time() RETURNS interval
       LANGUAGE sql IMMUTABLE SET search_path = pg_catalog, pg_temp RETURN '1 hour'::interval;
     DROP FUNCTION queue.sweep`,
  );
  assert.deepEqual(await catalogueDifferences(server.url(database)), [
    'queue.extend(uuid[],bytea[]): every role may run this function',
    'queue.lease_time(): its definition is not the one in function-bodies.json',
    'queue.sweep(integer): declared in functions.ts and not in the database',
    'queue.take(text,text,text[],integer,integer): rcm_application may execute it, and functions.ts does not say so',
  ]);
});

test('catalogue: a right on the locks that no table holds is as it is declared, and neither more nor less [ADR-003, ADR-055]', async () => {
  const database = server.createDatabase();
  server.sql(database, renderBootstrap(owners, logins));
  await migrate({ url: server.url(database, 'rcm_migration'), folder: migrationsFolder });
  assert.deepEqual(await catalogueDifferences(server.url(database)), []);
  server.sql(
    database,
    `REVOKE EXECUTE ON FUNCTION pg_catalog.pg_advisory_xact_lock(integer, integer) FROM rcm_owner_queue;
     REVOKE EXECUTE ON FUNCTION pg_catalog.pg_advisory_unlock(bigint) FROM rcm_migration;
     GRANT EXECUTE ON FUNCTION pg_catalog.pg_advisory_lock(bigint) TO rcm_application WITH GRANT OPTION;
     GRANT EXECUTE ON FUNCTION pg_catalog.pg_notify(text, text) TO PUBLIC`,
  );
  assert.deepEqual(await catalogueDifferences(server.url(database)), [
    'pg_advisory_lock(bigint): rcm_application EXECUTE WITH GRANT OPTION is held and not declared in bootstrap.ts',
    'pg_advisory_unlock(bigint): rcm_migration EXECUTE is declared in bootstrap.ts and not held',
    'pg_advisory_xact_lock(integer,integer): rcm_owner_queue EXECUTE is declared in bootstrap.ts and not held',
    'pg_notify(text,text): PUBLIC EXECUTE is held and not declared in bootstrap.ts',
  ]);
  // The bootstrap run again puts back what is missing.
  server.sql(database, renderBootstrap(owners, logins));
  assert.ok(
    !(await catalogueDifferences(server.url(database))).some((one) => one.endsWith('not held')),
  );
});

test('take: it holds no lock of a session, listens to nothing and sets nothing, through the pooler too [ADR-014, ADR-031, NFR-RES-08]', async () => {
  const database = await madeQueue(server);
  for (const name of ['take', 'extend', 'sweep', 'steps_used_up', 'lease_time']) {
    const body = server.sql(
      database,
      `SELECT pg_get_functiondef(p.oid) FROM pg_proc p WHERE p.pronamespace = 'queue'::regnamespace AND p.proname = '${name}'`,
    );
    // What stands before the body is of the call alone and goes with it.
    const [, inside = body] = body.split('$function$');
    assert.doesNotMatch(
      inside,
      /\b(?:LISTEN|NOTIFY|pg_notify|set_config|SET\s+(?:LOCAL|SESSION))\b/i,
    );
    assert.doesNotMatch(inside, /pg_(?:try_)?advisory_(?:lock|unlock)|pg_try_advisory/i, name);
    assert.equal(
      [...inside.matchAll(/pg_advisory_xact_lock/g)].length,
      name === 'take' ? 1 : 0,
      name,
    );
  }
  // One connection of the server for two callers, as a login of the pooler that may call it here.
  server.sql(
    database,
    ['take(text,text,text[],integer,integer)', 'extend(uuid[],bytea[])', 'sweep(integer)']
      .map((one) => `GRANT EXECUTE ON FUNCTION queue.${one} TO rcm_application;`)
      .join('\n'),
  );
  put(server, database, { of: 1, count: 4 });
  const one = logins.map((login) =>
    login.name === 'rcm_application' ? { ...login, connections: 1 } : login,
  );
  const pooler = await server.startPooler({
    config: renderPooler(one, {
      ...poolerPlace,
      login: { auth_type: 'trust', auth_file: `${poolerPlace.folder}/users.txt` },
    }),
    users: renderPoolerUsers(one),
  });
  const url = pooler.url(database, 'rcm_application');
  await connected(url, (first) =>
    connected(url, async (second) => {
      const pid = "SELECT pg_backend_pid() AS pid, current_setting('enable_seqscan') AS scans";
      const extended = <Row extends object>(client: Client, text: string): Promise<Row[]> =>
        client
          .query<Row>({ text, queryMode: 'extended' } as { text: string })
          .then(({ rows }) => rows);
      const before = await extended<{ pid: number; scans: string }>(first, pid);
      for (const client of [first, second, first, second]) {
        const [step] = await take(client, { n: 1 });
        assert.ok(step);
        assert.equal((await extend(client, [step]))[0]?.answer, 'extended');
        assert.equal(await swept(client, 1), 0);
        // The connection goes to the next caller with nothing of this one.
        assert.deepEqual(await extended(client, pid), before);
        assert.equal(
          server.sql(database, "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory'"),
          '0',
        );
      }
      assert.deepEqual(await take(first), []);
      assert.equal(before[0]?.scans, 'on');
    }),
  );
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

/** One step for each firm but the one with the highest number, in one statement. */
const everyFirm = (database: string, more: Record<string, string>): void => {
  const row = {
    firm_id: 'id',
    job_id: 'id',
    class: "'bulk'",
    runtime: "'node'",
    step_kind: "'sample.kind'",
    due_at: 'now()',
    crashes: '0',
    ...more,
  };
  server.sql(
    database,
    `INSERT INTO queue.step (${Object.keys(row).join(', ')}, subject_kind, subject_id, step_key,
                             priority, failures, max_crashes, max_failures, state)
     SELECT ${Object.values(row).join(', ')}, 'sample', id, sha256(uuid_send(uuidv7())), 5, 0, 5, 3, 'ready'
       FROM identity.firm WHERE id < (SELECT max(id::text)::uuid FROM identity.firm)`,
  );
};

test('take: a party with nothing to take is told by one look, and is not asked for its steps [ADR-014, NFR-PERF]', async () => {
  const database = await madeQueue(server, 201);
  await connected(server.url(database), async (client) => {
    const texts: string[] = [];
    client.on('notice', ({ message = '' }) => {
      if (message.includes('plan:')) texts.push(message);
    });
    await client.query("LOAD 'auto_explain'");
    await client.query(`SET auto_explain.log_min_duration = 0; SET auto_explain.log_nested_statements = on;
                        SET client_min_messages = log`);
    /** How often a party was asked for its next steps: the one statement that puts them in order. */
    const asked = async (n: number): Promise<number> => {
      texts.length = 0;
      const taken = await take(client, { n, only: ['sample.kind', 'sample.run_kind'] });
      assert.ok(texts.length > 0);
      assert.equal(taken.length, taken.filter(({ job }) => job === firm(201)).length);
      return texts.filter((text) => text.includes('ORDER BY ready.priority')).length;
    };
    for (const more of [
      { due_at: "now() + interval '1 day'" },
      { step_kind: "'sample.other'" },
      { crashes: '1', lease_until: "now() + interval '1 hour'", lease_hash: "sha256('invented')" },
    ]) {
      everyFirm(database, more);
      assert.equal(await asked(10), 0, JSON.stringify(more));
    }
    // The one that has a step beside them is asked, once.
    put(server, database, { of: 201 });
    assert.equal(await asked(1), 1);
    assert.equal(await asked(1), 0);
  });
});

test('take: every read of the steps is of an index, and of few rows, however many wait [ADR-014, NFR-PERF]', async () => {
  for (const known of ['as it is', 'empty', 'one step a firm'] as const) {
    const database = await madeQueue(server, 200);
    // As a superuser, for the server to say the plan of every statement inside.
    await connected(server.url(database), async (client) => {
      // What the server knows of the table is always of a moment before: here of the empty
      // one, with the plans that a session made then, or of many firms with a step each.
      if (known === 'empty') {
        await client.query('ANALYZE queue.step; ANALYZE queue.platform_step');
        for (let round = 0; round < 8; round += 1) {
          await take(client);
          await swept(client, 1);
          await extend(client, [{ id: uuid(999_999), token: randomBytes(32) }]);
        }
      }
      if (known === 'one step a firm') {
        everyFirm(database, { due_at: "now() + interval '1 day'" });
        server.sql(database, 'ANALYZE queue.step; ANALYZE queue.platform_step;');
      }
      put(server, database, { of: 1, count: 1000 });
      put(server, database, {
        of: 1,
        count: 1000,
        more: { step_kind: "'sample.other'", priority: '0' },
      });
      put(server, database, {
        of: 2,
        count: 1000,
        more: { priority: '0', due_at: "now() + interval '1 day'" },
      });
      for (let party = 2; party <= 21; party += 1) put(server, database, { of: party, count: 5 });
      put(server, database, { of: 0, count: 1000 });
      server.sql(
        database,
        `UPDATE queue.step SET lease_until = now() + interval '1 hour', lease_hash = sha256('invented')
          WHERE id IN (SELECT id FROM queue.step WHERE firm_id = '${firm(1)}' ORDER BY priority, due_at LIMIT 5);
         ${known === 'as it is' ? 'ANALYZE queue.step; ANALYZE queue.platform_step;' : ''}`,
      );
      const plans: Node[] = [];
      client.on('notice', ({ message = '' }) => {
        if (message.includes('plan:')) {
          plans.push((JSON.parse(message.slice(message.indexOf('{'))) as { Plan: Node }).Plan);
        }
      });
      await client.query("LOAD 'auto_explain'");
      await client.query(`SET auto_explain.log_min_duration = 0; SET auto_explain.log_analyze = on;
                          SET auto_explain.log_nested_statements = on; SET auto_explain.log_format = json;
                          SET client_min_messages = log`);
      // The first firm is at its cap. Only its kind of the first priority is not asked for.
      const taken = await take(client, { n: 10, cap: 5, only: ['sample.kind', 'sample.run_kind'] });
      assert.equal(taken.length, 10);
      assert.ok(!taken.some(({ job }) => job === firm(1)));
      const others = await take(client, {
        n: 40,
        cap: 100,
        only: ['sample.kind', 'sample.run_kind'],
      });
      assert.equal(others.length, 40);
      await extend(client, taken);
      await swept(client, 10);
      await client.query('SET client_min_messages = warning');
      const read = plans
        .flatMap(nodesOf)
        .filter((node) => ['step', 'platform_step'].includes(node['Relation Name'] ?? ''))
        .filter((node) => node['Node Type'].includes('Scan') || node['Index Name'] !== undefined);
      const names = new Set(read.map((node) => node['Index Name']));
      for (const index of ['step_next', 'step_leased', 'platform_step_next', 'step_used_up']) {
        assert.ok(names.has(index), `${index}: ${[...names].join(', ')}`);
      }
      for (const node of read) {
        const what = `${known} ${JSON.stringify(node)}`;
        assert.match(node['Node Type'], /^(?:Index (?:Only )?Scan|Bitmap Heap Scan)$/, what);
        const rows = node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0);
        assert.ok(rows <= 100, what);
      }
    });
  }
});
