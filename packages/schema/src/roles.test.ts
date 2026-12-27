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

test('roles: a time to look for a deadlock that was changed or taken away is reported [ADR-055]', async () => {
  const database = bootstrapped();
  server.sql(database, 'ALTER ROLE rcm_application SET deadlock_timeout = 1000');
  server.sql(database, 'ALTER ROLE rcm_migration RESET deadlock_timeout');
  try {
    assert.deepEqual(await differences(database), [
      'rcm_application: deadlock_timeout is 1000, declared 100',
      'rcm_migration: deadlock_timeout is not set, declared 500',
    ]);
  } finally {
    server.sql(database, bootstrap);
  }
  assert.deepEqual(await differences(database), []);
});

test('roles: a login that would not look for a deadlock before its lock wait ends is refused [ADR-055]', () => {
  const [login] = logins;
  assert.ok(login);
  const rendered = (deadlock: unknown, lockWait: number | null = 300): string =>
    renderBootstrap(owners, [
      { ...login, limits: { ...login.limits, lockWait, deadlock: deadlock as number } },
    ]);
  for (const wrong of [undefined, null, 0, -1, 0.5, 300, 301]) {
    assert.throws(
      () => rendered(wrong),
      {
        message: `rcm_migration: the time to look for a deadlock is ${String(wrong)} ms, not a whole number above 0 and below its lock wait of 300 ms`,
      },
      String(wrong),
    );
  }
  assert.match(rendered(299), /^ALTER ROLE rcm_migration SET deadlock_timeout = 299;$/m);
  // Without a limit on the wait every time comes before its end; none at all is still refused.
  assert.match(rendered(5000, null), /^ALTER ROLE rcm_migration SET deadlock_timeout = 5000;$/m);
  assert.throws(() => rendered(0, null), /is 0 ms, not a whole number above 0/);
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
      'rcm_application: owns table platform.stray',
      'rcm_emergency: is a member of rcm_owner_tables',
      'rcm_owner_tables: an owner can log in',
    ]);
  } finally {
    // Roles belong to the whole server, so what this leaves would be found by every test after it.
    server.sql(database, 'REVOKE rcm_owner_tables FROM rcm_emergency; DROP TABLE platform.stray');
    server.sql(database, bootstrap);
  }
});

test('roles: every other way to hold a limit, a right or an object is reported, and the bootstrap file takes back what it declares', async () => {
  const database = bootstrapped();
  const other = server.createDatabase();
  server.sql(
    database,
    `ALTER ROLE rcm_application IN DATABASE ${database} SET statement_timeout = 0;
     GRANT TEMPORARY, CREATE ON DATABASE ${database} TO rcm_application;
     GRANT rcm_owner_tables TO rcm_migration WITH ADMIN TRUE, INHERIT TRUE;
     GRANT pg_read_all_data TO rcm_emergency;
     CREATE TYPE platform.stray_type AS ENUM ('a');
     ALTER TYPE platform.stray_type OWNER TO rcm_application;
     CREATE DOMAIN platform.stray_domain AS text;
     ALTER DOMAIN platform.stray_domain OWNER TO rcm_application;`,
  );
  server.sql(other, 'CREATE TABLE stray (); ALTER TABLE stray OWNER TO rcm_emergency');
  try {
    assert.deepEqual(await differences(database), [
      `rcm_application: has settings of its own in database ${database}`,
      'rcm_application: holds CREATE on this database',
      'rcm_application: holds TEMPORARY on this database',
      'rcm_application: owns type platform.stray_domain',
      'rcm_application: owns type platform.stray_type',
      `rcm_emergency: owns an object in database ${other}`,
      'rcm_emergency: is a member of pg_read_all_data',
      'rcm_migration: holds rcm_owner_tables with "ADMIN INHERIT SET", declared "SET"',
      `PUBLIC: holds CONNECT on database ${other}`,
    ]);
    await as('rcm_application', database, async (client) => {
      const { rows } = await client.query<{ statement_timeout: string }>('SHOW statement_timeout');
      assert.equal(rows[0]?.statement_timeout, '0', 'the setting of the database wins');
    });

    server.sql(database, bootstrap);
    assert.deepEqual(await differences(database), [
      'rcm_application: owns type platform.stray_domain',
      'rcm_application: owns type platform.stray_type',
      `rcm_emergency: owns an object in database ${other}`,
      'rcm_emergency: is a member of pg_read_all_data',
    ]);
    await as('rcm_application', database, async (client) => {
      const { rows } = await client.query<{ statement_timeout: string }>('SHOW statement_timeout');
      assert.equal(rows[0]?.statement_timeout, '10s');
      const path = await client.query<{ search_path: string }>('SHOW search_path');
      assert.equal(path.rows[0]?.search_path, 'pg_catalog, pg_temp');
    });
  } finally {
    server.sql(other, 'DROP TABLE stray');
    server.sql(
      database,
      'REVOKE pg_read_all_data FROM rcm_emergency; DROP DOMAIN platform.stray_domain; DROP TYPE platform.stray_type',
    );
  }
  assert.deepEqual(await differences(database), []);
});

test('roles: the other databases of the server are closed, and a setting made by hand is gone after the bootstrap file', async () => {
  const database = bootstrapped();
  const connecting = as('rcm_application', 'postgres', () => Promise.resolve('connected'));
  await assert.rejects(connecting, { code: notPermitted });

  server.sql(database, "ALTER ROLE rcm_application SET work_mem = '1GB'");
  assert.deepEqual(await differences(database), [
    'rcm_application: work_mem is 1GB, declared not set',
  ]);
  server.sql(database, bootstrap);
  assert.deepEqual(await differences(database), []);
});

/** The roles of the other database of the server, as far as this one looks at them. */
const neighbours = ['rcm_owner_keys', 'rcm_keys_migration', 'rcm_key_service'];
const makeNeighbours = `
  CREATE ROLE rcm_owner_keys NOLOGIN NOINHERIT;
  CREATE ROLE rcm_keys_migration LOGIN NOINHERIT CONNECTION LIMIT 3;
  CREATE ROLE rcm_key_service LOGIN;
  GRANT rcm_owner_keys TO rcm_keys_migration WITH INHERIT FALSE, SET TRUE;`;

/** With the roles of the other database beside those of this one, until the work is done. */
async function withNeighbours(work: (database: string) => Promise<void>): Promise<void> {
  const database = bootstrapped();
  server.sql(database, makeNeighbours);
  try {
    await work(database);
  } finally {
    for (const name of neighbours) server.sql(database, `DROP OWNED BY ${name}; DROP ROLE ${name}`);
  }
}

test('roles: a neighbour may be there or not, and its own limits are not looked at [SR-P4-044]', async () => {
  assert.deepEqual(await differences(bootstrapped()), []);
  await withNeighbours(async (database) => {
    server.sql(
      database,
      `ALTER ROLE rcm_key_service INHERIT CONNECTION LIMIT 9;
       ALTER ROLE rcm_key_service SET statement_timeout = 1;
       ALTER ROLE rcm_key_service IN DATABASE ${database} SET lock_timeout = 1`,
    );
    assert.deepEqual(await differences(database), []);
    // What it holds and owns in its own database is not looked at either.
    const own = server.createDatabase();
    server.sql(
      own,
      `REVOKE CONNECT ON DATABASE ${own} FROM PUBLIC;
       GRANT ALL ON DATABASE ${own} TO rcm_key_service;
       CREATE TABLE of_keys (a integer);
       GRANT SELECT ON of_keys TO rcm_key_service;
       ALTER TABLE of_keys OWNER TO rcm_owner_keys;
       ALTER DATABASE ${own} OWNER TO rcm_owner_keys`,
    );
    assert.deepEqual(await differences(database), []);
    server.sql('postgres', `DROP DATABASE ${own}`);

    // A role with a name like theirs is nobody's.
    server.sql(database, 'CREATE ROLE rcm_key_services');
    assert.deepEqual(await differences(database), ['rcm_key_services: not declared in roles.ts']);
    server.sql(database, 'DROP ROLE rcm_key_services');
  });
});

test('roles: whatever a neighbour can do in this database is reported [SR-P4-044]', async () => {
  await withNeighbours(async (database) => {
    server.sql(
      database,
      `CREATE TABLE platform.stray (a integer, b integer);
       CREATE SEQUENCE platform.counted;
       CREATE TYPE platform.stray_type AS ENUM ('a');
       CREATE FUNCTION platform.stray() RETURNS integer LANGUAGE sql AS 'SELECT 1';
       REVOKE EXECUTE ON FUNCTION platform.stray() FROM PUBLIC`,
    );
    const right = 'holds a right on';
    const cases: [change: string, undo: string, ...told: string[]][] = [
      ...['CONNECT', 'CREATE', 'TEMPORARY'].map((held): [string, string, string] => [
        `GRANT ${held} ON DATABASE ${database} TO rcm_key_service`,
        `REVOKE ${held} ON DATABASE ${database} FROM rcm_key_service`,
        `rcm_key_service: holds ${held} on this database`,
      ]),
      ...[
        ['SUPERUSER', 'NOSUPERUSER'],
        ['CREATEDB', 'NOCREATEDB'],
        ['CREATEROLE', 'NOCREATEROLE'],
        ['REPLICATION', 'NOREPLICATION'],
        ['BYPASSRLS', 'NOBYPASSRLS'],
      ].map(([held = '', not = '']): [string, string, string] => [
        `ALTER ROLE rcm_owner_keys ${held}`,
        `ALTER ROLE rcm_owner_keys ${not}`,
        `rcm_owner_keys: ${held} is set`,
      ]),
      [
        'ALTER TABLE platform.stray OWNER TO rcm_owner_keys',
        'ALTER TABLE platform.stray OWNER TO postgres',
        'rcm_owner_keys: owns table platform.stray',
      ],
      [
        'ALTER FUNCTION platform.stray() OWNER TO rcm_owner_keys',
        'ALTER FUNCTION platform.stray() OWNER TO postgres',
        'rcm_owner_keys: owns function platform.stray()',
      ],
      [
        'ALTER TYPE platform.stray_type OWNER TO rcm_owner_keys',
        'ALTER TYPE platform.stray_type OWNER TO postgres',
        'rcm_owner_keys: owns type platform.stray_type',
      ],
      [
        'CREATE SCHEMA stray AUTHORIZATION rcm_keys_migration',
        'DROP SCHEMA stray',
        'rcm_keys_migration: owns schema stray',
      ],
      [
        `ALTER DATABASE ${database} OWNER TO rcm_key_service`,
        `ALTER DATABASE ${database} OWNER TO postgres`,
        ...['CONNECT', 'CREATE', 'TEMPORARY'].map(
          (held) => `rcm_key_service: holds ${held} on this database`,
        ),
        `rcm_key_service: owns database ${database}`,
      ],
      [
        'GRANT SELECT (b) ON platform.stray TO rcm_key_service',
        'REVOKE SELECT (b) ON platform.stray FROM rcm_key_service',
        `rcm_key_service: ${right} column b of table platform.stray`,
      ],
      [
        'GRANT INSERT ON platform.stray TO rcm_key_service',
        'REVOKE INSERT ON platform.stray FROM rcm_key_service',
        `rcm_key_service: ${right} table platform.stray`,
      ],
      [
        'GRANT USAGE ON SEQUENCE platform.counted TO rcm_key_service',
        'REVOKE USAGE ON SEQUENCE platform.counted FROM rcm_key_service',
        `rcm_key_service: ${right} sequence platform.counted`,
      ],
      [
        'GRANT EXECUTE ON FUNCTION platform.stray() TO rcm_key_service',
        'REVOKE EXECUTE ON FUNCTION platform.stray() FROM rcm_key_service',
        `rcm_key_service: ${right} function platform.stray()`,
      ],
      [
        'GRANT USAGE ON SCHEMA platform TO rcm_keys_migration',
        'REVOKE USAGE ON SCHEMA platform FROM rcm_keys_migration',
        `rcm_keys_migration: ${right} schema platform`,
      ],
      ...['rcm_owner_tables', 'rcm_application', 'pg_read_all_data'].map(
        (group): [string, string, string] => [
          `GRANT ${group} TO rcm_keys_migration`,
          `REVOKE ${group} FROM rcm_keys_migration`,
          `rcm_keys_migration: is a member of ${group}`,
        ],
      ),
      ...['rcm_application', 'rcm_migration', 'rcm_owner_tables'].map(
        (member): [string, string, string] => [
          `GRANT rcm_key_service TO ${member}`,
          `REVOKE rcm_key_service FROM ${member}`,
          `${member}: is a member of rcm_key_service`,
        ],
      ),
    ];
    for (const [change, undo, ...told] of cases) {
      server.sql(database, change);
      assert.deepEqual(await differences(database), told, change);
      server.sql(database, undo);
      assert.deepEqual(await differences(database), [], undo);
    }
  });
});

test('roles: a setting of the whole database, or of every role, is reported by its name alone [ADR-003]', async () => {
  const database = bootstrapped();
  const other = server.createDatabase();
  server.sql(
    'postgres',
    `REVOKE CONNECT ON DATABASE ${other} FROM PUBLIC;
     ALTER DATABASE ${other} SET session_replication_role = 'replica';
     ALTER ROLE postgres SET work_mem = '8MB'`,
  );
  // That of another database is for the check of that one, and a superuser is no role of ours.
  assert.deepEqual(await differences(database), []);
  server.sql(
    'postgres',
    `ALTER DATABASE ${database} SET session_replication_role = 'replica';
     ALTER DATABASE ${database} SET application_name = 'a=b';
     ALTER ROLE ALL SET statement_timeout = 0`,
  );
  try {
    assert.deepEqual(await differences(database), [
      'every role: application_name is set for this database',
      'every role: session_replication_role is set for this database',
      'every role: statement_timeout is set for every database',
    ]);
  } finally {
    server.sql(
      'postgres',
      `ALTER DATABASE ${database} RESET ALL; ALTER ROLE ALL RESET ALL; ALTER ROLE postgres RESET ALL;
       DROP DATABASE ${other}`,
    );
  }
});

test('roles: what an owner creates later is not open to every role', async () => {
  const database = bootstrapped();
  server.sql(
    database,
    `SET ROLE rcm_owner_tables;
     CREATE FUNCTION platform.later() RETURNS integer LANGUAGE sql AS 'SELECT 1';
     CREATE TABLE platform.later_table ();
     RESET ROLE;
     GRANT USAGE ON SCHEMA platform TO rcm_application;`,
  );
  await as('rcm_application', database, async (client) => {
    assert.equal(await refusal(client, 'SELECT platform.later()'), notPermitted);
    assert.equal(await refusal(client, 'SELECT FROM platform.later_table'), notPermitted);
  });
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
