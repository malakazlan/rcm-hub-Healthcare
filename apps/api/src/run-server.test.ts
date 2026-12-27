import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { test } from 'node:test';
import { freePort, runServer } from './test-support/run-server.ts';

test('test server: a port that another took between the asking and the start is asked for again', async (t) => {
  // The port that the first asking gives is held by somebody else when the server starts.
  const holder = createServer().listen(0, '127.0.0.1');
  await once(holder, 'listening');
  t.after(() => holder.close());
  const taken = (holder.address() as AddressInfo).port;
  const given: number[] = [];
  const portOf = async (): Promise<number> => {
    const port = given.length === 0 ? taken : await freePort();
    given.push(port);
    return port;
  };

  const one = await runServer(t, {}, { portOf });

  assert.equal(given.length, 2);
  assert.notEqual(one.port, taken);
  assert.equal((await fetch(`${one.address}/healthz`)).status, 200);
  const { status, output } = await one.stop();
  assert.equal(status, 0);
  // What the first try wrote is not what this server wrote.
  assert.doesNotMatch(output, /port\.taken/);
});

test('test server: a port that stays taken is said after a few tries, not for ever', async (t) => {
  const holder = createServer().listen(0, '127.0.0.1');
  await once(holder, 'listening');
  t.after(() => holder.close());
  const taken = (holder.address() as AddressInfo).port;
  let asked = 0;
  const portOf = (): Promise<number> => {
    asked += 1;
    return Promise.resolve(taken);
  };

  await assert.rejects(runServer(t, {}, { portOf }), /the server ended: .*port\.taken/s);
  assert.equal(asked, 5);
});

test('test server: an end for another reason is not tried again', async (t) => {
  let asked = 0;
  const portOf = async (): Promise<number> => {
    asked += 1;
    return freePort();
  };
  await assert.rejects(runServer(t, { BUILD: 'not a build' }, { portOf }), /setting\.build/);
  assert.equal(asked, 1);
});

test('test server: no port is given twice in one process', async () => {
  const ports = await Promise.all(Array.from({ length: 300 }, () => freePort()));
  assert.equal(new Set(ports).size, ports.length);
});
