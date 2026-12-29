import assert from 'node:assert/strict';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { after, before, test } from 'node:test';
import { startServer, type Pooler } from '@rcm/test-db';
import { productDatabase, productPooler } from '@rcm/test-product';
import { Client } from 'pg';
import { DatabaseError, openQueue, type QueueDatabase } from './index.ts';
import { fixture, queued, runOut } from './test-support/steps.ts';

const server = startServer();
const login = 'rcm_queue';
let name: string;
/** A database whose functions say how they were called, and do nothing else. */
let watched: string;
let pooler: Pooler;
let queue: QueueDatabase;
const opened: QueueDatabase[] = [];

function open(database: string, more: Partial<Parameters<typeof openQueue>[1]> = {}, url?: string) {
  const made = openQueue(url ?? pooler.url(database, login), { connections: 1, ...more });
  opened.push(made);
  return made;
}

before(async () => {
  name = await productDatabase(server);
  server.sql(name, fixture);
  watched = `${name}_watched`;
  server.sql('postgres', `CREATE DATABASE ${watched} TEMPLATE ${name}`);
  server.sql(
    watched,
    `CREATE TABLE sample.called (what text, had_written boolean, text_sent text);
     CREATE FUNCTION sample.note(what text) RETURNS void LANGUAGE sql SECURITY DEFINER AS $$
       INSERT INTO sample.called SELECT what, pg_current_xact_id_if_assigned() IS NOT NULL,
         current_query() $$;
     GRANT USAGE ON SCHEMA sample TO rcm_queue;
     CREATE OR REPLACE FUNCTION queue.take(of_class text, of_runtime text, kinds text[], n integer, firm_cap integer)
       RETURNS TABLE(id uuid, side text, job uuid, class text, kind text, token bytea) LANGUAGE plpgsql
       AS $$ BEGIN PERFORM sample.note(concat_ws(' ', 'take', of_class, of_runtime, kinds, n, firm_cap)); END $$;
     CREATE OR REPLACE FUNCTION queue.sweep(n integer) RETURNS integer LANGUAGE plpgsql
       AS $$ BEGIN PERFORM sample.note('sweep ' || n); RETURN 1; END $$;
     CREATE OR REPLACE FUNCTION queue.job_settle(n integer) RETURNS integer LANGUAGE plpgsql
       AS $$ BEGIN PERFORM sample.note('job_settle ' || n); RETURN 2; END $$;
     CREATE OR REPLACE FUNCTION queue.platform_job_settle(n integer) RETURNS integer LANGUAGE plpgsql
       AS $$ BEGIN PERFORM sample.note('platform_job_settle ' || n); RETURN 3; END $$;`,
  );
  pooler = await productPooler(server);
  queue = open(name);
});
after(async () => {
  await Promise.all(opened.map((one) => one.close()));
  server.stop();
});

const asked = { of: 'normal', runtime: 'none', kinds: ['sample.kind'], n: 10, firmCap: 1000 };
const seen = async (call: Promise<unknown>): Promise<string> => {
  try {
    await call;
  } catch (error) {
    assert.ok(error instanceof DatabaseError, String(error));
    return `${error.kind} ${String(error.code)}`;
  }
  return assert.fail('it was not refused');
};

test('openQueue: a step is taken with its token, swept when its crashes are used up, and its job settled [ADR-014, LD-204]', async () => {
  const [step] = queued(server, name);
  assert.ok(step);
  const [taken, ...more] = await queue.take(asked);
  assert.deepEqual(more, []);
  assert.deepEqual([taken?.id, taken?.kind, taken?.token.length], [step.id, 'sample.kind', 32]);
  const hash = server.sql(
    name,
    `SELECT encode(sha256('\\x${String(taken?.token.toString('hex'))}'), 'hex') = encode(lease_hash, 'hex')
       FROM queue.step WHERE id = '${step.id}'`,
  );
  assert.equal(hash, 't');
  assert.deepEqual(await queue.take(asked), []);

  assert.deepEqual([await queue.sweep(100), await queue.settle(100)], [0, 0]);
  server.sql(name, `UPDATE queue.step SET crashes = max_crashes WHERE id = '${step.id}'`);
  runOut(server, name, step.id);
  assert.equal(await queue.sweep(100), 1);
  // Whether the sweep or the settling ends the job is the database's to say: it is ended.
  await queue.settle(100);
  const state = server.sql(name, `SELECT state FROM identity.job WHERE id = '${step.job}'`);
  assert.equal(state, 'failed');
  assert.equal(await queue.settlePlatform(100), 0);
});

test('openQueue: each call is one statement, and the first of its transaction that writes [ADR-014, LD-204]', async () => {
  const one = open(watched);
  assert.deepEqual(await one.take({ ...asked, n: 3, firmCap: 2 }), []);
  assert.deepEqual(
    [await one.sweep(100), await one.settle(100), await one.settlePlatform(100)],
    [1, 2, 3],
  );
  const calls = server.sql(watched, 'SELECT what, had_written, text_sent FROM sample.called');
  assert.deepEqual(
    calls.split('\n').map((line) => line.split('|').slice(0, 2)),
    [
      ['take normal none {sample.kind} 3 2', 'f'],
      ['sweep 100', 'f'],
      ['job_settle 100', 'f'],
      ['platform_job_settle 100', 'f'],
    ],
  );
  // The text that was sent holds the call alone, and none of its values.
  for (const line of calls.split('\n')) {
    assert.match(line, /\|SELECT [^;]*\bqueue\.\w+\((?:\$\d(?:, )?)+\)[^;]*$/);
  }
});

test('openQueue: nothing is open on the connection between two calls [ADR-014, LD-204]', async () => {
  // The pool holds one connection, so every call is on this one. Straight to the server: the
  // pooler would hide what a client leaves open.
  const direct = open(name, {}, server.url(name, login));
  // Each of the login's few connections to the server counts, also for the tests after this.
  await direct.sweep(1);
  await direct.settle(1);
  const state = server.sql(
    name,
    `SELECT state, xact_start IS NULL FROM pg_stat_activity
      WHERE usename = '${login}' AND client_addr IS NOT NULL AND application_name = ''
        AND query LIKE '%job_settle%'`,
  );
  assert.equal(state, 'idle|t');
  // Every wall of the functions (25001) is passed by calls that follow each other.
  for (let round = 0; round < 3; round += 1) {
    await direct.take(asked);
    await direct.sweep(100);
    await direct.settle(100);
    await direct.settlePlatform(100);
  }
  await direct.close();
});

test('openQueue: a lock that is not had in time, and a pool that is full, are said by their kind [ADR-055, LD-204]', async () => {
  const other = new Client(server.url(name));
  await other.connect();
  try {
    await other.query('BEGIN');
    // As another take of the class holds it.
    await other.query('SELECT pg_advisory_xact_lock(14, 2)');
    const one = open(name);
    const waiting = seen(one.take(asked));
    assert.equal(await seen(one.sweep(1)), 'busy null');
    assert.equal(await waiting, 'lock_timeout 55P03');
    await other.query('ROLLBACK');
    assert.deepEqual(await one.take(asked), []);
  } finally {
    await other.end();
  }
});

test('openQueue: a mistake is told without what was sent [LD-204]', async () => {
  assert.equal(await seen(queue.take({ ...asked, n: 0 })), 'defect 22023');
  assert.deepEqual(await queue.take(asked), []);
});

test('openQueue: a database that falls silent is given up, and one that comes back is used [LD-204]', async (t) => {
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
  const one = open(name, { callLimit: 300 }, `postgres://${login}@127.0.0.1:${String(at)}/${name}`);
  assert.equal(await one.sweep(1), 0);
  isSilent = true;
  assert.equal(await seen(one.sweep(1)), 'timeout null');
  isSilent = false;
  assert.equal(await one.sweep(1), 0);
});

test('openQueue: after its end it is over [LD-204]', async () => {
  const one = open(name);
  await one.sweep(1);
  await one.close();
  await one.close();
  await assert.rejects(one.sweep(1), /was closed/);
});
