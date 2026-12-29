import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { connect } from 'node:net';
import { join } from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { startServer, type Pooler } from '@rcm/test-db';
import { bringRows, productDatabase, productPooler } from '@rcm/test-product';
import { defaultStopLimit } from './serve.ts';
import { mentionsPort } from './test-support/mentions-port.ts';
import { relayTo } from './test-support/relay.ts';
import {
  freePort,
  launchServer,
  runServer,
  type LaunchedServer,
  type RunningServer,
} from './test-support/run-server.ts';
import { a1, fixture, noteOfA1, sampleRows, tokenOf } from './test-support/samples.ts';

/** A server that does not stop fails its test, which then ends it. */
const patience = { timeout: 60_000 };
const main = join(import.meta.dirname, 'main.ts');
const server = startServer();
let name: string;
let pooler: Pooler;
/** Made for this run. The pooler of a test asks for no password, so it may be any. */
const password = randomBytes(12).toString('hex');
const token = randomBytes(32).toString('base64url');
const [firm, account] = [
  '0193a000-0000-7000-8000-00000000000a',
  '0193a000-0000-7000-8000-0000000000d1',
];

/** The address of the pooler with a password in it, or that of a relay to it. */
function withPassword(to = pooler.url(name, 'rcm_application')): string {
  const url = new URL(to);
  url.password = password;
  return url.href;
}

/** Everything a server of this file wrote or answered, and every address one was given. */
const written: string[] = [];
const addresses = new Set<string>();
const outputs: (() => string)[] = [];

async function running(t: TestContext, env: Record<string, string> = {}): Promise<RunningServer> {
  if (env.RCM_DATABASE_URL !== undefined) addresses.add(env.RCM_DATABASE_URL);
  const one = await runServer(t, env);
  outputs.push(one.output);
  return one;
}
async function launched(t: TestContext, env: Record<string, string>): Promise<LaunchedServer> {
  if (env.RCM_DATABASE_URL !== undefined) addresses.add(env.RCM_DATABASE_URL);
  const one = await launchServer(t, env);
  outputs.push(one.output);
  return one;
}
async function ask(address: string, init: RequestInit = {}): Promise<Response & { said: string }> {
  const response = await fetch(address, init);
  const said = await response.text();
  written.push(said, JSON.stringify([...response.headers]));
  return Object.assign(response, { said });
}

type Line = Record<string, unknown> & { error?: { code?: string } };
const linesOf = (output: string): Line[] =>
  output
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Line);
const codesOf = (output: string): unknown[] => linesOf(output).map((line) => line.code);

/** What it wrote of its database: each line as its level, its code and why. */
const toldOf = (output: string): unknown[][] =>
  linesOf(output)
    .filter(({ code }) => String(code).startsWith('database.'))
    .map(({ level, code, why, ...rest }) => {
      assert.deepEqual(Object.keys(rest), ['time', 'service', 'build']);
      return why === undefined ? [level, code] : [level, code, why];
    });
const unreachable = (why: unknown): unknown[] => ['warn', 'database.unreachable', why];
const reachable = ['info', 'database.reachable'];
/** Asks whether it is ready: the answer is one word, whatever the log says of it. */
async function isReady(one: RunningServer): Promise<boolean> {
  const { status, said } = await ask(`${one.address}/readyz`);
  assert.ok(status === 200 || status === 503);
  assert.equal(said, `{"status":"${status === 200 ? 'ready' : 'unavailable'}"}`);
  return status === 200;
}

/** Asks until it is so, and fails after a while. */
async function until(isSo: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await isSo())) {
    assert.ok(Date.now() < deadline, 'it did not come');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
const begun = (address: string, count = 1): Promise<void> =>
  until(async () => (await ask(`${address}/begun`)).said === JSON.stringify({ begun: count }));

before(async () => {
  name = await productDatabase(server);
  server.sql(
    name,
    `INSERT INTO identity.firm (id, state, restricted_administration, time_zone)
     VALUES ('${firm}', 'active', false, 'America/New_York');
     INSERT INTO identity.account (id, firm_id, kind, state)
     VALUES ('${account}', '${firm}', 'firm_user', 'active');
     INSERT INTO identity.session
       (firm_id, account_id, identifier_hash, started_at, last_activity_at, last_authenticated_at, state)
     VALUES ('${firm}', '${account}',
       decode('${createHash('sha256').update(token).digest('hex')}', 'hex'),
       clock_timestamp(), clock_timestamp(), clock_timestamp(), 'active');
     ${fixture}`,
  );
  await bringRows(server, name, sampleRows());
  pooler = await productPooler(server);
});
after(() => {
  server.stop();
});

test('server: a setting that is wrong stops the start, and says which [NFR-OPS]', () => {
  for (const [variable, value, code] of [
    ['PORT', '0', 'setting.port'],
    ['LISTEN_HOST', 'localhost', 'setting.listen_host'],
    ['BUILD', `v1-${password}`, 'setting.build'],
    ['RCM_DATABASE_URL', `mysql://rcm:${password}@127.0.0.1:6432/rcm`, 'setting.database_url'],
    ['RCM_DATABASE_URL', `postgres://rcm:${password}@127.0.0.1:6432`, 'setting.database_url'],
    ['RCM_DATABASE_CONNECTIONS', '61', 'setting.database_connections'],
  ] as const) {
    const { status, stdout, stderr } = spawnSync(process.execPath, [main], {
      env: { ...process.env, [variable]: value },
      encoding: 'utf8',
      // A server that starts after all would run for ever.
      timeout: 20_000,
    });
    written.push(stdout, stderr);
    assert.deepEqual([status, stderr], [1, ''], variable);
    const lines = linesOf(stdout);
    // One line: nothing was started, so nothing listens and nothing is stopped.
    assert.deepEqual(
      lines.map((line) => [line.level, line.code, line.error?.code]),
      [['error', 'error.unhandled', code]],
    );
  }
});

test(
  'server: a wrong setting ends it although nobody reads its log [NFR-OPS]',
  patience,
  async (t) => {
    const child = spawn(process.execPath, [main], { env: { ...process.env, PORT: '0' } });
    t.after(() => child.kill('SIGKILL'));
    child.stdout.destroy();
    let errors = '';
    child.stderr.on('data', (chunk: Buffer) => (errors += chunk.toString()));
    const [status] = (await once(child, 'close')) as [number | null];
    assert.deepEqual([status, errors], [1, '']);
  },
);

test('server: without a database it is up and not ready [NFR-AVL]', async (t) => {
  const one = await running(t);
  const health = await ask(`${one.address}/healthz`);
  assert.deepEqual([health.status, health.said], [200, '{"status":"ok","build":"abc1234"}']);
  const ready = await ask(`${one.address}/readyz`);
  assert.deepEqual([ready.status, ready.said], [503, '{"status":"unavailable"}']);
  const { status, output } = await one.stop();
  assert.equal(status, 0, output);
  // It has nothing to reach, so it does not say that it cannot.
  assert.deepEqual(toldOf(output), []);
});

test(
  'server: it is ready when the database answers, and says so within a second [NFR-AVL]',
  patience,
  async (t) => {
    const relay = await relayTo(t, withPassword());
    await relay.goAway();
    // The database is away at the start, and that does not stop the start.
    const one = await running(t, { RCM_DATABASE_URL: relay.url, RCM_DATABASE_CONNECTIONS: '2' });
    const isReady = async (): Promise<boolean> => {
      const { status, said, headers } = await ask(`${one.address}/readyz`);
      assert.equal(headers.get('cache-control'), 'no-store');
      assert.equal(said, JSON.stringify({ status: status === 200 ? 'ready' : 'unavailable' }));
      assert.ok(status === 200 || status === 503);
      return status === 200;
    };
    assert.equal(await isReady(), false);
    assert.equal((await ask(`${one.address}/healthz`)).status, 200);

    // There, away, and back, without a restart.
    await relay.comeBack();
    assert.equal(await isReady(), true);
    await relay.goAway();
    assert.equal(await isReady(), false);
    await relay.comeBack();
    assert.equal(await isReady(), true);

    // There and silent: on the connection it has, then on new ones it never lets in.
    relay.hush();
    for (let turn = 0; turn < 5; turn += 1) assert.equal(await isReady(), false);
    relay.speak();
    await until(isReady);

    const { status, output } = await one.stop();
    assert.equal(status, 0, output);
    const probes = linesOf(output).filter((line) => line.op === 'readiness.read');
    assert.ok(probes.length >= 10);
    for (const { level, ms } of probes) {
      assert.equal(level, 'info');
      assert.ok(Number(ms) < 1200, `it took ${String(ms)} ms`);
    }
    assert.equal(codesOf(output).includes('error.unhandled'), false);
  },
);

test('server: an address with no database behind it is not ready, and nothing more [NFR-AVL]', async (t) => {
  // It lets in nobody of this name: another failure than one of the network.
  const url = withPassword(pooler.url(name, 'rcm_migration'));
  const one = await running(t, { RCM_DATABASE_URL: url });
  assert.equal((await ask(`${one.address}/readyz`)).status, 503);
  assert.equal((await one.stop()).status, 0);
});

test(
  'server: a stop lets what runs end, then gives its connections back [NFR-AVL]',
  patience,
  async (t) => {
    const one = await running(t, { RCM_DATABASE_URL: withPassword() });
    assert.equal((await ask(`${one.address}/readyz`)).status, 200);
    const closings = (): number => (pooler.log().match(/client close request/g) ?? []).length;
    const closed = closings();
    // A connection that asks for nothing, as a browser opens ahead of time.
    const quiet = connect(Number(new URL(one.address).port), '127.0.0.1');
    t.after(() => quiet.destroy());
    await once(quiet, 'connect');
    const work = ask(`${one.address}/work`);
    await begun(one.address);
    const started = performance.now();
    // Three signals at once, and a fourth from the work: one stop.
    const stopping = one.stop();
    const answer = await work;
    assert.deepEqual([answer.status, answer.said], [200, '{"reached":true}']);
    await assert.rejects(fetch(`${one.address}/healthz`), 'it still takes new requests');

    const { status, output } = await stopping;
    assert.equal(status, 0, output);
    assert.ok(performance.now() - started < 5000, 'it waited for what had ended');
    const codes = codesOf(output);
    assert.equal(codes.filter((code) => code === 'service.stop').length, 1);
    assert.equal(codes.at(-1), 'service.stop');
    const last = linesOf(output).at(-2);
    assert.deepEqual([last?.op, last?.status], ['sample.work', 200]);
    assert.equal(codes.includes('error.unhandled'), false);
    // Said goodbye, not cut off by the end of the process.
    await until(() => Promise.resolve(closings() > closed));
  },
);

test(
  'server: a request that never ends is closed at the limit of a stop [NFR-AVL]',
  patience,
  async (t) => {
    assert.equal(defaultStopLimit, 20_000);
    const one = await running(t, { RCM_DATABASE_URL: withPassword(), TEST_STOP_LIMIT: '500' });
    const cut = assert.rejects(fetch(`${one.address}/endless`));
    await begun(one.address);
    const started = performance.now();
    const { status, output } = await one.stop();
    const took = performance.now() - started;
    await cut;
    assert.equal(status, 0, output);
    assert.ok(took >= 490 && took < 5000, `it took ${String(took)} ms`);
    const codes = codesOf(output);
    assert.equal(codes.filter((code) => code === 'service.stop').length, 1);
    assert.equal(codes.includes('error.unhandled'), false);
  },
);

test(
  'server: a database that fell silent holds a stop for two seconds at most [NFR-AVL]',
  patience,
  async (t) => {
    const relay = await relayTo(t, withPassword());
    const limit = 3500;
    const one = await running(t, { RCM_DATABASE_URL: relay.url, TEST_STOP_LIMIT: String(limit) });
    assert.equal((await ask(`${one.address}/readyz`)).status, 200);
    relay.hush();
    const cut = assert.rejects(fetch(`${one.address}/scope`));
    await begun(one.address);
    const started = performance.now();
    const { status, output } = await one.stop();
    const took = performance.now() - started;
    await cut;
    assert.equal(status, 0, output);
    // The limit of the stop for the request, and then not that long again.
    assert.ok(took >= limit + 1900 && took < limit + 3000, `it took ${String(took)} ms`);
    assert.equal(codesOf(output).filter((code) => code === 'service.stop').length, 1);
  },
);

test(
  'server: it says once that the database is away, and once that it is back [NFR-OPS]',
  patience,
  async (t) => {
    const relay = await relayTo(t, withPassword());
    await relay.goAway();
    const one = await running(t, { RCM_DATABASE_URL: relay.url, RCM_DATABASE_CONNECTIONS: '2' });
    // Nobody asked yet, and nothing is said.
    assert.deepEqual(toldOf(one.output()), []);
    for (let turn = 0; turn < 1000; turn += 20) {
      const answers = await Promise.all(Array.from({ length: 20 }, () => isReady(one)));
      assert.equal(answers.includes(true), false);
    }
    await relay.comeBack();
    for (let turn = 0; turn < 3; turn += 1) assert.equal(await isReady(one), true);

    // Fifty at the moment it goes: some may be answered yes, and all see one change.
    const probes = Array.from({ length: 50 }, () => isReady(one));
    await relay.goAway();
    await Promise.all(probes);
    assert.equal(await isReady(one), false);

    const { status, output } = await one.stop();
    assert.equal(status, 0, output);
    const told = toldOf(output);
    const why = told.at(-1)?.[2];
    // The connection it had was ended, and what is told of that depends on the moment.
    assert.match(String(why), /^(?:[A-Z0-9_]{2,40}|unknown)$/);
    assert.deepEqual(told, [unreachable('ECONNREFUSED'), reachable, unreachable(why)]);
  },
);

test(
  'server: it says that the database is silent, or that every connection is busy [NFR-OPS]',
  patience,
  async (t) => {
    const relay = await relayTo(t, withPassword());
    relay.hush();
    const silent = await running(t, { RCM_DATABASE_URL: relay.url });
    for (let turn = 0; turn < 3; turn += 1) assert.equal(await isReady(silent), false);
    relay.speak();
    await until(() => isReady(silent));
    const first = await silent.stop();
    assert.equal(first.status, 0, first.output);
    assert.deepEqual(toldOf(first.output), [unreachable('late'), reachable]);

    const one = await running(t, {
      RCM_DATABASE_URL: withPassword(),
      RCM_DATABASE_CONNECTIONS: '1',
    });
    const held = ask(`${one.address}/hold`, { headers: { authorization: token } });
    await begun(one.address);
    // Not ready: a request would wait for a connection as this question does.
    for (let turn = 0; turn < 2; turn += 1) assert.equal(await isReady(one), false);
    await ask(`${one.address}/let-go`, { method: 'POST' });
    assert.equal((await held).status, 200);
    assert.equal(await isReady(one), true);
    const second = await one.stop();
    assert.equal(second.status, 0, second.output);
    assert.deepEqual(toldOf(second.output), [unreachable('busy'), reachable]);
  },
);

test(
  'server: it says why an address leads to no database, by a code alone [NFR-OPS, NFR-SEC-03]',
  patience,
  async (t) => {
    const file = join(import.meta.dirname, 'no-such-folder', 'no-such.crt');
    const query = `?sslmode=verify-full&sslrootcert=${encodeURIComponent(file)}`;
    // A label longer than any name can have, so that no other computer is asked for it.
    const nowhere = `postgres://somebody@${'a'.repeat(64)}.invalid:6432/rcm`;
    for (const [url, why] of [
      [withPassword(pooler.url(name, 'rcm_migration')), /^08P01$/],
      [withPassword() + query, /^ENOENT$/],
      [withPassword(nowhere), /^[A-Z0-9_]{2,40}$/],
    ] as const) {
      const one = await running(t, { RCM_DATABASE_URL: url });
      for (let turn = 0; turn < 2; turn += 1) assert.equal(await isReady(one), false);
      const { status, output } = await one.stop();
      assert.equal(status, 0, output);
      const [line, ...more] = toldOf(output);
      assert.deepEqual([line?.slice(0, 2), more], [['warn', 'database.unreachable'], []]);
      assert.match(String(line?.[2]), why);
    }
  },
);

/** Uses the server once, and then closes the reading end of its log. */
async function quieted(one: RunningServer): Promise<void> {
  assert.equal((await ask(`${one.address}/readyz`)).status, 200);
  // Its line comes after its answer, and would else be the first that fails.
  await until(() => Promise.resolve(one.output().includes('readiness.read')));
  one.stopReading();
}
/** Whether anything still listens at the port of a server. */
const isOpen = (address: string): Promise<boolean> =>
  fetch(`${address}/healthz`).then(
    () => true,
    () => false,
  );

test(
  'server: one that cannot write its log ends, and does not serve [NFR-AVL]',
  patience,
  async (t) => {
    const one = await running(t, { RCM_DATABASE_URL: withPassword() });
    await quieted(one);
    const started = performance.now();
    // It is answered: what the server cannot do is say so.
    assert.equal((await ask(`${one.address}/healthz`)).status, 200);
    assert.equal(await one.ended, 1);
    assert.ok(performance.now() - started < 5000, 'it did not end by itself');
    assert.equal(await isOpen(one.address), false);
  },
);

const signals = {
  ...patience,
  skip: process.platform === 'win32' && 'Windows ends a process at any signal',
};

test(
  'server: one that cannot write its log ends at a stop signal too [NFR-AVL]',
  signals,
  async (t) => {
    const one = await running(t, { RCM_DATABASE_URL: withPassword() });
    await quieted(one);
    const started = performance.now();
    one.signal();
    assert.equal(await one.ended, 1);
    assert.ok(performance.now() - started < 5000);
    assert.equal(await isOpen(one.address), false);
  },
);

test('server: a second signal, however soon, is not another end [NFR-AVL]', signals, async (t) => {
  const once = async (gap: number): Promise<void> => {
    const one = await running(t);
    one.signal();
    await new Promise((resolve) => setTimeout(resolve, gap));
    one.signal();
    assert.equal(await one.ended, 0, `${String(gap)} ms apart`);
    assert.deepEqual(codesOf(one.output()), ['service.start', 'files.off', 'service.stop']);
  };
  for (let round = 0; round < 10; round += 1) {
    await Promise.all(Array.from({ length: 10 }, (_, at) => once((at * 10 + round) % 11)));
  }
});

test(
  'server: a failure that nobody took ends it once, with one line [NFR-AVL]',
  patience,
  async (t) => {
    const one = await running(t);
    await ask(`${one.address}/fail-twice`, { method: 'POST' });
    assert.equal(await one.ended, 1);
    const codes = codesOf(one.output()).filter((code) => code !== 'request.done');
    assert.deepEqual(codes, ['service.start', 'files.off', 'error.unhandled', 'service.stop']);
  },
);

test(
  'server: a stop that fails is told, and is an end all the same [NFR-AVL]',
  patience,
  async (t) => {
    const one = await running(t, { TEST_CLOSE: 'fails' });
    const { status, output } = await one.stop();
    assert.equal(status, 1, output);
    const codes = codesOf(output).filter((code) => code !== 'request.done');
    assert.deepEqual(codes, ['service.start', 'files.off', 'error.unhandled', 'service.stop']);
  },
);

test('server: a stop signal during the start is a stop [NFR-AVL]', patience, async (t) => {
  const stopped = ['service.stop'];
  const started = ['service.start', 'files.off', ...stopped];
  for (const [at, codes] of [
    // Before it listens, nothing is started; after that, its start is told before its stop.
    ['routes', stopped],
    ['ready', started],
    ['listen', started],
  ] as const) {
    const one = await launched(t, { RCM_DATABASE_URL: withPassword(), TEST_SIGNAL_AT: at });
    const status = await one.ended;
    assert.equal(status, 0, one.output());
    assert.deepEqual(codesOf(one.output()), codes, at);
  }
});

test('server: an act whose event is missing is told to the log by its action alone [NFR-SEC-09]', async (t) => {
  const one = await running(t, { RCM_DATABASE_URL: withPassword() });
  const answer = await ask(`${one.address}/act`, {
    method: 'POST',
    headers: { authorization: token },
  });
  assert.equal(answer.status, 500);
  const { status, output } = await one.stop();
  assert.equal(status, 0, output);
  const told = linesOf(output).filter((line) => line.code === 'operation.unrecorded');
  assert.deepEqual(
    told.map((line) => [line.level, line.op]),
    [['error', 'sample.unknown']],
  );
  assert.equal(output.includes('of the act'), false);
});

/** Calls an operation as the worker of the samples, whose token the product does not read. */
const call = (
  address: string,
  operation: string,
  input: unknown,
): Promise<Response & { said: string }> =>
  ask(`${address}/api/op/${operation}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-sample-token': tokenOf('worker'),
      authorization: `Bearer ${tokenOf('worker')}`,
      cookie: `session=${tokenOf('worker')}`,
    },
    body: JSON.stringify(input),
  });

test('route: the server as deployed signs nobody in, and has no operation without a database [ADR-040]', async (t) => {
  const signedOut = '{"answer":"signed_out","words":"You are not signed in."}';
  const one = await running(t, { RCM_DATABASE_URL: withPassword() });
  for (const operation of ['sample.note_read', 'nothing.like_it']) {
    const answer = await call(one.address, operation, { practice_id: a1, note_id: noteOfA1 });
    assert.deepEqual([answer.status, answer.said], [401, signedOut], operation);
  }
  assert.equal((await one.stop()).status, 0);

  const without = await running(t, { TEST_OPERATIONS: 'samples' });
  const answer = await call(without.address, 'sample.note_read', { practice_id: a1 });
  assert.deepEqual([answer.status, answer.said], [404, '{"error":"not_found"}']);
  assert.equal((await without.stop()).status, 0);
});

test('route: the server runs the operations it is given on its database [ADR-040]', async (t) => {
  const one = await running(t, { RCM_DATABASE_URL: withPassword(), TEST_OPERATIONS: 'samples' });
  const input = { practice_id: a1, note_id: noteOfA1 };
  const answer = await call(one.address, 'sample.note_read', input);
  assert.deepEqual(
    [answer.status, answer.said],
    [200, `{"answer":"ok","output":{"id":"${noteOfA1}","body":"the first note"}}`],
  );
  // The dispatcher writes to the log of the server.
  assert.equal((await call(one.address, 'sample.note_fail', { ...input })).status, 400);
  const failing = { practice_id: a1, body: 'told by nobody' };
  assert.equal((await call(one.address, 'sample.note_fail', failing)).status, 500);
  const { status, output } = await one.stop();
  assert.equal(status, 0, output);
  assert.deepEqual(
    linesOf(output)
      .filter(({ code }) => code === 'operation.failed' || code === 'request.done')
      .map(({ op }) => op),
    ['op.call', 'op.call', 'sample.note_fail', 'op.call', 'service.stop'],
  );
  assert.equal(output.includes('told by nobody'), false);
});

test(
  'route: operations or actions that are not declared right stop the start, and are not quoted [ADR-040, ADR-005]',
  patience,
  async (t) => {
    for (const env of [
      { TEST_OPERATIONS: 'wrong' },
      { TEST_OPERATIONS: 'wrong', RCM_DATABASE_URL: withPassword() },
      { TEST_OPERATIONS: 'wrong actions' },
    ]) {
      const one = await launched(t, env);
      assert.equal(await one.ended, 1);
      // One line: nothing listens and nothing is stopped.
      const [line, ...more] = linesOf(one.output());
      assert.deepEqual(more, []);
      assert.deepEqual(
        [line?.level, line?.code, line?.error?.code],
        ['error', 'catalogue.refused', 'catalogue.refused'],
      );
      assert.ok(Number(line?.count) >= 2);
      assert.doesNotMatch(one.output(), /Not A (Name|Code)|dropped/);
    }
  },
);

test(
  'route: a stop lets a call that runs end, and takes no other [NFR-AVL, ADR-040]',
  patience,
  async (t) => {
    const one = await running(t, { RCM_DATABASE_URL: withPassword(), TEST_OPERATIONS: 'samples' });
    const waiting = call(one.address, 'sample.note_wait', { practice_id: a1 });
    await begun(one.address);
    const started = performance.now();
    const stopping = one.stop();
    const answer = await waiting;
    assert.deepEqual([answer.status, answer.said], [200, '{"answer":"ok","output":{"notes":1}}']);
    assert.equal(answer.headers.get('connection'), 'close');
    await assert.rejects(call(one.address, 'sample.note_wait', { practice_id: a1 }));
    const { status, output } = await stopping;
    assert.equal(status, 0, output);
    assert.ok(performance.now() - started < 5000, 'it waited for what had ended');
    const [last, end] = linesOf(output).slice(-2);
    assert.deepEqual([last?.op, last?.status, end?.code], ['op.call', 200, 'service.stop']);
  },
);

// The last test of the file: it reads what every one above it wrote.
test("server: the database's address is never written [NFR-SEC-03]", async (t) => {
  // An address where nobody listens, one that is refused at the start, and a port that is taken.
  const away = withPassword(`postgres://rcm_application@127.0.0.1:${String(await freePort())}/rcm`);
  const one = await running(t, { RCM_DATABASE_URL: away });
  assert.equal((await ask(`${one.address}/readyz`)).status, 503);
  assert.equal((await ask(`${one.address}/scope`)).status, 500);
  const second = await launched(t, {
    RCM_DATABASE_URL: withPassword(),
    PORT: new URL(one.address).port,
  });
  assert.equal(await second.ended, 1);
  assert.equal(linesOf(second.output())[0]?.error?.code, 'port.taken');
  const refused = await launched(t, { RCM_DATABASE_URL: `${withPassword()}%zz` });
  assert.equal(await refused.ended, 1);
  assert.equal(linesOf(refused.output())[0]?.error?.code, 'setting.database_url');
  assert.equal((await one.stop()).status, 0);

  const all = [...written, ...outputs.map((output) => output())].join('\n');
  assert.match(all, /"code":"service\.stop"/);
  assert.match(all, /"status":"unavailable"/);
  assert.match(all, /"code":"database\.unreachable","why":"ENOENT"/);
  for (const address of addresses) {
    const { href, host, port, hostname, username, searchParams } = new URL(address);
    const file = searchParams.get('sslrootcert') ?? href;
    for (const secret of [
      ...[address, href, host, hostname, username, file, 'no-such'],
      ...[password, token, 'rcm_application'],
    ]) {
      assert.equal(all.includes(secret), false, 'a part of the address, or a secret, was written');
    }
    assert.equal(mentionsPort(all, port), false, 'the port of an address was written');
  }
});
