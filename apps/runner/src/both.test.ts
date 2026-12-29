import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { catalogue, rows, type StepKind } from '@rcm/catalogue';
import { startProgram, startServer, waitFor, type Pooler, type Program } from '@rcm/test-db';
import { bringRows, productDatabase, productPooler } from '@rcm/test-product';
import { addressIn, codesOf, folders, runnerSettings } from './test-support/bench.ts';
import { fixture, kinds, queued, stepRan, stepRun } from './test-support/product.ts';

// The taker and the runners together, as the programs that they are, each with its own login
// through the pooler.
const server = startServer();
const area = folders(import.meta.dirname);
const programs = {
  runner: join(import.meta.dirname, 'test-support', 'program.ts'),
  taker: join(import.meta.dirname, '../../taker/src/test-support/program.ts'),
};
let name: string;
let pooler: Pooler;
after(() => {
  area.remove();
  server.stop();
});
before(async () => {
  name = await productDatabase(server);
  server.sql(name, fixture);
  const registry = catalogue([stepRun], [stepRan]);
  assert.ok(registry.ok, registry.ok ? '' : registry.problems.join('\n'));
  await bringRows(server, name, {
    ...rows(registry),
    stepKinds: Object.values(kinds).map(({ owner, ...kind }) => ({
      ...kind,
      ownerTable: owner.table,
      ownerKey: owner.key,
    })),
  });
  pooler = await productPooler(server);
});
const sql = (text: string): string => server.sql(name, text);
/** Shorter than the product's, in this database alone. */
const leasesLast = (time: string): string =>
  sql(
    `CREATE OR REPLACE FUNCTION queue.lease_time() RETURNS interval LANGUAGE sql IMMUTABLE
     AS $$ SELECT interval '${time}' $$`,
  );
const stepsLast = (seconds: number): string =>
  sql(`UPDATE sample.pace SET seconds = ${String(seconds)}`);

type Word = 'job_interactive' | 'job_normal' | 'job_bulk';
interface Runner extends Program {
  word: Word;
  folder: string;
}
function runnerOf(
  t: TestContext,
  word: Word,
  more: Record<string, string> = {},
  folder = area.make(),
): Runner {
  const settings = runnerSettings(folder, word, pooler.url(name, `rcm_${word}`));
  return { ...startProgram(t, programs.runner, { ...settings, ...more }), word, folder };
}
function takerOf(t: TestContext, runners: Runner[], more: Record<string, string> = {}): Program {
  const folder = area.make();
  return startProgram(t, programs.taker, {
    RCM_TAKER_DATABASE_URL: addressIn(folder, 'rcm_queue'),
    RCM_TAKER_RUNNERS: runners.map((one) => `${one.word}=${join(one.folder, 's')}`).join(','),
    RCM_TAKER_STATE_FILE: join(folder, 'state'),
    RCM_TAKER_FIRM_CAPS: 'interactive=1000,normal=1000,bulk=1000',
    TEST_DATABASE: pooler.url(name, 'rcm_queue'),
    // With all of them, as the list of the product is one for both programs.
    TEST_KINDS: JSON.stringify(
      Object.values(kinds).map((kind: StepKind) => ({
        ...kind,
        owner: { table: 'sample.note', key: 'id' },
      })),
    ),
    ...more,
  });
}
const jobState = (job: string): string => sql(`SELECT state FROM identity.job WHERE id = '${job}'`);
const isDone = (job: string) => (): boolean => jobState(job) === 'done';
const inList = (steps: string[]): string => steps.map((id) => `'${id}'`).join(', ');

/**
 * Every token of a step while it is leased is known to nobody here: the taker and the runner
 * alone have it. So what they wrote is searched for whatever has the form of one, and for the
 * hashes that the database holds.
 */
function searched(...ran: Program[]): void {
  for (const { output } of ran) {
    assert.doesNotMatch(output(), /[A-Za-z0-9+/]{43}=/);
    assert.doesNotMatch(output(), /[0-9a-f]{64}/i);
    // Each line is one of the logger, with the fields that it knows.
    for (const line of output().split('\n').slice(0, -1))
      assert.doesNotMatch(line, /dropped|token/);
  }
}

test('programs: a step that a person queued is taken, handed to its runner, run by the dispatcher, and its job is done [ADR-003, ADR-014, LD-204]', async (t) => {
  // The taker is there first: it waits for its runner.
  const folder = area.make();
  const taker = takerOf(t, [{ word: 'job_normal', folder } as Runner]);
  await waitFor('its first try', () => taker.output().includes('channel.lost'));
  const runner = runnerOf(t, 'job_normal', {}, folder);
  await waitFor('its runner', () => taker.output().includes('channel.back'));
  const { job, steps } = queued(server, name, kinds.job_normal);
  await waitFor('the end of the job', isDone(job));
  assert.equal(
    sql(`SELECT login FROM sample.run WHERE step_id IN (${inList(steps)})`),
    'rcm_job_normal',
  );
  assert.equal(
    sql(`SELECT action || ' ' || outcome FROM audit.event WHERE job_id = '${job}'`),
    'step.ran done',
  );
  assert.equal(sql(`SELECT count(*) FROM queue.step WHERE job_id = '${job}'`), '0');
  assert.deepEqual(codesOf(taker.output()), ['service.start', 'channel.lost', 'channel.back']);
  searched(taker, runner);
});

test('programs: a step reaches the runner of its word and no other, and is taken once [ADR-014, LD-203, LD-204]', async (t) => {
  // What each take counted, looked at when its step ends: the row is gone after it.
  sql(
    `CREATE TABLE sample.taken (step_id uuid, crashes integer);
     GRANT USAGE ON SCHEMA sample TO rcm_owner_queue;
     CREATE FUNCTION sample.keep() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS
     $$ BEGIN INSERT INTO sample.taken VALUES (OLD.id, OLD.crashes); RETURN OLD; END $$;
     CREATE TRIGGER keep AFTER DELETE ON queue.step FOR EACH ROW EXECUTE FUNCTION sample.keep();`,
  );
  t.after(() => sql('DROP TRIGGER keep ON queue.step'));
  const runners = [runnerOf(t, 'job_normal'), runnerOf(t, 'job_bulk')];
  const taker = takerOf(t, runners);
  const normal = queued(server, name, kinds.job_normal, 20);
  const bulk = queued(server, name, kinds.job_bulk, 20);
  const child = queued(server, name, kinds.child);
  await waitFor('the end of both', () => isDone(normal.job)() && isDone(bulk.job)(), 60);
  for (const [login, { steps }] of [
    ['rcm_job_normal', normal],
    ['rcm_job_bulk', bulk],
  ] as const) {
    assert.equal(
      sql(`SELECT login || ' ' || count(*) FROM sample.run
            WHERE step_id IN (${inList(steps)}) GROUP BY login`),
      `${login} 20`,
    );
    assert.equal(
      sql(
        `SELECT count(*) || ' ' || max(crashes) FROM sample.taken WHERE step_id IN (${inList(steps)})`,
      ),
      '20 1',
    );
  }
  // One that needs a child program waits for a runner that has it.
  assert.equal(
    sql(`SELECT state || ' ' || crashes FROM queue.step WHERE job_id = '${child.job}'`),
    'ready 0',
  );
  assert.ok(![taker, ...runners].some(({ output }) => output().includes('operation.')));
});

test('programs: thirty steps run on four places, never more at once [ADR-014, LD-204]', async (t) => {
  stepsLast(0.2);
  t.after(() => stepsLast(0));
  const runner = runnerOf(t, 'job_normal');
  takerOf(t, [runner]);
  const { job, steps } = queued(server, name, kinds.job_normal, 30);
  await waitFor('the end of all', isDone(job), 60);
  assert.equal(
    sql(
      `SELECT count(*) || ' ' || max(beside) FROM sample.run WHERE step_id IN (${inList(steps)})`,
    ),
    '30 4',
  );
});

test('programs: a taker that is killed costs no step that runs, and the next hands out the rest [ADR-014, LD-204]', async (t) => {
  stepsLast(4);
  t.after(() => stepsLast(0));
  const runner = runnerOf(t, 'job_normal');
  const first = takerOf(t, [runner]);
  const { job, steps } = queued(server, name, kinds.job_normal, 6);
  const crashes = (): string =>
    sql(`SELECT coalesce(sum(crashes), 0) FROM queue.step WHERE job_id = '${job}'`);
  // Seen in the runner's own sessions: a step that was taken may not have been sent yet, and
  // then nothing but the end of its lease gives it back.
  await waitFor(
    'four that run',
    () =>
      sql(`SELECT count(*) FROM pg_stat_activity
            WHERE usename = 'rcm_job_normal' AND state = 'active' AND query LIKE '%pg_sleep%'`) ===
      '4',
  );
  first.signal('SIGKILL');
  await first.ended;
  await waitFor(
    'the four that ran',
    () => sql(`SELECT count(*) FROM queue.step WHERE job_id = '${job}'`) === '2',
  );
  assert.equal(crashes(), '0', 'nobody took another');
  const second = takerOf(t, [runner]);
  await waitFor('the end of all', isDone(job));
  assert.equal(sql(`SELECT count(*) FROM sample.run WHERE step_id IN (${inList(steps)})`), '6');
  searched(first, second, runner);
});

test('programs: a step whose runner is killed is taken again when its lease has run out [ADR-014, LD-204]', async (t) => {
  leasesLast('4 seconds');
  t.after(() => leasesLast('90 seconds'));
  const first = runnerOf(t, 'job_normal', { TEST_HOLD_MS: '60000' });
  const taker = takerOf(t, [first]);
  const { job, steps } = queued(server, name, kinds.job_normal);
  const crashes = (): string => sql(`SELECT crashes FROM queue.step WHERE job_id = '${job}'`);
  await waitFor('its take', () => crashes() === '1');
  first.signal('SIGKILL');
  await first.ended;
  const second = runnerOf(t, 'job_normal', {}, first.folder);
  await waitFor('the end of the job', isDone(job));
  assert.equal(sql(`SELECT count(*) FROM sample.run WHERE step_id IN (${inList(steps)})`), '1');
  searched(taker, first, second);
});

test('programs: a step that waits longer than its lease is not taken a second time: its runner extends it [ADR-014, LD-204]', async (t) => {
  leasesLast('34 seconds');
  t.after(() => leasesLast('90 seconds'));
  // Held before its first transaction, where no lock of a row keeps it.
  const runner = runnerOf(t, 'job_normal', { TEST_HOLD_MS: '42000' });
  const taker = takerOf(t, [runner]);
  const { job } = queued(server, name, kinds.job_normal);
  const crashes = (): string => sql(`SELECT crashes FROM queue.step WHERE job_id = '${job}'`);
  await waitFor('its take', () => crashes() === '1');
  let most = '1';
  await waitFor(
    'the end of the job',
    () => {
      const now = crashes();
      if (now !== '' && now !== '1') most = now;
      return isDone(job)();
    },
    60,
  );
  assert.equal(most, '1');
  assert.ok(!runner.output().includes('leases.not_extended'));
  searched(taker, runner);
});
