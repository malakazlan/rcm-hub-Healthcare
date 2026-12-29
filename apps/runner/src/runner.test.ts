import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { rows, catalogue } from '@rcm/catalogue';
import { startProgram, startServer, waitFor, type Pooler, type Program } from '@rcm/test-db';
import { bringRows, productDatabase, productPooler } from '@rcm/test-product';
import { refuseFolder } from './socket.ts';
import {
  codesOf,
  folders,
  peerOf,
  relayTo,
  runnerSettings,
  type Peer,
} from './test-support/bench.ts';
import { fixture, kinds, queued, stepRan, stepRun } from './test-support/product.ts';

const server = startServer();
const area = folders(import.meta.dirname);
const program = join(import.meta.dirname, 'test-support', 'program.ts');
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

const connectionsOf = (): string =>
  sql(`SELECT count(*) FROM pg_stat_activity WHERE usename = 'rcm_job_normal' AND state <> 'idle'`);

/** A runner of a folder of its own, which listens. */
async function started(
  t: TestContext,
  more: Record<string, string> = {},
  folder = area.make(),
): Promise<Program & { path: string; folder: string }> {
  const settings = runnerSettings(folder, 'job_normal', pooler.url(name, 'rcm_job_normal'));
  const made = startProgram(t, program, { ...settings, ...more });
  await waitFor('its start', () => made.output().includes('service.start') || made.isOver());
  return { ...made, path: join(folder, 's'), folder };
}
const beat = (free: number): object => ({ t: 'beat', free });
const beats = (peer: Peer): unknown[] => peer.lines().filter(({ t }) => t === 'beat');
const ends = (peer: Peer): Record<string, unknown>[] => peer.lines().filter(({ t }) => t === 'end');

/** The login of the taker takes the steps of a job, and gives back their lines. */
const takenLines = (job: string): string[] =>
  server
    .script(
      name,
      'rcm_queue',
      `SELECT '{"t":"step","id":"' || t.id || '","token":"' || encode(t.token, 'base64') || '"}'
         FROM queue.take('normal', 'none', '{sample.normal}', 100, 1000) AS t WHERE t.job = '${job}'`,
    )
    .split('\n');
const none = '0193a000-0000-7000-8000-0000000000a1';
/** Of no step: 32 bytes that nobody was given. */
const invented = Buffer.alloc(32, 7).toString('base64');

test('runner: it says its word, its kinds and its places, and runs a step that it is sent [ADR-014, LD-204]', async (t) => {
  const runner = await started(t);
  assert.equal(statSync(runner.path).mode & 0o777, 0o660);
  const peer = peerOf(runner.path);
  await waitFor('its hello', () => peer.lines().length === 2);
  assert.deepEqual(peer.lines(), [
    // The kind that needs a child program is not among them.
    { t: 'hello', v: 1, word: 'job_normal', kinds: ['sample.normal'], free: 4 },
    beat(4),
  ]);
  const { job, steps } = queued(server, name, kinds.job_normal);
  for (const line of takenLines(job)) peer.socket.write(`${line}\n`);
  await waitFor('its end', () => ends(peer).length === 1);
  assert.deepEqual(ends(peer), [{ t: 'end', id: steps[0], outcome: 'job_done', free: 4 }]);
  assert.equal(sql(`SELECT state FROM identity.job WHERE id = '${job}'`), 'done');
  assert.equal(
    sql(`SELECT login FROM sample.run WHERE step_id = '${steps[0] ?? ''}'`),
    'rcm_job_normal',
  );
  assert.equal(sql(`SELECT count(*) FROM audit.event WHERE job_id = '${job}'`), '1');
  await waitFor('a beat on its own', () => beats(peer).length === 2);
});

test('runner: a step without a free place, and one that runs already, are refused and not run [LD-204]', async (t) => {
  sql('UPDATE sample.pace SET seconds = 1.5');
  t.after(() => sql('UPDATE sample.pace SET seconds = 0'));
  const runner = await started(t, { RCM_RUNNER_PLACES: '2' });
  const peer = peerOf(runner.path);
  const { job } = queued(server, name, kinds.job_normal, 2);
  const [first = '', second = ''] = takenLines(job);
  const idOf = (line: string): unknown => (JSON.parse(line) as { id: unknown }).id;
  peer.socket.write(`${first}\n${first}\n${second}\n`);
  peer.socket.write(`${JSON.stringify({ t: 'step', id: none, token: invented })}\n`);
  await waitFor('all four ends', () => ends(peer).length === 4);
  assert.deepEqual(ends(peer).slice(0, 2), [
    { t: 'end', id: idOf(first), outcome: 'refused', free: 1 },
    { t: 'end', id: none, outcome: 'refused', free: 0 },
  ]);
  assert.deepEqual(
    new Set(
      ends(peer)
        .slice(2)
        .map(({ id }) => id),
    ),
    new Set([idOf(first), idOf(second)]),
  );
  assert.equal(sql(`SELECT count(*) FROM audit.event WHERE job_id = '${job}'`), '2');
});

test('runner: a step goes on when its connection is lost, and its end is told to nobody else [ADR-014, LD-204]', async (t) => {
  sql('UPDATE sample.pace SET seconds = 2');
  t.after(() => sql('UPDATE sample.pace SET seconds = 0'));
  const runner = await started(t);
  const first = peerOf(runner.path);
  const { job } = queued(server, name, kinds.job_normal);
  first.socket.write(`${takenLines(job)[0] ?? ''}\n`);
  await waitFor('the step to run', () => connectionsOf() === '1');
  first.socket.destroy();
  await waitFor('its end', () => first.isOver());
  const second = peerOf(runner.path);
  await waitFor('the hello', () => second.lines().length >= 2);
  // All its places, and then how many are free.
  assert.equal(second.lines()[0]?.free, 4);
  assert.deepEqual(second.lines()[1], beat(3));
  await waitFor(
    'the end of the job',
    () => sql(`SELECT state FROM identity.job WHERE id = '${job}'`) === 'done',
  );
  await waitFor('the next beat', () => beats(second).length === 2);
  assert.deepEqual(beats(second)[1], beat(4));
  assert.deepEqual(ends(second), []);
});

test('runner: a line that is no step closes the connection, and the next is taken [LD-204]', async (t) => {
  const runner = await started(t);
  const step = { t: 'step', id: none, token: invented };
  const wrong = [
    'x'.repeat(4097),
    'hello',
    '',
    JSON.stringify({ ...step, t: 'stop' }),
    JSON.stringify({ ...step, more: 1 }),
    JSON.stringify({ ...step, id: 'a1' }),
    JSON.stringify({ ...step, id: none.toUpperCase() }),
    JSON.stringify({ ...step, token: 'x' }),
    JSON.stringify({ ...step, token: Buffer.alloc(31, 7).toString('base64') }),
    JSON.stringify({ ...step, token: Buffer.alloc(32, 7).toString('hex') }),
    JSON.stringify({ t: 'hello', v: 2, word: 'job_normal', kinds: [], free: 1 }),
    JSON.stringify(beat(1)),
  ];
  for (const line of wrong) {
    const peer = peerOf(runner.path);
    await waitFor('its hello', () => peer.lines().length === 2);
    peer.socket.write(`${line}\n`);
    await waitFor(`the end after ${line.slice(0, 40)}`, () => peer.isOver());
    assert.deepEqual(ends(peer), []);
  }
  // A step of a token that is nobody's is answered, and the line stays.
  const peer = peerOf(runner.path);
  peer.socket.write(`${JSON.stringify(step)}\n`);
  await waitFor('its answer', () => ends(peer).length === 1);
  assert.equal(ends(peer)[0]?.outcome, 'gone');
  assert.equal(peer.isOver(), false);

  const refused = codesOf(runner.output()).filter((code) => code === 'channel.refused');
  assert.equal(refused.length, wrong.length);
  for (const form of ['base64', 'hex'] as const) {
    assert.ok(!runner.output().includes(Buffer.alloc(32, 7).toString(form)), form);
  }
});

test('runner: a second connection is closed while the first lives [LD-204]', async (t) => {
  const runner = await started(t);
  const first = peerOf(runner.path);
  await waitFor('the hello', () => first.lines().length === 2);
  const second = peerOf(runner.path);
  await waitFor('the end of the second', () => second.isOver());
  assert.deepEqual(second.lines(), []);
  assert.equal(first.isOver(), false);
  first.socket.destroy();
  await waitFor('another in its place', async () => {
    const third = peerOf(runner.path);
    await waitFor('an answer', () => third.isOver() || third.lines().length > 0);
    third.socket.destroy();
    return third.lines().length > 0;
  });
});

test('runner: it refuses to start on a folder that is not its own or is open to others [LD-204]', async (t) => {
  const refusedOn = async (folder: string): Promise<void> => {
    const runner = await started(t, {}, folder);
    await waitFor('its end', () => runner.isOver());
    assert.equal(await runner.ended, 1);
    const lines = runner.output().split('\n').slice(0, -1);
    assert.equal(lines.length, 1);
    assert.match(runner.output(), /"code":"setting\.rcm_runner_socket"/);
    assert.ok(!runner.output().includes(folder), 'no path is told');
  };
  for (const mode of [0o701, 0o702, 0o704, 0o777]) {
    const open = area.make();
    chmodSync(open, mode);
    await refusedOn(open);
    assert.equal(existsSync(join(open, 's')), false);
  }
  // A folder of a group is closed to others.
  const shared = area.make();
  chmodSync(shared, 0o750);
  refuseFolder(join(shared, 's'));
  // Whose it is, only a user who is not this one can show: asked as another.
  assert.throws(
    () => {
      refuseFolder(join(shared, 's'), (process.getuid?.() ?? 0) + 1);
    },
    { code: 'setting.rcm_runner_socket' },
  );
  const linked = area.make();
  symlinkSync(shared, join(linked, 'in'));
  assert.throws(
    () => {
      refuseFolder(join(linked, 'in', 's'));
    },
    { code: 'setting.rcm_runner_socket' },
  );
  // What is no socket is not ours to remove.
  const held = area.make();
  writeFileSync(join(held, 's'), 'a file');
  await refusedOn(held);
  assert.equal(existsSync(join(held, 's')), true);
});

test('runner: a socket that an earlier run left is taken over [LD-204]', async (t) => {
  const first = await started(t);
  first.signal('SIGKILL');
  await first.ended;
  assert.equal(existsSync(first.path), true);
  const second = await started(t, {}, first.folder);
  const peer = peerOf(second.path);
  await waitFor('the hello', () => peer.lines().length === 2);
});

test('runner: a stop waits for the step that runs, takes no other, and leaves nothing [LD-204]', async (t) => {
  sql('UPDATE sample.pace SET seconds = 2');
  t.after(() => sql('UPDATE sample.pace SET seconds = 0'));
  // Straight to the server, where each connection is the runner's own.
  const runner = await started(t, { TEST_DATABASE: server.url(name, 'rcm_job_normal') });
  const peer = peerOf(runner.path);
  const { job } = queued(server, name, kinds.job_normal);
  peer.socket.write(`${takenLines(job)[0] ?? ''}\n`);
  await waitFor('the step to run', () => connectionsOf() === '1');
  runner.signal('SIGTERM');
  await waitFor('the word that it takes no more', () => beats(peer).length > 1);
  assert.deepEqual(beats(peer).at(-1), beat(0));
  peer.socket.write(`${JSON.stringify({ t: 'step', id: none, token: invented })}\n`);
  assert.equal(await runner.ended, 0);
  assert.deepEqual(
    ends(peer).map(({ outcome, free }) => [outcome, free]),
    [
      ['refused', 0],
      ['job_done', 0],
    ],
  );
  assert.equal(existsSync(runner.path), false);
  assert.equal(existsSync(join(runner.folder, 'state')), false);
  assert.equal(codesOf(runner.output()).at(-1), 'service.stop');
  assert.equal(
    sql(`SELECT count(*) FROM pg_stat_activity
          WHERE usename = 'rcm_job_normal' AND client_addr <> '127.0.0.1'`),
    '0',
  );
  const idle = await started(t);
  idle.signal('SIGINT');
  assert.equal(await idle.ended, 0);
});

test('runner: a stop that leaves a step behind ends after its limit and says so [LD-204]', async (t) => {
  const runner = await started(t, { TEST_HOLD_MS: '60000' });
  const peer = peerOf(runner.path);
  peer.socket.write(`${JSON.stringify({ t: 'step', id: none, token: invented })}\n`);
  await waitFor('the hello', () => peer.lines().length === 2);
  const begun = performance.now();
  runner.signal('SIGTERM');
  assert.equal(await runner.ended, 143);
  const lasted = performance.now() - begun;
  assert.ok(lasted > 24_000 && lasted < 29_000, `${String(lasted)} ms`);
  assert.equal(existsSync(runner.path), false);
});

const health = (folder: string): number | null =>
  spawnSync(process.execPath, [join(import.meta.dirname, 'health.ts')], {
    env: { PATH: process.env.PATH, RCM_RUNNER_STATE_FILE: join(folder, 'state') },
  }).status;

test('runner: its health is good while its loop turns and its database answers [LD-204]', async (t) => {
  assert.equal(health(area.make()), 1);
  const runner = await started(t);
  await waitFor('the first word', () => health(runner.folder) === 0);
  runner.signal('SIGSTOP');
  await waitFor('the end of its health', () => health(runner.folder) === 1, 20);
  runner.signal('SIGCONT');
  await waitFor('its health again', () => health(runner.folder) === 0);
});

test('runner: its health stays good while long steps have every place and every connection [LD-204]', async (t) => {
  sql('UPDATE sample.pace SET seconds = 45');
  t.after(() => sql('UPDATE sample.pace SET seconds = 0'));
  const runner = await started(t);
  await waitFor('its health', () => health(runner.folder) === 0);
  const peer = peerOf(runner.path);
  const { job } = queued(server, name, kinds.job_normal, 4);
  peer.socket.write(`${takenLines(job).join('\n')}\n`);
  await waitFor('all four to run', () => connectionsOf() === '4');
  await waitFor(
    'their ends',
    () => {
      assert.equal(health(runner.folder), 0, runner.output());
      return ends(peer).length === 4;
    },
    60,
  );
  assert.deepEqual(
    ends(peer).map(({ outcome }) => outcome),
    ['finished', 'finished', 'finished', 'job_done'],
  );
  const lines = runner
    .output()
    .split('\n')
    .filter((line) => line.includes('leases.not_extended'));
  assert.ok(lines.length > 0, 'the pool was full when the leases were to be extended');
  for (const line of lines) assert.match(line, /"level":"warn".*"reason":"busy"/);
});

test('runner: a database that is cut off is told of once, and ends its health within 20 seconds [LD-204]', async (t) => {
  const relay = await relayTo(t, pooler.url(name, 'rcm_job_normal'));
  const runner = await started(t, { TEST_DATABASE: relay.url });
  await waitFor('its health', () => health(runner.folder) === 0);
  relay.cut();
  await waitFor('the end of its health', () => health(runner.folder) === 1, 20);
  await waitFor('its line', () => runner.output().includes('database.unreachable'));
  assert.deepEqual(codesOf(runner.output()), ['service.start', 'database.unreachable']);
  assert.equal(runner.isOver(), false);
});

test('runner: a setting that is wrong ends it with one line [LD-204]', async (t) => {
  const runner = startProgram(t, join(import.meta.dirname, 'main.ts'), { RCM_RUNNER_PLACE: '1' });
  assert.equal(await runner.ended, 1);
  assert.match(runner.output(), /^[^\n]*error\.unhandled[^\n]*setting\.unknown[^\n]*\n$/);
});
