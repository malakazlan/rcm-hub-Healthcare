import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { startProgram, startServer, waitFor, type Pooler, type Program } from '@rcm/test-db';
import { bringRows, productDatabase, productPooler } from '@rcm/test-product';
import {
  folders,
  kindOf,
  linesOf,
  play,
  queued,
  relayTo,
  takerSettings,
  type Line,
  type Played,
} from './test-support/bench.ts';

const server = startServer();
const area = folders(import.meta.dirname);
const program = join(import.meta.dirname, 'test-support', 'program.ts');
const kinds = {
  normal: kindOf('sample.normal'),
  second: kindOf('sample.second', { class: 'bulk' }),
  bulk: kindOf('sample.bulk', { role: 'job_bulk', class: 'bulk' }),
  child: kindOf('sample.child', { runtime: 'node' }),
  parsed: kindOf('sample.parsed', { runtime: 'python' }),
  platform: kindOf('sample.platform', { of: 'platform', role: 'job_platform' }),
  import: kindOf('sample.import', { class: 'import', role: 'import' }),
};
let pooler: Pooler;
let template: string;
let copies = 0;
after(() => {
  area.remove();
  server.stop();
});
before(async () => {
  template = await productDatabase(server);
  await bringRows(server, template, {
    operations: [],
    actions: [],
    stepKinds: Object.values(kinds).map(({ owner, ...kind }) => ({
      ...kind,
      ownerTable: owner.table,
      ownerKey: owner.key,
    })),
  });
  // Each test has a database of its own, and the connections of a login count in all of them.
  server.sql(template, 'ALTER ROLE rcm_queue CONNECTION LIMIT -1');
  pooler = await productPooler(server);
});
/** A database for each test: a step that waits is taken by whoever asks. */
function database(): string {
  const name = `${template}_${String((copies += 1))}`;
  server.sql('postgres', `CREATE DATABASE ${name} TEMPLATE ${template}`);
  return name;
}

const hello = {
  t: 'hello',
  v: 1,
  word: 'job_normal',
  kinds: ['sample.normal'],
  free: 4,
};
const beat = (free: number): object => ({ t: 'beat', free });
const end = (id: string, free: number, outcome = 'finished'): object => ({
  t: 'end',
  id,
  outcome,
  free,
});
const greeting =
  (change: object = {}) =>
  (line: Line): void => {
    line.say({ ...hello, ...change });
    line.say(beat((change as { free?: number }).free ?? hello.free));
  };

interface Bench {
  name: string;
  taker: Program;
  runner: Played;
  folder: string;
}
/** A taker with a runner of the word `job_normal` that the test plays. */
async function bench(
  t: TestContext,
  greet: (line: Line) => void = greeting(),
  { name = database(), more = {} }: { name?: string; more?: Record<string, string> } = {},
): Promise<Bench> {
  const folder = area.make();
  const path = join(folder, 's');
  const runner = await play(t, path, greet);
  const taker = startProgram(t, program, {
    ...takerSettings(
      folder,
      { job_normal: path },
      server.url(name, 'rcm_queue'),
      Object.values(kinds),
    ),
    ...more,
  });
  return { name, taker, runner, folder };
}
const last = ({ lines }: Played): Line => {
  const line = lines.at(-1);
  assert.ok(line);
  return line;
};
const crashesOf = (name: string, job: string): string =>
  server.sql(
    name,
    `SELECT string_agg(crashes::text, ' ' ORDER BY id) FROM queue.step WHERE job_id = '${job}'`,
  );

test('taker: a step goes to the runner that names its kind, with the token of its lease [ADR-014, LD-204]', async (t) => {
  const name = database();
  const { steps } = queued(server, name, kinds.normal);
  const { runner, taker } = await bench(t, greeting(), {
    name,
    more: { TEST_DATABASE: pooler.url(name, 'rcm_queue') },
  });
  await waitFor('the step', () => runner.lines.length > 0 && last(runner).steps().length > 0);
  const [step] = last(runner).steps();
  assert.equal(step?.id, steps[0]);
  assert.deepEqual(Object.keys(step ?? {}), ['t', 'id', 'token']);
  const hashes = server.sql(
    name,
    `SELECT sha256(decode('${step?.token ?? ''}', 'base64')) = lease_hash FROM queue.step`,
  );
  assert.equal(hashes, 't');
  const bytes = Buffer.from(step?.token ?? '', 'base64');
  for (const form of [step?.token ?? '', bytes.toString('hex')]) {
    assert.ok(!taker.output().includes(form));
  }
});

test('taker: it takes only what is of the word of the path, of a firm, and needs no child program [ADR-014, LD-204]', async (t) => {
  const name = database();
  const others = [kinds.bulk, kinds.child, kinds.parsed, kinds.import];
  const jobs = others.map((kind) => queued(server, name, kind).job);
  const { job, steps } = queued(server, name, kinds.normal);
  const named = [...Object.values(kinds).map(({ code }) => code), 'sample.unknown'];
  const { runner, taker } = await bench(t, greeting({ kinds: named }), { name });
  await waitFor('its own step', () => runner.lines.length > 0 && last(runner).steps().length > 0);
  // Longer than every wait between two rounds of a class that is asked for.
  await pause(2500);
  assert.deepEqual(
    last(runner)
      .steps()
      .map(({ id }) => id),
    steps,
  );
  assert.equal(crashesOf(name, job), '1');
  for (const other of jobs) assert.equal(crashesOf(name, other), '0');
  // Two of the eight are its own, and it is told once.
  assert.deepEqual(
    linesOf(taker.output()).filter(({ code }) => code === 'queue.kind_left_out'),
    [{ code: 'queue.kind_left_out', component: 'job_normal', count: 6 }],
  );
});

test('taker: a runner that says another word than its path gets nothing [LD-204]', async (t) => {
  const name = database();
  const { job } = queued(server, name, kinds.bulk);
  const other = queued(server, name, kinds.normal).job;
  const { runner, taker } = await bench(
    t,
    greeting({ word: 'job_bulk', kinds: ['sample.bulk', 'sample.normal'] }),
    { name },
  );
  await waitFor('two tries', () => runner.lines.length >= 2);
  await waitFor('the end of the first', () => runner.lines[0]?.isOver() === true);
  assert.deepEqual(
    runner.lines.flatMap((line) => line.steps()),
    [],
  );
  assert.deepEqual([crashesOf(name, job), crashesOf(name, other)], ['0', '0']);
  assert.deepEqual(
    linesOf(taker.output()).filter(({ component }) => component !== undefined),
    [
      { code: 'channel.refused', component: 'job_normal', reason: 'other_word' },
      { code: 'channel.lost', component: 'job_normal' },
    ],
  );
});

test('taker: a runner never has more steps than it has places, whatever it says when [ADR-014, LD-204]', async (t) => {
  const name = database();
  const { steps } = queued(server, name, kinds.normal, { count: 12 });
  const { runner } = await bench(t, greeting({ free: 3 }), {
    name,
    more: { RCM_TAKER_FIRM_CAPS: 'normal=1000' },
  });
  await waitFor('three steps', () => runner.lines.length > 0 && last(runner).steps().length === 3);
  const line = last(runner);
  // Said before the steps had come: they are of its places all the same.
  line.say(beat(3));
  await pause(1500);
  assert.equal(line.steps().length, 3);
  // One end is one place, and it is filled at once and not at the next poll.
  const begun = performance.now();
  line.say(end(line.steps()[0]?.id ?? '', 1));
  await waitFor('one more', () => line.steps().length === 4);
  assert.ok(performance.now() - begun < 2500);
  // Its own number wins where it is the smaller.
  line.say(end(line.steps()[1]?.id ?? '', 0));
  await pause(1500);
  assert.equal(line.steps().length, 4);
  line.say(beat(1));
  await waitFor('the fifth', () => line.steps().length === 5);
  for (let at = 2; at < 12; at += 1) {
    await waitFor('the next', () => line.steps().length > at);
    line.say(end(line.steps()[at]?.id ?? '', 1));
  }
  await pause(300);
  assert.deepEqual(new Set(line.steps().map(({ id }) => id)), new Set(steps));
  assert.equal(line.steps().length, 12);
});

test('taker: a runner that could do nothing with a step waits a second for the next [LD-204]', async (t) => {
  for (const outcome of ['unknown', 'again', 'refused']) {
    const name = database();
    queued(server, name, kinds.normal, { count: 2 });
    const { runner } = await bench(t, greeting({ free: 1 }), {
      name,
      more: { RCM_TAKER_FIRM_CAPS: 'normal=1000' },
    });
    await waitFor('a step', () => runner.lines.length > 0 && last(runner).steps().length === 1);
    const line = last(runner);
    const begun = performance.now();
    line.say(end(line.steps()[0]?.id ?? '', 1, outcome));
    await waitFor('the next', () => line.steps().length === 2);
    assert.ok(performance.now() - begun >= 1000, outcome);
  }
});

test('taker: steps of an earlier connection keep their places, whatever a late beat says [ADR-014, LD-204]', async (t) => {
  const name = database();
  queued(server, name, kinds.normal, { count: 8 });
  // Four places, of which two hold steps that an earlier taker sent.
  const { runner } = await bench(
    t,
    (line) => {
      line.say(hello);
      line.say(beat(2));
    },
    { name, more: { RCM_TAKER_FIRM_CAPS: 'normal=1000' } },
  );
  await waitFor('two steps', () => runner.lines.length > 0 && last(runner).steps().length === 2);
  const line = last(runner);
  // Said before the two had come.
  line.say(beat(2));
  await pause(1500);
  assert.equal(line.steps().length, 2);
  // Every step is over, and every place can be had.
  line.say(end(line.steps()[0]?.id ?? '', 3));
  line.say(end(line.steps()[1]?.id ?? '', 4));
  await waitFor('four more', () => line.steps().length === 6);
  await pause(1500);
  assert.equal(line.steps().length, 6);
});

test('taker: nothing is taken for a runner before its first beat [LD-204]', async (t) => {
  const name = database();
  const { job } = queued(server, name, kinds.normal);
  const { runner } = await bench(
    t,
    (line) => {
      line.say(hello);
    },
    { name },
  );
  await waitFor('its connection', () => runner.lines.length === 1);
  await pause(2000);
  assert.equal(last(runner).steps().length, 0);
  assert.equal(crashesOf(name, job), '0');
  last(runner).say(beat(4));
  await waitFor('the step', () => last(runner).steps().length === 1);
});

test('taker: two classes of one runner share its places, and neither waits behind the other for ever [LD-204]', async (t) => {
  const name = database();
  queued(server, name, kinds.normal, { count: 30 });
  const { steps } = queued(server, name, kinds.second, { count: 2 });
  const { runner } = await bench(
    t,
    greeting({ kinds: ['sample.normal', 'sample.second'], free: 1 }),
    // A step that a test says is over still runs for the database.
    { name, more: { RCM_TAKER_FIRM_CAPS: 'normal=1000,bulk=1000' } },
  );
  await waitFor('a step', () => runner.lines.length > 0 && last(runner).steps().length > 0);
  const line = last(runner);
  for (let at = 0; at < 6; at += 1) {
    await waitFor('the next', () => line.steps().length === at + 1);
    line.say(end(line.steps()[at]?.id ?? '', 1));
  }
  const got = line.steps().map(({ id }) => id);
  assert.ok(
    steps.every((id) => got.includes(id)),
    'both of the second class came among the first',
  );
});

test('taker: once a runner is lost nothing more is asked for in its round [ADR-014, LD-204]', async (t) => {
  const name = database();
  const signature = 'text, text, text[], integer, integer';
  // Slow, so that the connection ends while the first of the two classes is asked for.
  server.sql(
    name,
    `CREATE SCHEMA sample;
     CREATE TABLE sample.asked (class text);
     ALTER FUNCTION queue.take(${signature}) RENAME TO take_of_the_product;
     CREATE FUNCTION queue.take(of_class text, text, text[], integer, integer)
     RETURNS TABLE(id uuid, side text, job uuid, class text, kind text, token bytea)
     LANGUAGE plpgsql SECURITY DEFINER
     AS $$ BEGIN PERFORM pg_sleep(1); INSERT INTO sample.asked VALUES (of_class); END $$;`,
  );
  let greetings = 0;
  const { runner } = await bench(
    t,
    (line) => {
      greetings += 1;
      if (greetings === 1) greeting({ kinds: ['sample.normal', 'sample.second'] })(line);
    },
    { name },
  );
  const asked = (): string => server.sql(name, 'SELECT count(*) FROM sample.asked');
  await waitFor(
    'the first take',
    () =>
      server.sql(
        name,
        `SELECT count(*) FROM pg_stat_activity
          WHERE datname = '${name}' AND state = 'active' AND query LIKE '%queue.take(%' AND usename = 'rcm_queue'`,
      ) === '1',
  );
  runner.lines[0]?.drop();
  await waitFor('its end', () => asked() === '1');
  await pause(1500);
  assert.equal(asked(), '1');
});

test('taker: a firm has half the places of a class, rounded up, unless it is told otherwise [LD-204]', async (t) => {
  for (const [more, count] of [
    [{}, 2],
    [{ RCM_TAKER_FIRM_CAPS: 'normal=1' }, 1],
  ] as const) {
    const name = database();
    queued(server, name, kinds.normal, { count: 6 });
    const { runner } = await bench(t, greeting({ free: 3 }), { name, more });
    await waitFor('steps', () => runner.lines.length > 0 && last(runner).steps().length > 0);
    await pause(1500);
    assert.equal(last(runner).steps().length, count);
  }
});

test('taker: what a runner may not say closes the connection, by its reason [LD-204]', async (t) => {
  const none = '0193a000-0000-7000-8000-0000000000a1';
  const cases: [string, (line: Line) => void, string][] = [
    [
      'too long',
      (line) => {
        line.say('x'.repeat(4097));
      },
      'too_long',
    ],
    [
      'no JSON',
      (line) => {
        line.say('hello');
      },
      'no_message',
    ],
    [
      'an unknown t',
      (line) => {
        line.say({ ...hello, t: 'hullo' });
      },
      'no_message',
    ],
    [
      'an extra field',
      (line) => {
        line.say({ ...hello, more: 1 });
      },
      'no_message',
    ],
    [
      'another version',
      (line) => {
        line.say({ ...hello, v: 2 });
      },
      'no_message',
    ],
    [
      'a step',
      (line) => {
        line.say({ t: 'step', id: none, token: 'x' });
      },
      'no_message',
    ],
    [
      'no hello',
      (line) => {
        line.say(beat(1));
      },
      'no_hello',
    ],
    [
      'two',
      (line) => {
        line.say(hello);
        line.say(hello);
      },
      'second_hello',
    ],
    [
      'more places than it has',
      (line) => {
        line.say(hello);
        line.say(beat(5));
      },
      'too_many_places',
    ],
    [
      'fewer than none',
      (line) => {
        line.say(hello);
        line.say(beat(-1));
      },
      'no_message',
    ],
    [
      'a part of a place',
      (line) => {
        line.say(hello);
        line.say(beat(0.5));
      },
      'no_message',
    ],
    [
      'a step it was not sent',
      (line) => {
        line.say(hello);
        line.say(end(none, 4));
      },
      'step_not_sent',
    ],
    [
      'an id that is none',
      (line) => {
        line.say(hello);
        line.say(end('a1', 4));
      },
      'no_message',
    ],
    [
      'a flood',
      (line) => {
        line.say(hello);
        for (let at = 0; at < 2100; at += 1) line.say(beat(4));
      },
      'too_many',
    ],
  ];
  const name = database();
  await Promise.all(
    cases.map(async ([what, greet, reason]) => {
      const { runner, taker } = await bench(t, greet, { name });
      await waitFor(`the end after ${what}`, () => runner.lines[0]?.isOver() === true, 40);
      await waitFor(`its line after ${what}`, () => taker.output().includes('channel.refused'));
      const told = linesOf(taker.output()).filter(({ code }) => code === 'channel.refused');
      assert.deepEqual(told, [{ code: 'channel.refused', component: 'job_normal', reason }], what);
      assert.deepEqual(runner.lines[0]?.steps(), [], what);
      taker.signal('SIGTERM');
      await taker.ended;
    }),
  );
});

test('taker: a runner that falls silent is lost, tried again, and told of once [LD-204]', async (t) => {
  const { runner, taker } = await bench(t);
  await waitFor('the first connection', () => runner.lines.length === 1);
  const begun = performance.now();
  // The runner says nothing after its greeting.
  await waitFor('the second connection', () => runner.lines.length === 2, 25);
  const lasted = performance.now() - begun;
  assert.ok(lasted > 14_000 && lasted < 20_000, `${String(lasted)} ms`);
  runner.close();
  await pause(3500);
  const told = (): unknown[] =>
    linesOf(taker.output())
      .map(({ code }) => code)
      .filter((code) => String(code).startsWith('channel.'));
  assert.deepEqual(told(), ['channel.lost', 'channel.back', 'channel.lost']);
});

test('taker: it sweeps, and settles the jobs whose steps are over [ADR-014, LD-204]', async (t) => {
  const name = database();
  // No runner has its kind: nothing but the sweep and the settling touches it.
  const { job } = queued(server, name, kinds.bulk, {
    more: `crashes = max_crashes, lease_until = now() - interval '1 second', lease_hash = sha256('invented')`,
  });
  await bench(t, greeting(), { name });
  await waitFor(
    'the end of the job',
    () => server.sql(name, `SELECT state FROM identity.job WHERE id = '${job}'`) === 'failed',
  );
});

test('taker: it settles the runs of the platform, a hundred at a time and at once while there are more [ADR-014, LD-204]', async (t) => {
  const name = database();
  // Each run has one step, which has failed: nothing but the settling is left to do.
  server.sql(
    name,
    `WITH run AS (
       INSERT INTO identity.platform_job (purpose, run_key, concerned_firm_id, state, recurring)
       SELECT 'metering', sha256(uuid_send(gen_random_uuid())), NULL, 'queued', false
         FROM generate_series(1, 350) RETURNING id)
     INSERT INTO queue.platform_step
       (platform_job_id, class, runtime, step_kind, subject_kind, subject_id, step_key, priority, due_at,
        crashes, failures, max_crashes, max_failures, state, failed_code, failed_at)
     SELECT id, 'normal', 'none', 'sample.platform', 'sample', uuidv7(), sha256(uuid_send(gen_random_uuid())),
            5, now(), 5, 0, 5, 3, 'failed', 'crashes_used_up', now() FROM run`,
  );
  await bench(t, greeting(), { name });
  const settled = (): number =>
    Number(server.sql(name, `SELECT count(*) FROM identity.platform_job WHERE state = 'failed'`));
  await waitFor('the first', () => settled() > 0);
  // Before the next round of five seconds.
  await waitFor('all of them', () => settled() === 350, 4);
});

test('taker: a lock and a connection that are not had in time cost a round and not the taker [ADR-055, LD-204]', async (t) => {
  const name = database();
  const { runner, taker } = await bench(t, greeting(), { name });
  await waitFor('its connection', () => runner.lines.length === 1);
  const beating = setInterval(() => {
    last(runner).say(beat(4));
  }, 5000);
  t.after(() => {
    clearInterval(beating);
  });
  const told = (): unknown[] =>
    linesOf(taker.output()).filter(({ code }) => code === 'queue.call_failed');
  // How the database answers when another take holds the class: `openQueue` is tested on the lock.
  const signature = 'text, text, text[], integer, integer';
  server.sql(
    name,
    // In one transaction: the taker asks meanwhile, and there always is a function.
    `BEGIN;
     ALTER FUNCTION queue.take(${signature}) RENAME TO take_of_the_product;
     CREATE FUNCTION queue.take(${signature})
     RETURNS TABLE(id uuid, side text, job uuid, class text, kind text, token bytea) LANGUAGE plpgsql
     AS $$ BEGIN RAISE EXCEPTION 'busy' USING ERRCODE = 'lock_not_available'; END $$;
     COMMIT;`,
  );
  const { steps } = queued(server, name, kinds.normal);
  // Longer than the longest wait between two rounds, so that several failed.
  await pause(11_500);
  const locked = { code: 'queue.call_failed', op: 'queue.take', reason: 'lock_timeout', count: 1 };
  assert.deepEqual(told(), [{ ...locked, why: '55P03' }]);
  server.sql(
    name,
    `BEGIN;
     DROP FUNCTION queue.take(${signature});
     ALTER FUNCTION queue.take_of_the_product(${signature}) RENAME TO take;
     COMMIT;`,
  );
  await waitFor('the step', () => last(runner).steps().length === 1);
  assert.equal(last(runner).steps()[0]?.id, steps[0]);
  last(runner).say(end(steps[0] ?? '', 4));

  // No connection is to be had, by anybody.
  t.after(() => server.sql(name, 'ALTER ROLE rcm_queue CONNECTION LIMIT -1'));
  server.sql(
    name,
    `ALTER ROLE rcm_queue CONNECTION LIMIT 0;
     SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'rcm_queue'`,
  );
  await waitFor('its line', () =>
    told().some((line) => (line as { reason?: string }).reason === 'busy'),
  );
  server.sql(name, 'ALTER ROLE rcm_queue CONNECTION LIMIT -1');
  const next = queued(server, name, kinds.normal);
  await waitFor('the next step', () => last(runner).steps().length === 2);
  assert.equal(last(runner).steps()[1]?.id, next.steps[0]);
  assert.equal(runner.lines.length, 1);
  assert.equal(taker.isOver(), false);
});

const health = (folder: string): number | null =>
  spawnSync(process.execPath, [join(import.meta.dirname, 'health.ts')], {
    env: { PATH: process.env.PATH, RCM_TAKER_STATE_FILE: join(folder, 'state') },
  }).status;

test('taker: a database that is cut off is told of, and ends its health within 20 seconds [LD-204]', async (t) => {
  const name = database();
  const relay = await relayTo(t, server.url(name, 'rcm_queue'));
  const { taker, folder } = await bench(t, greeting(), {
    name,
    more: { TEST_DATABASE: relay.url },
  });
  await waitFor('its health', () => health(folder) === 0);
  relay.cut();
  await waitFor('the end of its health', () => health(folder) === 1, 20);
  assert.equal(taker.isOver(), false);
  await waitFor('its line', () => taker.output().includes('queue.call_failed'));
  const told = linesOf(taker.output()).filter(({ code }) => code === 'queue.call_failed');
  assert.equal(new Set(told.map(({ reason }) => reason)).size, told.length, 'each kind once');
});

test('taker: its health ends when its loop is held [LD-204]', async (t) => {
  const { taker, folder } = await bench(t);
  await waitFor('its health', () => health(folder) === 0);
  taker.signal('SIGSTOP');
  await waitFor('the end of its health', () => health(folder) === 1, 20);
  taker.signal('SIGCONT');
  await waitFor('its health again', () => {
    assert.equal(taker.isOver(), false, taker.output());
    return health(folder) === 0;
  });
});

test('taker: a stop ends it within its limits and leaves nothing [LD-204]', async (t) => {
  const name = database();
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    const { taker, runner, folder } = await bench(t, greeting(), { name });
    const connections = (): string =>
      server.sql(
        name,
        `SELECT count(*) FROM pg_stat_activity WHERE usename = 'rcm_queue' AND datname = '${name}'`,
      );
    await waitFor('its connections', () => connections() !== '0');
    await waitFor('the runner', () => runner.lines.length === 1);
    const begun = performance.now();
    taker.signal(signal);
    assert.equal(await taker.ended, 0);
    assert.ok(performance.now() - begun < 5000);
    await waitFor('the end of its connections', () => connections() === '0', 2);
    await waitFor('the end of its line', () => last(runner).isOver(), 2);
    assert.equal(existsSync(join(folder, 'state')), false);
    assert.equal(linesOf(taker.output()).at(-1)?.code, 'service.stop');
  }
});

test('taker: a setting that is wrong ends it with one line [LD-204]', async (t) => {
  const taker = startProgram(t, join(import.meta.dirname, 'main.ts'), { RCM_TAKER_RUNNER: 'x' });
  assert.equal(await taker.ended, 1);
  const lines = taker.output().split('\n').slice(0, -1);
  assert.match(lines[0] ?? '', /error\.unhandled.*setting\.unknown/);
  assert.deepEqual(
    lines.map((line) => (JSON.parse(line) as { code: string }).code),
    ['error.unhandled'],
  );
});
