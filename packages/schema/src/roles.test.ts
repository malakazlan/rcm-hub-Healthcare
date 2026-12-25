import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { startServer } from '@rcm/test-db';
import { Client, type DatabaseError } from 'pg';
import { renderBootstrap } from './bootstrap.ts';
import { roleDifferences } from './check-roles.ts';
import { logins, owners } from './roles.ts';

const server = startServer();
after(() => {
  server.stop();
});

const bootstrap = renderBootstrap(owners, logins);

function bootstrapped(): string {
  const database = server.createDatabase();
  server.sql(database, bootstrap);
  return database;
}

async function as<T>(role: string, database: string, work: (client: Client) => Promise<T>) {
  const client = new Client({ connectionString: server.url(database, role) });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

const differences = (database: string): Promise<string[]> =>
  as('postgres', database, roleDifferences);

/** The code PostgreSQL gave for refusing the statement, or "accepted". */
async function refusal(client: Client, statement: string): Promise<string> {
  try {
    await client.query(statement);
    return 'accepted';
  } catch (error) {
    return (error as DatabaseError).code ?? 'no code';
  }
}

const notPermitted = '42501';

test('roles: the live limits of every role equal the declaration; an extra role is reported [NFR-RES-19]', async () => {
  const database = bootstrapped();
  assert.deepEqual(await differences(database), []);

  server.sql(database, 'ALTER ROLE rcm_application SET statement_timeout = 99000');
  server.sql(database, 'ALTER ROLE rcm_emergency CONNECTION LIMIT 50');
  server.sql(database, 'CREATE ROLE somebody LOGIN');
  try {
    assert.deepEqual(await differences(database), [
      'rcm_application: statement_timeout is 99000, declared 10000',
      'rcm_emergency: connection limit is 50, declared 2',
      'somebody: not declared in roles.ts',
    ]);
  } finally {
    server.sql(database, 'DROP ROLE somebody');
  }

  server.sql(database, bootstrap);
  assert.deepEqual(await differences(database), [], 'the bootstrap file puts the limits back');
});

test('roles: a statement past its limit is ended by the database [NFR-RES-19]', async () => {
  const database = bootstrapped();
  server.sql(
    database,
    'CREATE TABLE platform.held (); GRANT SELECT ON platform.held TO rcm_application; GRANT USAGE ON SCHEMA platform TO rcm_application',
  );
  const cancelled = '57014';
  const lockNotAvailable = '55P03';

  await as('rcm_application', database, async (client) => {
    const started = Date.now();
    assert.equal(await refusal(client, 'SELECT pg_catalog.pg_sleep(13)'), cancelled);
    const took = Date.now() - started;
    assert.ok(took > 9_000 && took < 12_000, `ended after ${String(took)} ms, declared 10000`);
  });

  await as('postgres', database, async (holder) => {
    await holder.query('BEGIN; LOCK TABLE platform.held IN ACCESS EXCLUSIVE MODE');
    await as('rcm_application', database, async (client) => {
      assert.equal(await refusal(client, 'SELECT FROM platform.held'), lockNotAvailable);
    });
    await holder.query('ROLLBACK');
  });
});

test('roles: no login role owns an object or holds a forbidden attribute [ADR-003]', async () => {
  const database = bootstrapped();
  server.sql(database, 'ALTER ROLE rcm_application CREATEROLE BYPASSRLS');
  server.sql(database, 'GRANT rcm_owner_tables TO rcm_emergency');
  server.sql(
    database,
    'CREATE TABLE platform.stray (); ALTER TABLE platform.stray OWNER TO rcm_application',
  );
  server.sql(database, 'ALTER ROLE rcm_owner_tables LOGIN');
  try {
    assert.deepEqual(await differences(database), [
      'rcm_application: BYPASSRLS is set',
      'rcm_application: CREATEROLE is set',
      'rcm_application: owns platform.stray',
      'rcm_emergency: is a member of rcm_owner_tables',
      'rcm_owner_tables: an owner can log in',
    ]);
  } finally {
    server.sql(database, 'REVOKE rcm_owner_tables FROM rcm_emergency');
    server.sql(database, bootstrap);
  }
});

test('roles: a runtime role is refused CREATE TABLE and CREATE TEMP TABLE [ADR-041]', async () => {
  const database = bootstrapped();
  for (const role of ['rcm_application', 'rcm_emergency']) {
    await as(role, database, async (client) => {
      // Read-only is a default that a role can lift; what refuses must be the missing right.
      await client.query('SET default_transaction_read_only = off');
      assert.equal(await refusal(client, 'CREATE TABLE public.mine ()'), notPermitted);
      assert.equal(await refusal(client, 'CREATE TABLE platform.mine ()'), notPermitted);
      assert.equal(await refusal(client, 'CREATE TEMP TABLE mine ()'), notPermitted);
      assert.equal(await refusal(client, 'CREATE SCHEMA mine'), notPermitted);
      assert.equal(
        await refusal(
          client,
          'CREATE FUNCTION public.mine() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$',
        ),
        notPermitted,
      );
      assert.equal(await refusal(client, 'SET ROLE rcm_owner_tables'), notPermitted);
    });
  }
});

test('roles: PUBLIC holds no right of the revoked list [ADR-003]', async () => {
  const database = bootstrapped();
  const held = await as('postgres', database, async (client) => {
    const { rows } = await client.query<{ held: string }>(`
      SELECT 'database ' || kind AS held FROM unnest(ARRAY['CONNECT', 'TEMPORARY', 'CREATE']) AS kind
       WHERE has_database_privilege('public', current_database(), kind)
      UNION ALL
      SELECT 'schema public ' || kind FROM unnest(ARRAY['CREATE', 'USAGE']) AS kind
       WHERE has_schema_privilege('public', 'public', kind)
      UNION ALL
      SELECT 'language plpgsql' WHERE has_language_privilege('public', 'plpgsql', 'USAGE')
      UNION ALL
      SELECT 'function ' || p.oid::regprocedure FROM pg_catalog.pg_proc p
       WHERE p.pronamespace = 'pg_catalog'::regnamespace
         AND p.proname ~ '^(pg_(try_)?advisory_|lo_|loread$|lowrite$|pg_notify$|pg_cancel_backend$|pg_terminate_backend$)'
         AND has_function_privilege('public', p.oid, 'EXECUTE')`);
    return rows.map((row) => row.held);
  });
  assert.deepEqual(held, []);

  await as('rcm_application', database, async (client) => {
    assert.equal(await refusal(client, 'SELECT pg_catalog.pg_advisory_lock(1)'), notPermitted);
    assert.equal(await refusal(client, "SELECT pg_catalog.pg_notify('a', 'b')"), notPermitted);
    assert.equal(await refusal(client, 'SELECT pg_catalog.lo_create(0)'), notPermitted);
    assert.equal(await refusal(client, 'DO $$ BEGIN END $$'), notPermitted);
  });
});

test('roles: the bootstrap file run twice leaves the same catalogue', async () => {
  const database = bootstrapped();
  const catalogue = async () => ({
    schema: withoutRunMarks(server.dumpSchema(database)),
    roles: await as('postgres', database, async (client) => {
      const { rows } = await client.query<Record<string, unknown>>(
        `SELECT rolname, rolcanlogin, rolconnlimit, rolconfig FROM pg_catalog.pg_roles
          WHERE rolname LIKE 'rcm\\_%' ORDER BY rolname`,
      );
      return rows;
    }),
  });
  const once = await catalogue();
  server.sql(database, bootstrap);
  assert.deepEqual(await catalogue(), once);
  assert.equal(once.roles.length, owners.length + logins.length);
});

/** `pg_dump` writes a random key into every dump. */
const withoutRunMarks = (dump: string): string => dump.replaceAll(/^\\(un)?restrict .*$/gm, '');
