import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { removeContainer, startServer } from './index.ts';

const server = startServer();
after(() => {
  server.stop();
});

test('db: a started server is PostgreSQL 18 and listens on the local address only', () => {
  const database = server.createDatabase();
  assert.match(server.sql(database, 'SELECT version()'), /^PostgreSQL 18\./);
  assert.match(server.url(database), /^postgres:\/\/postgres@127\.0\.0\.1:\d+\//);
});

test('db: each database is empty and apart from the others', () => {
  const first = server.createDatabase();
  const second = server.createDatabase();
  server.sql(first, 'CREATE TABLE public.only_here ()');
  const tables = "SELECT count(*) FROM pg_tables WHERE schemaname = 'public'";
  assert.equal(server.sql(first, tables), '1');
  assert.equal(server.sql(second, tables), '0');
});

test('db: without a container runtime the test fails with the line that says what to start', () => {
  assert.throws(
    () => startServer({ cli: 'no-such-container-program' }),
    /start Docker \(or set CONTAINER_CLI\), then run the test again/,
  );
});

test('db: only a container with a name of this run is stopped', () => {
  assert.throws(() => {
    removeContainer('docker', 'a-container-of-someone-else');
  }, /was not started by this run/);
});

test('db: after stop the container is gone', () => {
  const other = startServer();
  const database = other.createDatabase();
  other.stop();
  assert.throws(() => other.sql(database, 'SELECT 1'));
});
