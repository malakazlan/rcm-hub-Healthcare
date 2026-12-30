import assert from 'node:assert/strict';
import { createHash, createHmac, createSecretKey, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { after, before, test, type TestContext } from 'node:test';
import { catalogue, rows } from '@rcm/catalogue';
import { DatabaseError } from '@rcm/data';
import type { Call } from '@rcm/dispatcher';
import { createLogger } from '@rcm/logger';
import { startServer, type Pooler } from '@rcm/test-db';
import { bringRows, productDatabase, productPooler } from '@rcm/test-product';
import { actions } from './actions.ts';
import { createApp, type AppOptions } from './app.ts';
import { operations } from './operations.ts';
import { stillLive } from './session-gate.ts';
import { relayTo } from './test-support/relay.ts';
import { resolvedBy, runServer, type RunningServer } from './test-support/run-server.ts';

const ours = 'https://hub.invented.example';
const bytes = 'k'.repeat(32);
const sessions = { origin: ours, secret: createSecretKey(bytes, 'utf8') };
const proofPath = '/api/session/proof';
const downloadPath = `/api/download/firm/${randomBytes(32).toString('base64url')}`;
const uploadPath = `/api/upload/${randomUUID()}/${randomUUID()}/0`;
const op = (name: string): Asked => ({
  method: 'POST',
  path: `/api/op/${name}`,
  type: 'application/json',
});
const upload: Asked = { method: 'PUT', path: uploadPath, type: 'application/octet-stream' };

interface Asked {
  method: string;
  path: string;
  type?: string;
}
type Headers = Record<string, string | null>;
interface Answered {
  status: number | undefined;
  retry: unknown;
  answer: unknown;
  said: Record<string, unknown>;
}

/** All that a page of ours sends in the session of a token. */
const pageOf = (token: string): Record<string, string> => ({
  'sec-fetch-site': 'same-origin',
  cookie: `__Host-sid=${token}`,
  'x-request-proof': createHmac('sha256', bytes)
    .update('rcm.request-proof.v1\0')
    .update(createHash('sha256').update(token).digest())
    .digest('base64url'),
});

/**
 * One request. With a number for its body it says that so many bytes come and sends none of
 * them: whoever waits for the body does not answer.
 */
async function ask(
  port: number,
  { method, path, type }: Asked,
  headers: Headers,
  body: string | number = '',
): Promise<Answered> {
  const all: Headers = {
    'content-length': String(typeof body === 'number' ? body : body.length),
    ...(type !== undefined && { 'content-type': type }),
    ...headers,
  };
  const asked = request({ host: '127.0.0.1', port, method, path });
  asked.on('error', () => undefined);
  for (const [name, value] of Object.entries(all)) {
    if (value !== null) asked.setHeader(name, value);
  }
  if (typeof body === 'string') asked.end(body);
  else asked.flushHeaders();
  const [answer] = (await once(asked, 'response')) as [
    AsyncIterable<Buffer> & { statusCode?: number; headers: Record<string, unknown> },
  ];
  let text = '';
  for await (const chunk of answer) text += chunk.toString();
  asked.destroy();
  const said = (text === '' ? {} : JSON.parse(text)) as Record<string, unknown>;
  return {
    status: answer.statusCode,
    retry: answer.headers['retry-after'],
    answer: said.answer ?? said.error,
    said,
  };
}

type Look = NonNullable<NonNullable<AppOptions['operations']>['stillLive']>;
/** The app of the server without a process: what looks at a session here is the test's. */
async function listening(t: TestContext, look?: Look): Promise<{ port: number; calls: Call[] }> {
  const calls: Call[] = [];
  const app = createApp(
    createLogger({ service: 'api', build: 'dev' }, () => undefined),
    'dev',
    {
      operations: {
        dispatch: (call) => {
          calls.push(call);
          return Promise.resolve({ answer: 'ok', output: {} });
        },
        ...(look && { stillLive: look }),
      },
      sessions,
      downloads: tmpdir(),
    },
  );
  await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => app.close());
  return { port: (app.server.address() as AddressInfo).port, calls };
}
const token = 'A'.repeat(43);

test('resolve: it is asked after the gate and before the body, by the name of the operation, on the two routes that take one [SR-P1-002, ADR-004, LD-216]', async (t) => {
  const looks: unknown[][] = [];
  const { port, calls } = await listening(t, (...asked) => {
    looks.push(asked);
    return Promise.resolve('live');
  });
  const page = pageOf(token);
  for (const route of [op('sample.any'), upload]) {
    // What the gate refuses is not asked about.
    for (const [headers, answer] of [
      [{ ...page, 'sec-fetch-site': 'cross-site' }, 'refused'],
      [{ ...page, cookie: null }, 'signed_out'],
      [{ ...page, 'x-request-proof': null }, 'proof_stale'],
      [{ ...page, 'x-request-proof': 'A'.repeat(43) }, 'proof_stale'],
    ] as [Headers, string][]) {
      assert.equal((await ask(port, route, headers, 9_000_000)).answer, answer, route.path);
    }
    const other = await ask(port, { ...route, method: 'GET' }, page);
    assert.equal(other.status, 405, route.path);
  }
  assert.deepEqual([looks, calls.length], [[], 0]);

  // A live one goes on, to what the route asks of the body and to the dispatcher.
  for (const [route, name] of [
    [op('sample.any'), 'sample.any'],
    [upload, 'file.upload.chunk'],
  ] as const) {
    assert.equal((await ask(port, route, page, '{}')).answer, 'ok');
    assert.equal((await ask(port, { ...route, type: 'text/xml' }, page, '{}')).status, 415);
    assert.equal((await ask(port, route, page, 9_000_000)).status, 413);
    assert.deepEqual(looks.splice(0), Array(3).fill([token, name]));
    assert.deepEqual(
      calls.splice(0).map((call) => [call.name, call.token]),
      [[name, token]],
    );
  }
});

test('resolve: a session that is not live, or a database that does not say, is answered before the body is read [ADR-004, LD-216]', async (t) => {
  for (const [said, status, retry] of [
    ['signed_out', 401, undefined],
    ['busy', 503, '1'],
  ] as const) {
    const { port, calls } = await listening(t, () => Promise.resolve(said));
    for (const route of [op('sample.any'), upload]) {
      // Of a type that no route takes, and too large; and one that is right and never comes.
      for (const [type, length] of [
        ['text/xml', 9_000_000],
        [route.type, 100],
      ] as const) {
        const answered = await ask(
          port,
          route,
          { ...pageOf(token), 'content-type': type ?? '' },
          length,
        );
        assert.deepEqual(
          [answered.status, answered.answer, answered.retry],
          [status, said, retry],
          `${route.path} ${String(length)}`,
        );
      }
    }
    assert.equal(calls.length, 0);
  }
});

test('resolve: with sessions on there is no app that asks nobody whether one is live [SR-P1-002, LD-216]', () => {
  const log = createLogger({ service: 'api', build: 'dev' }, () => undefined);
  const dispatch = () => Promise.resolve({ answer: 'ok', output: {} } as const);
  assert.throws(
    () => createApp(log, 'dev', { operations: { dispatch }, sessions }),
    /with sessions on, something has to say whether a session is live/,
  );
  // Without sessions there is none to ask about, and without operations no route that asks.
  createApp(log, 'dev', { operations: { dispatch } });
  createApp(log, 'dev', { sessions });
});

test('resolve: the proof route and the download ask nobody whether the session is live [LD-216, LD-218]', async (t) => {
  let looks = 0;
  const { port, calls } = await listening(t, () => {
    looks += 1;
    return Promise.resolve('signed_out');
  });
  const { 'x-request-proof': proof, ...page } = pageOf(token);
  const given = await ask(port, { method: 'GET', path: proofPath }, page);
  assert.deepEqual(given.said, { proof });
  await ask(port, { method: 'GET', path: downloadPath }, page);
  assert.deepEqual(
    [looks, calls.map((call) => [call.name, call.token])],
    [0, [['file.download.take', token]]],
  );
});

test('resolve: whether it is an activity the catalogue says, and an operation that is not there is none [FR-P1-021, ADR-004, LD-216]', async () => {
  const lines: string[] = [];
  const log = createLogger({ service: 'api', build: 'dev' }, (line) => void lines.push(line));
  const registry = catalogue(operations, actions);
  assert.ok(registry.ok);
  const asked: unknown[][] = [];
  let answer: () => Promise<{ sessionId: string; firmId: string; accountId: string } | null> = () =>
    Promise.resolve({ sessionId: 's', firmId: 'f', accountId: 'a' });
  const look = stillLive(
    {
      resolve: (...given) => {
        asked.push(given);
        return answer();
      },
    },
    registry,
    log,
  );
  for (const [name, activity] of [
    ['session.list_own', true],
    ['session.sign_out', false],
    ['session.end_own', false],
    ['user.sessions.end', true],
    ['notice.list_own', false],
    ['notice.count_own', false],
    ['notice.open_own', true],
    ['sample.not_there', false],
    ['toString', false],
    ['__proto__', false],
  ] as const) {
    assert.equal(await look(token, name), 'live');
    assert.deepEqual(asked.pop(), [token, activity], name);
  }
  answer = () => Promise.resolve(null);
  assert.equal(await look(token, 'session.list_own'), 'signed_out');
  assert.deepEqual(lines, []);
  // Whatever fails, the caller may come again, and the log says of what kind it was.
  for (const error of [
    new DatabaseError('busy'),
    new DatabaseError('lock_timeout', '55P03'),
    new DatabaseError('defect', '42501'),
    new Error(`invented ${token}`),
  ]) {
    answer = () => Promise.reject(error);
    assert.equal(await look(token, 'sample.not_there'), 'busy');
  }
  const told = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.deepEqual(
    told.map(({ code, op: name, answer: said }) => [code, name, said]),
    Array(4).fill(['operation.failed', 'session.resolve', 'busy']),
  );
  assert.equal(lines.join('\n').includes(token), false);
});

// The server of the product as a process, with a database behind it.

const folder = mkdtempSync(join(tmpdir(), 'rcm-session-resolve-'));
const secretFile = join(folder, 'proof.secret');
writeFileSync(secretFile, bytes, { mode: 0o400 });
const gated = { RCM_ORIGIN: ours, RCM_PROOF_SECRET_FILE: secretFile };
const server = startServer();
const [firm, person] = [
  '0193e000-0000-7000-8000-00000000000a',
  '0193e000-0000-7000-8000-0000000000c1',
];
let database: string;
let pooler: Pooler;
before(async () => {
  database = await productDatabase(server);
  server.sql(
    database,
    `INSERT INTO identity.firm (id, state, restricted_administration, time_zone)
     VALUES ('${firm}', 'active', false, 'America/New_York');
     INSERT INTO identity.account (id, firm_id, kind, state) VALUES ('${person}', '${firm}', 'firm_user', 'active');
     INSERT INTO identity.permission_key (name, permission_group) VALUES ('user.session.end', 'administration');
     INSERT INTO identity.permission
       (name, allows, permission_group, data_class, grantable, widest_scope, agent, release, state)
     VALUES ('user.session.end', 'invented', 'administration', 'C3', 'role_only', 'firm', false, 'r1', 'in_force');`,
  );
  const registry = catalogue(operations, actions);
  assert.ok(registry.ok);
  await bringRows(server, database, rows(registry));
  pooler = await productPooler(server);
});
after(() => {
  server.stop();
  rmSync(folder, { recursive: true, force: true });
});

interface Session {
  id: string;
  page: Record<string, string>;
}
function signedIn(idle: string): Session {
  const raw = randomBytes(32).toString('base64url');
  const hash = createHash('sha256').update(raw).digest('hex');
  const id = server.sql(
    database,
    `INSERT INTO identity.session (firm_id, account_id, identifier_hash, started_at, last_activity_at, last_authenticated_at, state)
     VALUES ('${firm}', '${person}', decode('${hash}', 'hex'), now() - interval '1 hour',
             now() - interval '${idle}', now() - interval '1 hour', 'active') RETURNING id`,
  );
  return { id: id.split('\n')[0] ?? '', page: pageOf(raw) };
}
/** Its state and its cause, and whether the time of its last input is of now. */
const standing = ({ id }: Session): string =>
  server.sql(
    database,
    `SELECT concat_ws(' ', state, end_cause, CASE WHEN last_activity_at > now() - interval '30 seconds' THEN 'used' END)
       FROM identity.session WHERE id = '${id}'`,
  );
/** With files, for an upload has its route beside them alone. */
const running = (t: TestContext, more: Record<string, string> = {}): Promise<RunningServer> =>
  runServer(t, {
    RCM_DATABASE_URL: pooler.url(database, 'rcm_application'),
    RCM_FILE_STORE_DIR: mkdtempSync(join(folder, 'store-')),
    RCM_UPLOAD_DIR: mkdtempSync(join(folder, 'uploads-')),
    RCM_DOWNLOAD_DIR: mkdtempSync(join(folder, 'downloads-')),
    ...gated,
    ...resolvedBy(pooler.url(database, 'rcm_resolve')),
    ...more,
  });
const list = op('session.list_own');

test('server: a dead session is signed out with its body unread, and a live one reaches the dispatcher and is used [FR-P1-021, SR-P1-013, ADR-004, LD-216]', async (t) => {
  const { port, stop } = await running(t);
  const expired = signedIn('16 minutes');
  const unwanted = { 'content-type': 'text/xml' };
  for (const [page, what] of [
    [expired.page, 'expired'],
    [expired.page, 'ended'],
    [pageOf(randomBytes(32).toString('base64url')), 'of nobody'],
  ] as const) {
    for (const route of [list, upload]) {
      const answered = await ask(port, route, { ...page, ...unwanted }, 9_000_000);
      assert.deepEqual([answered.status, answered.answer], [401, 'signed_out'], what);
    }
  }
  assert.equal(standing(expired), 'ended idle_limit');
  assert.equal(
    server.sql(
      database,
      `SELECT action, detail, actor_identifier IS NULL FROM audit.event WHERE session_id = '${expired.id}'`,
    ),
    'session.ended_at_limit|{"cause": "idle_limit"}|t',
  );

  const live = signedIn('1 minute');
  // What is no activity moves no time, whatever the dispatcher answers.
  assert.equal((await ask(port, op('session.sign_out'), live.page, '{}')).answer, 'key_missing');
  assert.equal((await ask(port, op('sample.not_there'), live.page, '{}')).answer, 'not_found');
  assert.equal(standing(live), 'active');
  assert.equal((await ask(port, list, live.page, '{}')).answer, 'ok');
  assert.equal(standing(live), 'active used');
  // The bytes of an upload are one, whether they are taken or not.
  const uploading = signedIn('1 minute');
  assert.equal((await ask(port, upload, uploading.page, 'bytes')).answer, 'key_missing');
  assert.equal(standing(uploading), 'active used');

  // Signed out by its own operation, which is none either.
  const leaving = signedIn('1 minute');
  const keyed = { ...leaving.page, 'idempotency-key': randomUUID() };
  assert.equal((await ask(port, op('session.sign_out'), keyed, '{}')).answer, 'ok');
  assert.equal(standing(leaving), 'ended signed_out');
  assert.equal((await ask(port, list, leaving.page, 9_000_000)).answer, 'signed_out');
  const { status, output } = await stop();
  assert.equal(status, 0, output);
  // The stop closed the second way to the database as it closes the first, and cut neither.
  for (const login of ['rcm_application', 'rcm_resolve']) {
    assert.match(pooler.log(), new RegExp(`/${login}@\\S+ closing because: client close request`));
  }
});

test('server: a page that only polls its notices keeps no session alive, and any other call does [FR-P5-027, FR-P1-021, SR-P1-013, LD-230]', async (t) => {
  const { port, stop } = await running(t);
  const [polling, working] = [signedIn('14 minutes'), signedIn('14 minutes')];
  const lastUsed = ({ id }: Session): string =>
    server.sql(database, `SELECT last_activity_at FROM identity.session WHERE id = '${id}'`);
  const was = lastUsed(polling);
  const polls = ['notice.count_own', 'notice.list_own'].map(op);
  for (let turn = 0; turn < 20; turn += 1) {
    for (const poll of polls) {
      assert.equal((await ask(port, poll, polling.page, '{}')).answer, 'ok');
    }
  }
  assert.equal(lastUsed(polling), was);
  assert.equal((await ask(port, list, working.page, '{}')).answer, 'ok');
  assert.equal(standing(working), 'active used');

  // Two minutes later, of the 15 that the session may rest: the poll itself finds it ended.
  for (const { id } of [polling, working]) {
    server.sql(
      database,
      `UPDATE identity.session SET last_activity_at = last_activity_at - interval '2 minutes' WHERE id = '${id}'`,
    );
  }
  for (const poll of polls) {
    assert.equal((await ask(port, poll, polling.page, '{}')).answer, 'signed_out');
    assert.equal((await ask(port, poll, working.page, '{}')).answer, 'ok');
  }
  assert.equal(standing(polling), 'ended idle_limit');
  assert.equal(standing(working), 'active');
  const { status, output } = await stop();
  assert.equal(status, 0, output);
});

test('server: without the resolver’s database nobody is let in or signed out, the proof is still given, and it is not ready [NFR-AVL, LD-216]', async (t) => {
  const relay = await relayTo(t, pooler.url(database, 'rcm_resolve'));
  const { port, stop } = await running(t, resolvedBy(relay.url));
  const live = signedIn('1 minute');
  assert.equal((await ask(port, list, live.page, '{}')).answer, 'ok');
  const ready = async (): Promise<unknown> =>
    (await ask(port, { method: 'GET', path: '/readyz' }, {})).status;
  assert.equal(await ready(), 200);
  await relay.goAway();
  for (const route of [list, upload]) {
    const answered = await ask(port, route, live.page, 9_000_000);
    assert.deepEqual([answered.status, answered.answer, answered.retry], [503, 'busy', '1']);
  }
  const given = await ask(port, { method: 'GET', path: proofPath }, live.page);
  assert.deepEqual(given.said, { proof: live.page['x-request-proof'] });
  assert.equal(await ready(), 503);
  assert.match(standing(live), /^active/);
  await relay.comeBack();
  assert.equal((await ask(port, list, live.page, '{}')).answer, 'ok');
  assert.equal(await ready(), 200);
  const { status, output } = await stop();
  assert.equal(status, 0, output);
  const codes = output
    .split('\n')
    .filter((line) => line.includes('"code"'))
    .map((line) => (JSON.parse(line) as { code: string }).code);
  assert.equal(codes.filter((code) => code === 'database.unreachable').length, 1);
  assert.equal(codes.filter((code) => code === 'operation.failed').length, 2);
});

test('server: a stop waits for no resolver that fell silent longer than for the database [NFR-AVL, LD-216]', async (t) => {
  const relay = await relayTo(t, pooler.url(database, 'rcm_resolve'));
  const limit = 1000;
  const { port, stop } = await running(t, {
    ...resolvedBy(relay.url),
    TEST_STOP_LIMIT: String(limit),
  });
  const live = signedIn('1 minute');
  assert.equal((await ask(port, list, live.page, '{}')).answer, 'ok');
  relay.hush();
  const cut = ask(port, list, live.page, '{}').catch(() => 'cut');
  await new Promise((resolved) => setTimeout(resolved, 200));
  const begun = performance.now();
  const { status, output } = await stop();
  const took = performance.now() - begun;
  await cut;
  assert.equal(status, 0, output);
  assert.ok(took < limit + 6000, `it took ${String(took)} ms`);
});

test('download: with sessions on it moves no time and ends no session, and the opener signs a dead one out [LD-216, LD-218]', async (t) => {
  const { port } = await running(t);
  const route = { method: 'GET', path: downloadPath };
  const [live, expired] = [signedIn('1 minute'), signedIn('16 minutes')];
  assert.equal((await ask(port, route, live.page)).answer, 'refused');
  assert.equal(standing(live), 'active');
  assert.equal((await ask(port, route, expired.page)).answer, 'signed_out');
  assert.equal(standing(expired), 'active');
  // The next call to an operation ends it.
  assert.equal((await ask(port, list, expired.page, '{}')).answer, 'signed_out');
  assert.equal(standing(expired), 'ended idle_limit');
});

test('server: one that a test tells who calls may have a resolver, and does as before without one [LD-216]', async (t) => {
  const seen = async (more: Record<string, string>): Promise<unknown[]> => {
    const { port } = await runServer(t, {
      RCM_DATABASE_URL: pooler.url(database, 'rcm_application'),
      TEST_OPERATIONS: 'product',
      ...more,
    });
    const one = signedIn('16 minutes');
    const raw = one.page.cookie?.slice('__Host-sid='.length) ?? '';
    const { answer } = await ask(port, list, { 'x-sample-token': raw }, '{}');
    return [answer, standing(one)];
  };
  assert.deepEqual(await seen({}), ['signed_out', 'active']);
  assert.deepEqual(await seen({ TEST_RESOLVER: pooler.url(database, 'rcm_resolve') }), [
    'signed_out',
    'ended idle_limit',
  ]);
});
