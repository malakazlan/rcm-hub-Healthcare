import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { after, before, test } from 'node:test';
import { startServer, type Pooler } from '@rcm/test-db';
import { productDatabase, productPooler } from '@rcm/test-product';
import { Client } from 'pg';
import { DatabaseError, openResolver, type Resolver } from './index.ts';

const server = startServer();
const login = 'rcm_resolve';
const [firm, person] = [
  '0193d000-0000-7000-8000-00000000000a',
  '0193d000-0000-7000-8000-0000000000c1',
];
let name: string;
/** A database whose function says how it was called, and does nothing else. */
let watched: string;
let pooler: Pooler;
const opened: Resolver[] = [];

function open(
  database: string,
  more: Partial<Parameters<typeof openResolver>[1]> = {},
  url?: string,
) {
  const made = openResolver(url ?? pooler.url(database, login), { connections: 1, ...more });
  opened.push(made);
  return made;
}

before(async () => {
  name = await productDatabase(server);
  server.sql(
    name,
    `INSERT INTO identity.firm (id, state, restricted_administration, time_zone)
     VALUES ('${firm}', 'active', false, 'America/New_York');
     INSERT INTO identity.account (id, firm_id, kind, state) VALUES ('${person}', '${firm}', 'firm_user', 'active');`,
  );
  watched = `${name}_watched`;
  server.sql('postgres', `CREATE DATABASE ${watched} TEMPLATE ${name}`);
  server.sql(
    watched,
    `CREATE SCHEMA sample;
     CREATE TABLE sample.called (what text, had_written boolean, text_sent text);
     CREATE FUNCTION sample.note(what text) RETURNS void LANGUAGE sql SECURITY DEFINER AS $$
       INSERT INTO sample.called SELECT what, pg_current_xact_id_if_assigned() IS NOT NULL, current_query() $$;
     GRANT USAGE ON SCHEMA sample TO ${login};
     CREATE OR REPLACE FUNCTION platform.session_resolve(token text, host text, activity boolean)
       RETURNS TABLE (session_id uuid, firm_id uuid, account_id uuid, class text) LANGUAGE plpgsql
       AS $$ BEGIN PERFORM sample.note(concat_ws(' ', token, host, activity)); END $$;`,
  );
  pooler = await productPooler(server);
});
after(async () => {
  await Promise.all(opened.map((one) => one.close()));
  server.stop();
});

interface Session {
  id: string;
  token: string;
}
function session(idle: string): Session {
  const token = randomBytes(32).toString('base64url');
  const hash = createHash('sha256').update(token).digest('hex');
  const id = server.sql(
    name,
    `INSERT INTO identity.session (firm_id, account_id, identifier_hash, started_at, last_activity_at, last_authenticated_at, state)
     VALUES ('${firm}', '${person}', decode('${hash}', 'hex'), now() - interval '1 hour',
             now() - interval '${idle}', now() - interval '1 hour', 'active') RETURNING id`,
  );
  return { id: id.split('\n')[0] ?? '', token };
}
const standing = ({ id }: Session): string =>
  server.sql(
    name,
    `SELECT concat_ws(' ', state, end_cause, last_activity_at > now() - interval '30 seconds')
       FROM identity.session WHERE id = '${id}'`,
  );
const seen = async (call: Promise<unknown>): Promise<string> => {
  try {
    await call;
  } catch (error) {
    assert.ok(error instanceof DatabaseError, String(error));
    return `${error.kind} ${String(error.code)}`;
  }
  return assert.fail('it was not refused');
};

test('openResolver: a live session is told by its three identifiers, and everything else is null [ADR-004, LD-216]', async () => {
  const one = open(name);
  const live = session('1 minute');
  const row = { sessionId: live.id, firmId: firm, accountId: person };
  assert.deepEqual(await one.resolve(live.token, false), row);
  assert.equal(standing(live), 'active f');
  assert.deepEqual(await one.resolve(live.token, true), row);
  assert.equal(standing(live), 'active t');
  const expired = session('16 minutes');
  assert.equal(await one.resolve(expired.token, true), null);
  assert.equal(standing(expired), 'ended idle_limit f');
  assert.equal(await one.resolve(randomBytes(32).toString('base64url'), true), null);
  assert.equal(await one.resolve('', true), null);
});

test('openResolver: a call is one statement with nothing before it, and its text holds no value [ADR-004, LD-216]', async () => {
  const one = open(watched);
  assert.equal(await one.resolve('of nobody', true), null);
  assert.equal(await one.resolve('of nobody', false), null);
  assert.deepEqual(await one.reach(1000), { reached: true });
  const calls = server
    .sql(watched, 'SELECT what, had_written, text_sent FROM sample.called')
    .split('\n');
  assert.deepEqual(
    calls.map((line) => line.split('|').slice(0, 2)),
    [
      ['of nobody staff t', 'f'],
      ['of nobody staff f', 'f'],
      // Whether it is there is asked with the token of nobody, and is no activity.
      [' staff f', 'f'],
    ],
  );
  for (const line of calls) {
    assert.match(line, /\|SELECT [^;]*\bplatform\.session_resolve\(\$1, 'staff', \$2\)$/);
  }
});

test('openResolver: nothing of a session is left on a connection for the next call [SR-P2-007, ADR-031, LD-216]', async () => {
  // One connection, straight to the server: the pooler would clear what is left.
  const direct = open(name, {}, server.url(name, login));
  const [expired, live] = [session('16 minutes'), session('1 minute')];
  assert.equal(await direct.resolve(expired.token, true), null);
  assert.equal((await direct.resolve(live.token, true))?.sessionId, live.id);
  // A scope is written once in a transaction, so a second write shows that the first is over.
  const other = session('1 minute');
  assert.equal((await direct.resolve(other.token, true))?.sessionId, other.id);
  assert.equal(
    server.sql(
      name,
      `SELECT DISTINCT state, xact_start IS NULL FROM pg_stat_activity WHERE usename = '${login}' AND query LIKE '%session_resolve%'
         AND client_addr IS NOT NULL AND pid NOT IN (SELECT pid FROM pg_locks)`,
    ),
    'idle|t',
  );
  await direct.close();
});

test('openResolver: a lock that is not had in time, and a pool that is full, are said by their kind [ADR-055, LD-216]', async () => {
  const other = new Client(server.url(name));
  await other.connect();
  try {
    const live = session('1 minute');
    await other.query('BEGIN');
    await other.query('SELECT FROM identity.session WHERE id = $1 FOR UPDATE', [live.id]);
    assert.equal(await seen(open(name).resolve(live.token, true)), 'lock_timeout 55P03');
    // One that is no activity waits for nobody.
    assert.equal((await open(name).resolve(live.token, false))?.sessionId, live.id);
    await other.query('ROLLBACK');

    await other.query('BEGIN');
    await other.query('LOCK TABLE identity.session IN ACCESS EXCLUSIVE MODE');
    const one = open(name);
    const waiting = seen(one.resolve(live.token, false));
    assert.deepEqual(await one.reach(50), { reached: false, why: 'late' });
    assert.equal(await waiting, 'lock_timeout 55P03');
    await other.query('ROLLBACK');
    assert.deepEqual(await one.reach(1000), { reached: true });
  } finally {
    await other.end();
  }
});

test('openResolver: a database that falls silent is given up, and one that comes back is used [NFR-AVL, LD-216]', async (t) => {
  let isSilent = false;
  const sockets: Socket[] = [];
  const { port, hostname } = new URL(pooler.url(name, login));
  const relay = createServer((from) => {
    const to = connect(Number(port), hostname);
    sockets.push(from, to);
    for (const socket of [from, to]) socket.on('error', () => undefined);
    from.on('data', (chunk) => isSilent || to.write(chunk));
    to.on('data', (chunk) => from.write(chunk));
  }).listen(0, '127.0.0.1');
  await new Promise((resolve) => relay.once('listening', resolve));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    relay.close();
  });
  const at = (relay.address() as AddressInfo).port;
  const one = open(
    name,
    { callLimit: 2000 },
    `postgres://${login}@127.0.0.1:${String(at)}/${name}`,
  );
  const live = session('1 minute');
  assert.equal((await one.resolve(live.token, false))?.sessionId, live.id);
  // What nobody said otherwise is five seconds, which with the wait for a connection is less
  // than a request has to arrive.
  const usual = open(name, {}, `postgres://${login}@127.0.0.1:${String(at)}/${name}`);
  assert.equal((await usual.resolve(live.token, false))?.sessionId, live.id);
  isSilent = true;
  const begun = performance.now();
  const late = new Promise<string>((over) => setTimeout(over, 12_000, 'no answer in 12 s').unref());
  assert.equal(await Promise.race([seen(usual.resolve(live.token, false)), late]), 'timeout null');
  const took = performance.now() - begun;
  assert.ok(took >= 4900, `it was given up after ${String(took)} ms`);
  assert.equal(await seen(one.resolve(live.token, false)), 'timeout null');
  assert.deepEqual(await one.reach(1000), { reached: false, why: 'late' });
  isSilent = false;
  assert.equal((await one.resolve(live.token, false))?.sessionId, live.id);
});

test('openResolver: a database that is not there is said, and after its end it is over [NFR-AVL, LD-216]', async () => {
  const away = open(name, {}, `postgres://${login}@127.0.0.1:1/${name}`);
  assert.equal(await seen(away.resolve('of nobody', true)), 'gone null');
  assert.deepEqual(await away.reach(1000), { reached: false, why: 'unknown' });
  // One that may not call the function is not reached either.
  const another = open(name, {}, pooler.url(name, 'rcm_application'));
  assert.deepEqual(await another.reach(1000), { reached: false, why: '42501' });
  const one = open(name);
  assert.equal(await one.resolve('of nobody', true), null);
  await one.close();
  await one.close();
  await assert.rejects(one.resolve('of nobody', true), /was closed/);
});
