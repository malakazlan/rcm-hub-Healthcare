import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { startServer } from '@rcm/test-db';
import type { Client, DatabaseError } from 'pg';
import { renderBootstrap } from './bootstrap.ts';
import { migrationsFolder } from './files.ts';
import { migrate } from './migrate.ts';
import { logins, owners } from './roles.ts';
import { attempt, connected, inTransaction } from './test-support/client.ts';
import {
  kinds,
  migrationsSql,
  openerSql,
  opens,
  origins,
  type Stated,
} from './test-support/scope.ts';

const server = startServer();
after(() => {
  server.stop();
});

const notPermitted = '42501';
const people = ['rcm_application', 'rcm_emergency'];
const functionsOfSessions = [
  'platform.session_end(uuid)',
  'platform.sessions_end_of(uuid)',
  'platform.sessions_of_self()',
];

const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;
const [firmA, firmB] = [uuid('0a'), uuid('0b')];
/** Two users of the first firm, and one of the second. */
const [me, colleague, elsewhere] = [uuid('c1'), uuid('c2'), uuid('d1')];
const nobody = uuid('ff');

const accounts = `
INSERT INTO identity.account (id, firm_id, kind, state) VALUES
  ('${me}', '${firmA}', 'firm_user', 'active'), ('${colleague}', '${firmA}', 'firm_user', 'active'),
  ('${elsewhere}', '${firmB}', 'firm_user', 'active');`;

/** The first file of this change: a database before it holds none of the files from here on. */
const firstFile = '20261229110000';

let database: string;
before(() => {
  database = server.createDatabase();
  server.sql(database, renderBootstrap(owners, logins));
  server.sql(database, migrationsSql);
  server.sql(database, openerSql);
  server.sql(
    database,
    `INSERT INTO identity.firm (id, state, restricted_administration, time_zone) VALUES
       ('${firmA}', 'active', false, 'America/New_York'), ('${firmB}', 'active', false, 'America/New_York');
     ${accounts}`,
  );
});

interface Wanted {
  account?: string;
  firm?: string;
  /** How long ago its last input and its sign-in were, as an interval. */
  idle?: string;
  old?: string;
  ended?: string | null;
  token?: string;
  more?: Record<string, string>;
}

const newToken = (): string => randomBytes(32).toString('base64url');

/** Adds a session as the superuser, for nothing of the product makes one yet, and gives its id. */
async function session(client: Client, wanted: Wanted = {}): Promise<string> {
  const { account = me, idle = '1 minute', old = '1 hour', ended = null } = wanted;
  const { firm = account === elsewhere ? firmB : firmA, token = newToken(), more = {} } = wanted;
  const names = Object.keys(more);
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO identity.session
       (firm_id, account_id, identifier_hash, started_at, last_activity_at, last_authenticated_at,
        state, ended_at, end_cause${names.map((name) => `, ${name}`).join('')})
     VALUES ($1, $2, $3, clock_timestamp() - $4::interval, clock_timestamp() - $5::interval,
             clock_timestamp() - $4::interval, CASE WHEN $6::text IS NULL THEN 'active' ELSE 'ended' END,
             CASE WHEN $6::text IS NULL THEN NULL ELSE '2027-01-04 10:00Z'::timestamptz END,
             $6${names.map((_name, at) => `, $${String(at + 7)}`).join('')})
     RETURNING id`,
    [
      firm,
      account,
      createHash('sha256').update(token).digest(),
      old,
      idle,
      ended,
      ...Object.values(more),
    ],
  );
  return rows[0]?.id ?? '';
}

const asSuperuser = <T>(work: (client: Client) => Promise<T>): Promise<T> =>
  connected(server.url(database), work);
const asPeople = <T>(work: (client: Client) => Promise<T>): Promise<T> =>
  connected(server.url(database, 'rcm_application'), work);

/** What stands of a session: its state, its cause and whether it has a time of its end. */
const standing = async (client: Client, id: string): Promise<string> => {
  const { rows } = await client.query<{ said: string }>(
    `SELECT concat_ws(' ', state, end_cause, CASE WHEN ended_at IS NOT NULL THEN 'at' END) AS said
       FROM identity.session WHERE id = $1`,
    [id],
  );
  return rows[0]?.said ?? 'gone';
};
/** Every session as it stands, to say that a refused call left all of them alone. */
const everything = async (client: Client): Promise<string> => {
  const { rows } = await client.query<{ said: string }>(
    `SELECT md5(string_agg(s::text, ',' ORDER BY s.id)) AS said FROM identity.session s`,
  );
  return rows[0]?.said ?? '';
};

/** One call in a transaction of its own, under the scope: its one value, or the code of its refusal. */
async function called(
  client: Client,
  stated: Stated | null,
  text: string,
  values: unknown[] = [],
): Promise<unknown> {
  await client.query('BEGIN READ WRITE');
  try {
    if (stated !== null) await client.query(opens(stated));
    const { rows } = await client.query<unknown[]>({ text, values, rowMode: 'array' });
    await client.query('COMMIT');
    return rows[0]?.[0];
  } catch (error) {
    await client.query('ROLLBACK');
    return (error as DatabaseError).code;
  }
}
const ofMe: Stated = { firm: firmA, account: me };
const end = (
  client: Client,
  which: string | null,
  stated: Stated | null = ofMe,
): Promise<unknown> => called(client, stated, 'SELECT platform.session_end($1)', [which]);
const endOf = (
  client: Client,
  account: string | null,
  stated: Stated | null = ofMe,
): Promise<unknown> => called(client, stated, 'SELECT platform.sessions_end_of($1)', [account]);

async function listed(client: Client, stated: Stated = ofMe): Promise<Record<string, unknown>[]> {
  return inTransaction(client, async () => {
    await client.query(opens(stated));
    const { rows } = await client.query<Record<string, unknown>>(
      'SELECT * FROM platform.sessions_of_self()',
    );
    return rows;
  });
}
/** One call under the scope that the token opens, committed: its `said`, or that it opened none. */
async function inOwn(
  login: Client,
  token: string,
  text: string,
  values: unknown[],
): Promise<unknown> {
  await login.query('BEGIN');
  const { rowCount } = await login.query('SELECT FROM platform.scope_begin($1)', [token]);
  const { rows } =
    rowCount === 1 ? await login.query<{ said: unknown }>(text, values) : { rows: [] };
  await login.query('COMMIT');
  return rowCount === 1 ? rows[0]?.said : 'not opened';
}
const forget = (client: Client): Promise<unknown> => client.query('DELETE FROM identity.session');

test('session columns: a session that had ended gets the word for it, and an active one nothing [FR-P1-023, LD-211]', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'before-'));
  try {
    const isBefore = (file: string): boolean => file < firstFile;
    for (const file of readdirSync(migrationsFolder).filter(isBefore)) {
      cpSync(join(migrationsFolder, file), join(folder, file));
    }
    const exceptions = JSON.parse(
      readFileSync(join(migrationsFolder, 'exceptions.json'), 'utf8'),
    ) as { file: string }[];
    writeFileSync(
      join(folder, 'exceptions.json'),
      JSON.stringify(exceptions.filter(({ file }) => isBefore(file))),
    );
    const earlier = server.createDatabase();
    server.sql(earlier, renderBootstrap(owners, logins));
    const url = server.url(earlier, 'rcm_migration');
    await migrate({ url, folder });
    server.sql(
      earlier,
      `INSERT INTO identity.firm (id, state, restricted_administration, time_zone) VALUES
         ('${firmA}', 'active', false, 'America/New_York'), ('${firmB}', 'active', false, 'America/New_York');
       ${accounts}
       INSERT INTO identity.session (id, firm_id, account_id, identifier_hash, started_at,
                                     last_activity_at, last_authenticated_at, state, ended_at)
       VALUES ('${uuid('e1')}', '${firmA}', '${me}', decode('${'01'.repeat(32)}', 'hex'),
               '2027-01-04 10:00Z', '2027-01-04 10:05Z', '2027-01-04 10:00Z', 'active', NULL),
              ('${uuid('e2')}', '${firmA}', '${me}', decode('${'02'.repeat(32)}', 'hex'),
               '2027-01-04 11:00Z', '2027-01-04 11:05Z', '2027-01-04 11:00Z', 'ended', '2027-01-04 11:06Z'),
              ('${uuid('e3')}', '${firmB}', '${elsewhere}', decode('${'03'.repeat(32)}', 'hex'),
               '2027-01-04 12:00Z', '2027-01-04 12:05Z', '2027-01-04 12:00Z', 'ended', '2027-01-04 12:06Z');`,
    );
    await migrate({ url, folder: migrationsFolder });
    assert.equal(
      server.sql(
        earlier,
        `SELECT right(id::text, 2), state, ended_at IS NOT NULL, coalesce(end_cause, '-'),
                num_nulls(sign_in_method, source_address, device_type, device_hash, approximate_location)
           FROM identity.session ORDER BY id`,
      ),
      'e1|active|f|-|5\ne2|ended|t|before_causes|5\ne3|ended|t|before_causes|5',
    );
    // No default of any new column is left, so nothing is said that nobody stated.
    assert.equal(
      server.sql(
        earlier,
        `SELECT string_agg(column_name || ' ' || data_type || ' ' || is_nullable || ' ' || coalesce(column_default, '-'), ', '
                  ORDER BY column_name)
           FROM information_schema.columns
          WHERE table_schema = 'identity' AND table_name = 'session'
            AND column_name IN ('sign_in_method', 'source_address', 'device_type', 'device_hash',
                                'approximate_location', 'end_cause')`,
      ),
      [
        'approximate_location text YES -',
        'device_hash bytea YES -',
        'device_type text YES -',
        'end_cause text YES -',
        'sign_in_method text YES -',
        'source_address inet YES -',
      ].join(', '),
    );
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('session columns: a cause stands with an end and with nothing else, and each word is of its list [FR-P1-023, LD-211]', async () => {
  const words = {
    end_cause: [
      'signed_out',
      'ended_by_self',
      'ended_by_administrator',
      'idle_limit',
      'absolute_limit',
      'credential_change',
      'account_suspended',
      'account_deactivated',
      'operator_end',
      'before_causes',
      'signed_in_again',
    ],
    sign_in_method: ['passkey', 'password_and_factor', 'recovery'],
    device_type: ['desktop', 'phone', 'tablet', 'unknown'],
  };
  await asSuperuser(async (client) => {
    await inTransaction(client, async () => {
      const active = await session(client);
      const done = await session(client, { ended: 'signed_out' });
      const set = async (id: string, change: string): Promise<string> => {
        await client.query('SAVEPOINT one');
        try {
          await client.query(`UPDATE identity.session SET ${change} WHERE id = '${id}'`);
          return 'taken';
        } catch (error) {
          return `${(error as DatabaseError).code ?? ''} ${(error as DatabaseError).constraint ?? ''}`;
        } finally {
          await client.query('ROLLBACK TO one');
        }
      };
      const unpaired = '23514 session_cause_of_its_end';
      assert.equal(await set(done, 'end_cause = NULL'), unpaired);
      assert.equal(await set(active, "end_cause = 'signed_out'"), unpaired);
      assert.equal(await set(active, "state = 'ended', ended_at = now()"), unpaired);
      assert.equal(
        await set(active, "state = 'ended', ended_at = now(), end_cause = 'signed_out'"),
        'taken',
      );
      for (const word of words.end_cause) {
        assert.equal(await set(done, `end_cause = '${word}'`), 'taken', word);
      }
      for (const column of ['sign_in_method', 'device_type'] as const) {
        for (const word of words[column]) {
          assert.equal(await set(active, `${column} = '${word}'`), 'taken', word);
        }
      }
      for (const column of ['end_cause', 'sign_in_method', 'device_type'] as const) {
        for (const word of ['', 'other', 'Passkey', ' unknown', 'sign_out', 'SIGNED_OUT']) {
          assert.equal(
            await set(done, `${column} = '${word}'`),
            `23514 session_${column}`,
            `${column} ${word}`,
          );
        }
      }
      for (const [bytes, said] of [
        [0, '23514 session_device_hash'],
        [31, '23514 session_device_hash'],
        [32, 'taken'],
        [33, '23514 session_device_hash'],
      ] as const) {
        const hash = `device_hash = decode('${'ab'.repeat(bytes)}', 'hex')`;
        assert.equal(await set(active, hash), said, String(bytes));
      }
      for (const [length, said] of [
        [120, 'taken'],
        [121, '23514 session_approximate_location'],
      ] as const) {
        // Signs of two bytes: the limit is of characters.
        const place = `approximate_location = '${'\u00e9'.repeat(length)}'`;
        assert.equal(await set(active, place), said, String(length));
      }
    });
  });
});

test('session rights: two logins run the three functions, no login reaches the table, and the owner has its columns alone [SR-P2-020, ADR-004]', async () => {
  const held = server.sql(
    database,
    `SELECT string_agg(p.oid::regprocedure::text || ' ' || pg_get_userbyid(p.proowner) || ' ' || p.prosecdef
              || ' ' || p.provolatile::text || ' ' || array_to_string(p.proconfig, ',') || ' '
              || (SELECT coalesce(string_agg(a.grantee::regrole::text, ',' ORDER BY a.grantee::regrole::text)
                    FILTER (WHERE a.grantee <> p.proowner), '-') FROM aclexplode(p.proacl) a),
              E'\\n' ORDER BY p.oid::regprocedure::text)
       FROM pg_proc p WHERE pg_get_userbyid(p.proowner) = 'rcm_owner_session'`,
  );
  const path = 'search_path=pg_catalog, pg_temp';
  const door = `true v ${path} rcm_application,rcm_emergency`;
  assert.deepEqual(held.split('\n'), [
    // For the owner of the functions of a sign-in: see `session-open.test.ts`.
    `platform.passkey_hold(uuid) rcm_owner_session true v ${path} rcm_owner_scope`,
    `platform.session_add(uuid,bigint,boolean,bytea,uuid,inet,text) rcm_owner_session true v ${path} rcm_owner_scope`,
    // For the resolver’s owner alone: see `session-resolve.test.ts`.
    `platform.session_end_at_limit(uuid) rcm_owner_session true v ${path} rcm_owner_scope`,
    `platform.session_end(uuid) rcm_owner_session ${door}`,
    `platform.session_scope_checked() rcm_owner_session false s ${path} -`,
    `platform.sessions_end_of(uuid) rcm_owner_session ${door}`,
    `platform.sessions_of_self() rcm_owner_session true s ${path} rcm_application,rcm_emergency`,
  ]);
  assert.equal(
    server.sql(
      database,
      `SELECT string_agg(privilege_type || ' ' || columns, E'\\n' ORDER BY privilege_type) FROM (
         SELECT privilege_type, string_agg(column_name, ',' ORDER BY column_name) AS columns
           FROM information_schema.column_privileges
          WHERE table_schema = 'identity' AND table_name = 'session' AND grantee = 'rcm_owner_session'
          GROUP BY privilege_type) t`,
    ),
    [
      // It adds a session, and reads neither hash of one.
      'INSERT account_id,approximate_location,device_hash,device_type,end_cause,ended_at,firm_id,id,identifier_hash,last_activity_at,last_authenticated_at,sign_in_method,source_address,started_at,state',
      'SELECT account_id,approximate_location,device_type,firm_id,id,last_activity_at,last_authenticated_at,sign_in_method,started_at,state',
      'UPDATE end_cause,ended_at,state',
    ].join('\n'),
  );
  // Of a firm it reads its idle limit alone.
  assert.equal(
    server.sql(
      database,
      `SELECT string_agg(privilege_type || ' ' || column_name, ',' ORDER BY privilege_type, column_name)
         FROM information_schema.column_privileges
        WHERE table_schema = 'identity' AND table_name = 'firm' AND grantee = 'rcm_owner_session'`,
    ),
    'SELECT id,SELECT idle_limit_minutes',
  );
  // Of an account it reads whose it is, and that is all: it has nothing of any other table.
  assert.equal(
    server.sql(
      database,
      `SELECT string_agg(privilege_type || ' ' || column_name, ',' ORDER BY privilege_type, column_name)
         FROM information_schema.column_privileges
        WHERE table_schema = 'identity' AND table_name = 'account' AND grantee = 'rcm_owner_session'`,
    ),
    'SELECT firm_id,SELECT id',
  );
  assert.equal(
    server.sql(
      database,
      `SELECT string_agg(DISTINCT table_schema || '.' || table_name, ',')
         FROM information_schema.column_privileges WHERE grantee = 'rcm_owner_session'`,
    ),
    'identity.account,identity.firm,identity.passkey,identity.session',
  );

  for (const { name } of logins) {
    for (const one of functionsOfSessions) {
      assert.equal(
        server.sql(database, `SELECT has_function_privilege('${name}', '${one}', 'EXECUTE')`),
        people.includes(name) ? 't' : 'f',
        `${name}: ${one}`,
      );
    }
    await connected(server.url(database, name), (client) =>
      inTransaction(client, async () => {
        for (const statement of [
          'SELECT FROM identity.session',
          'SELECT id FROM identity.session',
          'SELECT end_cause FROM identity.session',
          `UPDATE identity.session SET state = 'ended', ended_at = now(), end_cause = 'signed_out'`,
          'DELETE FROM identity.session',
          'SELECT platform.session_limit(now(), now(), 15::smallint, now())',
          'SELECT platform.session_scope_checked()',
        ]) {
          assert.equal(await attempt(client, statement), notPermitted, `${name}: ${statement}`);
        }
      }),
    );
  }
});

test('session rights: under the scope of a firm the owner updates no session of another and no other column [FR-P2-001, ADR-002, ADR-004]', async () => {
  await asSuperuser(async (client) => {
    await forget(client);
    const [mine, theirs] = [await session(client), await session(client, { account: elsewhere })];
    // A function of the owner that asks for nothing: what is left is the wall of the table.
    await client.query(
      `SET ROLE rcm_owner_session;
       CREATE FUNCTION platform.careless_for_test(which uuid) RETURNS integer
         LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
       DECLARE reached integer;
       BEGIN
         UPDATE identity.session SET state = 'ended', ended_at = now(), end_cause = 'operator_end' WHERE id = which;
         GET DIAGNOSTICS reached = ROW_COUNT;
         RETURN reached;
       END $$;
       CREATE FUNCTION platform.moving_for_test(which uuid) RETURNS void
         LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
       BEGIN UPDATE identity.session SET last_activity_at = now() WHERE id = which; END $$;
       GRANT EXECUTE ON FUNCTION platform.careless_for_test(uuid), platform.moving_for_test(uuid) TO rcm_application;
       RESET ROLE;`,
    );
    try {
      const careless = 'SELECT platform.careless_for_test($1)';
      await asPeople(async (login) => {
        assert.equal(await called(login, ofMe, careless, [theirs]), 0);
        assert.equal(await called(login, { firm: firmB, account: elsewhere }, careless, [mine]), 0);
        assert.equal(await called(login, null, careless, [mine]), 0);
        assert.equal(
          await called(login, ofMe, 'SELECT platform.moving_for_test($1)', [mine]),
          notPermitted,
        );
        assert.deepEqual(
          [await standing(client, mine), await standing(client, theirs)],
          ['active', 'active'],
        );
        assert.equal(await called(login, ofMe, careless, [mine]), 1);
      });
      assert.equal(await standing(client, mine), 'ended operator_end at');
      await inTransaction(client, async () => {
        await client.query('SET LOCAL ROLE rcm_owner_session');
        for (const statement of [
          `UPDATE identity.session SET account_id = '${colleague}'`,
          `UPDATE identity.session SET firm_id = '${firmB}'`,
          `UPDATE identity.session SET identifier_hash = decode('00', 'hex')`,
          'SELECT identifier_hash FROM identity.session',
          'SELECT source_address FROM identity.session',
          'SELECT device_hash FROM identity.session',
          'DELETE FROM identity.session',
        ]) {
          assert.equal(await attempt(client, statement), notPermitted, statement);
        }
      });
    } finally {
      await client.query(
        `DROP FUNCTION platform.careless_for_test(uuid); DROP FUNCTION platform.moving_for_test(uuid);`,
      );
    }
  });
});

test('session rights: of the firms the owner sees that of the scope, and its limit alone [FR-P2-001, ADR-002, LD-214]', async () => {
  await asSuperuser(async (client) => {
    await client.query(
      `SET ROLE rcm_owner_session;
       CREATE FUNCTION platform.firms_for_test() RETURNS uuid[]
         LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
         AS $$ BEGIN RETURN (SELECT coalesce(array_agg(f.id ORDER BY f.id), '{}') FROM identity.firm f); END $$;
       GRANT EXECUTE ON FUNCTION platform.firms_for_test() TO rcm_application;
       RESET ROLE;`,
    );
    try {
      const seen = 'SELECT platform.firms_for_test()';
      await asPeople(async (login) => {
        assert.deepEqual(await called(login, ofMe, seen), [firmA]);
        assert.deepEqual(await called(login, { firm: firmB, account: elsewhere }, seen), [firmB]);
        assert.deepEqual(await called(login, null, seen), []);
      });
      await inTransaction(client, async () => {
        await client.query('SET LOCAL ROLE rcm_owner_session');
        for (const statement of [
          'SELECT state FROM identity.firm',
          'UPDATE identity.firm SET idle_limit_minutes = 30',
          'DELETE FROM identity.firm',
        ]) {
          assert.equal(await attempt(client, statement), notPermitted, statement);
        }
      });
    } finally {
      await client.query('DROP FUNCTION platform.firms_for_test()');
    }
  });
});

test('session rights: of the accounts the owner sees those of the firm of the scope, and no other column [FR-P2-001, ADR-002]', async () => {
  await asSuperuser(async (client) => {
    await client.query(
      `SET ROLE rcm_owner_session;
       CREATE FUNCTION platform.accounts_for_test() RETURNS uuid[]
         LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
         AS $$ BEGIN RETURN (SELECT coalesce(array_agg(a.id ORDER BY a.id), '{}') FROM identity.account a); END $$;
       GRANT EXECUTE ON FUNCTION platform.accounts_for_test() TO rcm_application;
       RESET ROLE;`,
    );
    try {
      const seen = 'SELECT platform.accounts_for_test()';
      await asPeople(async (login) => {
        assert.deepEqual(await called(login, ofMe, seen), [me, colleague]);
        assert.deepEqual(await called(login, { firm: firmB, account: elsewhere }, seen), [
          elsewhere,
        ]);
        assert.deepEqual(await called(login, null, seen), []);
      });
      await inTransaction(client, async () => {
        await client.query('SET LOCAL ROLE rcm_owner_session');
        for (const statement of [
          'SELECT kind FROM identity.account',
          'SELECT state FROM identity.account',
          `UPDATE identity.account SET state = 'active'`,
          'DELETE FROM identity.account',
        ]) {
          assert.equal(await attempt(client, statement), notPermitted, statement);
        }
      });
    } finally {
      await client.query('DROP FUNCTION platform.accounts_for_test()');
    }
  });
});

test('session rights: without the wall of the table the functions themselves keep to the firm of the scope [FR-P2-001, ADR-002]', async () => {
  await asSuperuser(async (client) => {
    await forget(client);
    const mine = await session(client);
    await session(client, { account: elsewhere });
    const before = await everything(client);
    const { rows: walls } = await client.query<{ wall: string; stood: string }>(
      `SELECT format('ALTER POLICY %I ON %I.%I USING ', policyname, schemaname, tablename) AS wall, qual AS stood
         FROM pg_policies WHERE (policyname, tablename) IN
              (('rcm_owner_session_update', 'session'), ('rcm_owner_session_select', 'account'),
               ('rcm_owner_session_select', 'firm'))`,
    );
    assert.equal(walls.length, 3);
    for (const { wall } of walls) await client.query(`${wall}(true)`);
    try {
      await asPeople(async (login) => {
        const abroad: Stated = { firm: firmB, account: me };
        assert.equal(await end(login, mine, abroad), 'not_found');
        assert.equal(await endOf(login, me, abroad), null);
        assert.equal(await endOf(login, elsewhere), null);
      });
    } finally {
      // As they stood, whatever that was.
      for (const { wall, stood } of walls) await client.query(`${wall}(${stood})`);
    }
    assert.equal(await everything(client), before);
  });
});

test('session rights: the scope is asked once a statement and never once a row [ADR-002, NF-P1-02]', async () => {
  await asSuperuser(async (client) => {
    /** How often a call asked who the scope is of, with so many sessions there. */
    const askedBy = async (count: number, call: string): Promise<Record<string, number>> => {
      await forget(client);
      for (let at = 0; at < count; at += 1) await session(client);
      // A connection of its own: what the view counts is of a connection, not of a call.
      return await connected(server.url(database), (own) =>
        inTransaction(own, async () => {
          await own.query("SET LOCAL track_functions = 'all'");
          // Every row is looked at: a search by an index would hide what is asked of each.
          for (const way of ['indexscan', 'indexonlyscan', 'bitmapscan']) {
            await own.query(`SET LOCAL enable_${way} = off`);
          }
          await own.query(opens(ofMe));
          await own.query('SET LOCAL ROLE rcm_application');
          await own.query(call);
          await own.query('RESET ROLE');
          const { rows } = await own.query<{ name: string; calls: number }>(
            `SELECT funcname AS name, calls::integer FROM pg_stat_xact_user_functions
              WHERE funcname IN ('scope_firm', 'scope_account', 'scope_session') ORDER BY 1`,
          );
          return Object.fromEntries(rows.map(({ name, calls }) => [name, calls]));
        }),
      );
    };
    for (const call of [
      'SELECT * FROM platform.sessions_of_self()',
      `SELECT platform.sessions_end_of('${me}')`,
    ]) {
      const few = await askedBy(1, call);
      assert.ok((few.scope_firm ?? 0) > 0, call);
      assert.deepEqual(await askedBy(40, call), few, call);
    }
    // And what the policies of the owner add of themselves, where nothing else asks.
    await inTransaction(client, async () => {
      await client.query(opens(ofMe));
      await client.query('SET LOCAL ROLE rcm_owner_session');
      for (const statement of [
        'SELECT id FROM identity.account',
        `UPDATE identity.session SET state = 'ended', ended_at = now(), end_cause = 'signed_out'`,
      ]) {
        const { rows } = await client.query<{ 'QUERY PLAN': unknown }>(
          `EXPLAIN (ANALYZE, VERBOSE, FORMAT JSON) ${statement}`,
        );
        const plan = JSON.stringify(rows);
        const conditions = [...plan.matchAll(/"(?:[A-Za-z]+ )*(?:Cond|Filter)":"([^"]*)"/g)];
        assert.ok(
          conditions.some(([, text]) => text?.includes('firm_id = ')),
          plan,
        );
        for (const [, text] of conditions) assert.doesNotMatch(text ?? '', /scope_/, statement);
        assert.match(
          plan,
          /"Parent Relationship":"InitPlan"[^{}]*"Actual Loops":1[^{}]*scope_firm/,
        );
      }
    });
  });
});

test('session list: it gives the active sessions of the person in the firm of the scope, the newest activity first [FR-P1-023]', async () => {
  await asSuperuser(async (client) => {
    await forget(client);
    const said = { sign_in_method: 'passkey', device_type: 'phone', approximate_location: 'Ohio' };
    const older = await session(client, { idle: '10 minutes', old: '11 hours' });
    const newest = await session(client, { idle: '1 minute', more: said });
    const middle = await session(client, { idle: '5 minutes' });
    await session(client, { account: colleague });
    const other = await session(client, { account: elsewhere });
    await session(client, { ended: 'signed_out' });
    await session(client, { idle: '16 minutes' });
    await session(client, { old: '12 hours 1 minute' });
    // Its last input has not come yet: the opener opens no such session.
    await session(client, { idle: '-2 minutes' });
    await asPeople(async (login) => {
      const rows = await listed(login);
      assert.deepEqual(
        rows.map(({ id }) => id),
        [newest, middle, older],
      );
      const [first, second] = rows;
      assert.deepEqual(Object.keys(first ?? {}), [
        'id',
        'started_at',
        'last_activity_at',
        'last_authenticated_at',
        'sign_in_method',
        'device_type',
        'approximate_location',
        'of_this_request',
      ]);
      assert.deepEqual(
        [first?.sign_in_method, first?.device_type, first?.approximate_location],
        ['passkey', 'phone', 'Ohio'],
      );
      assert.deepEqual(
        [second?.sign_in_method, second?.device_type, second?.approximate_location],
        [null, null, null],
      );
      const { rows: kept } = await client.query<Record<string, unknown>>(
        `SELECT started_at, last_activity_at, last_authenticated_at FROM identity.session WHERE id = '${newest}'`,
      );
      assert.deepEqual(
        {
          started_at: first?.started_at,
          last_activity_at: first?.last_activity_at,
          last_authenticated_at: first?.last_authenticated_at,
        },
        kept[0],
      );
      const theirs = await listed(login, { firm: firmB, account: elsewhere });
      assert.deepEqual(
        theirs.map(({ id }) => id),
        [other],
      );
      // The account of one firm under the scope of the other has none.
      assert.deepEqual(await listed(login, { firm: firmB, account: me }), []);
    });
  });
});

test('session list: of 51 it gives the 50 that were used last, and an end reaches all of them [FR-P1-023, FR-P1-151]', async () => {
  await asSuperuser(async (client) => {
    await forget(client);
    const ids: string[] = [];
    for (let at = 0; at < 51; at += 1) {
      ids.push(await session(client, { idle: `${String(at * 10)} seconds` }));
    }
    await asPeople(async (login) => {
      assert.deepEqual(
        (await listed(login)).map(({ id }) => id),
        ids.slice(0, 50),
      );
      assert.equal(await endOf(login, me), 51);
      assert.deepEqual(await listed(login), []);
    });
  });
});

test('session limits: the opener, the list and the end change together at each limit [FR-P1-021, ADR-004]', async () => {
  /** An interval ago, and which limit had passed by then. Ten seconds are for a slow machine. */
  const cases: [idle: string, old: string, passed: string | null][] = [
    ['14 minutes 50 seconds', '1 hour', null],
    ['15 minutes 10 seconds', '1 hour', 'idle_limit'],
    ['1 minute', '11 hours 59 minutes 50 seconds', null],
    ['1 minute', '12 hours 10 seconds', 'absolute_limit'],
    // Both have passed: the cause is the one that came first.
    ['15 minutes 10 seconds', '12 hours 10 minutes', 'absolute_limit'],
    ['20 minutes', '12 hours 4 minutes', 'idle_limit'],
    ['16 minutes', '12 hours 2 minutes', 'absolute_limit'],
  ];
  await asSuperuser(async (client) => {
    await asPeople(async (login) => {
      for (const [idle, old, passed] of cases) {
        await forget(client);
        const token = newToken();
        const id = await session(client, { idle, old, token });
        const opened = await inTransaction(
          login,
          async () =>
            (
              await login.query<{ session_id: string }>(
                'SELECT session_id FROM platform.scope_begin($1)',
                [token],
              )
            ).rows,
        );
        const inList = (await listed(login)).map((row) => row.id);
        const answer = await end(login, id);
        const said = `${idle}, ${old}`;
        assert.deepEqual(opened, passed === null ? [{ session_id: id }] : [], said);
        assert.deepEqual(inList, passed === null ? [id] : [], said);
        assert.equal(answer, passed === null ? 'ended' : 'already', said);
        assert.equal(await standing(client, id), `ended ${passed ?? 'ended_by_self'} at`, said);
      }
    });
  });
});

/** What the opener, the list and the end say of one session of the person that is there. */
async function threeSay(login: Client, token: string, id: string): Promise<unknown[]> {
  const { rows } = await login.query<{ id: string }>(
    'SELECT session_id AS id FROM platform.scope_begin($1)',
    [token],
  );
  const inList = await listed(login);
  return [rows.length, inList.filter((row) => row.id === id).length, await end(login, id)];
}
const limited = (firm: string, minutes: number): Promise<unknown> =>
  asSuperuser((client) =>
    client.query('UPDATE identity.firm SET idle_limit_minutes = $2 WHERE id = $1', [firm, minutes]),
  );

test('session limits: the idle limit is the firm’s own, for the opener, the list and the end alike [FR-P1-021, ADR-004, LD-214]', async (t) => {
  t.after(() => limited(firmA, 15));
  await asSuperuser(async (client) => {
    await asPeople(async (login) => {
      for (const minutes of [5, 15, 30]) {
        await limited(firmA, minutes);
        for (const [idle, passed] of [
          [`${String(minutes - 1)} minutes 50 seconds`, false],
          [`${String(minutes)} minutes 10 seconds`, true],
        ] as const) {
          await forget(client);
          const token = newToken();
          const id = await session(client, { idle, old: '1 hour', token });
          assert.deepEqual(
            await threeSay(login, token, id),
            passed ? [0, 0, 'already'] : [1, 1, 'ended'],
            idle,
          );
          const cause = passed ? 'idle_limit' : 'ended_by_self';
          assert.equal(await standing(client, id), `ended ${cause} at`, idle);
        }
        // The absolute limit is of the platform, whatever the firm's idle limit is.
        for (const [old, opens] of [
          ['11 hours 59 minutes 50 seconds', 1],
          ['12 hours 10 seconds', 0],
        ] as const) {
          await forget(client);
          const token = newToken();
          const id = await session(client, { idle: '1 minute', old, token });
          assert.equal((await threeSay(login, token, id))[0], opens, `${String(minutes)}: ${old}`);
        }
      }
    });
  });
});

test('session limits: two firms follow each its own, and a changed limit holds from the next request [FR-P1-021, FR-P2-001, LD-214]', async (t) => {
  t.after(async () => {
    await limited(firmA, 15);
    await limited(firmB, 15);
  });
  await asSuperuser(async (client) => {
    await forget(client);
    const [here, there] = [newToken(), newToken()];
    const mine = await session(client, { idle: '10 minutes', token: here });
    const theirs = await session(client, {
      account: elsewhere,
      idle: '10 minutes',
      token: there,
    });
    const abroad: Stated = { firm: firmB, account: elsewhere };
    await asPeople(async (login) => {
      const served = async (): Promise<unknown[]> => {
        const told: unknown[] = [];
        for (const [token, stated] of [
          [here, ofMe],
          [there, abroad],
        ] as const) {
          const { rows } = await login.query('SELECT FROM platform.scope_begin($1)', [token]);
          told.push(rows.length, (await listed(login, stated)).length);
        }
        return told;
      };
      assert.deepEqual(await served(), [1, 1, 1, 1], '15 minutes for both');
      await limited(firmA, 5);
      await limited(firmB, 30);
      assert.deepEqual(await served(), [0, 0, 1, 1], 'lowered here and raised there');
      await limited(firmA, 30);
      await limited(firmB, 5);
      assert.deepEqual(await served(), [1, 1, 0, 0], 'the other way round');
      assert.equal(await end(login, theirs, abroad), 'already');
      await limited(firmB, 30);
      assert.deepEqual(await served(), [1, 1, 0, 0], 'what was ended meanwhile stays ended');
      assert.equal(await end(login, mine), 'ended');
    });
    assert.equal(await standing(client, theirs), 'ended idle_limit at');
    assert.equal(await standing(client, mine), 'ended ended_by_self at');
  });
});

test('session limits: a firm has 15 minutes unless it says from 5 to 30, and no login changes it [FR-P1-021, SR-P2-020, LD-214]', async () => {
  await asSuperuser((client) =>
    inTransaction(client, async () => {
      const { rows } = await client.query<{ minutes: number }>(
        `INSERT INTO identity.firm (state, restricted_administration, time_zone)
         VALUES ('active', false, 'America/New_York') RETURNING idle_limit_minutes AS minutes`,
      );
      assert.deepEqual(rows, [{ minutes: 15 }]);
      for (const [minutes, said] of [
        ['4', '23514'],
        ['5', 1],
        ['30', 1],
        ['31', '23514'],
        ['0', '23514'],
        ['-15', '23514'],
        ['NULL', '23502'],
      ] as const) {
        const set = `UPDATE identity.firm SET idle_limit_minutes = ${minutes} WHERE id = '${firmA}'`;
        assert.equal(await attempt(client, set), said, minutes);
      }
    }),
  );
  assert.equal(
    server.sql(
      database,
      `SELECT string_agg(r.rolname || ' ' || held.may, ',' ORDER BY r.rolname COLLATE "C", held.may)
         FROM pg_roles r, unnest(ARRAY['INSERT', 'SELECT', 'UPDATE']) AS held (may)
        WHERE r.rolname LIKE 'rcm%' AND r.rolname <> 'rcm_owner_tables'
          AND has_column_privilege(r.rolname, 'identity.firm', 'idle_limit_minutes', held.may)`,
    ),
    'rcm_application SELECT,rcm_owner_scope SELECT,rcm_owner_session SELECT',
  );
});

test('session limits: one function holds them, and the opener, the resolver, the list and the ends ask it [FR-P1-021, LD-214, LD-216]', () => {
  const bodies = (condition: string): string =>
    server.sql(
      database,
      `SELECT coalesce(string_agg(name, ' ' ORDER BY name), '') FROM (
         SELECT p.oid::regprocedure::text AS name, pg_get_functiondef(p.oid) AS body FROM pg_proc p
          WHERE p.pronamespace::regnamespace::text NOT IN ('pg_catalog', 'information_schema') AND p.prokind = 'f'
       ) AS written WHERE ${condition}`,
    );
  const itself =
    'platform.session_limit(timestamp with time zone,timestamp with time zone,smallint,timestamp with time zone)';
  assert.equal(bodies(String.raw`body ~* 'interval\s*''(15 minutes|12 hours)'''`), itself);
  // In whatever words: nothing else counts from the times that a limit is counted from.
  assert.equal(bodies(String.raw`body ~* '(last_activity_at|started_at)\s*[-+]'`), itself);
  assert.equal(
    bodies(`body LIKE '%platform.session_limit(%' AND name <> '${itself}'`),
    [
      'platform.scope_begin(text) platform.session_end_at_limit(uuid) platform.session_end(uuid)',
      'platform.session_resolve(text,text,boolean) platform.sessions_of_self()',
    ].join(' '),
  );
  // And whoever asks it holds no length of time beside it but the minute for a clock that was set
  // back: a limit kept a second time, in whatever unit, needs another.
  const lengths = (body: string): string[] =>
    [
      ...body.matchAll(
        /interval\s*'[^']*'|'[^']*'\s*::\s*interval|\bas\s+interval\b|make_interval\s*\(/gi,
      ),
    ].map(([found]) => found);
  const minute = "interval '1 minute'";
  for (const [asker, held] of [
    ['platform.scope_begin(text)', [minute]],
    ['platform.session_end(uuid)', []],
    ['platform.sessions_of_self()', [minute]],
  ] as const) {
    const body = server.sql(database, `SELECT pg_get_functiondef('${asker}'::regprocedure)`);
    assert.deepEqual(lengths(body), held, asker);
  }
  // One of its values missing is no time without a limit.
  for (const given of [
    'NULL, now(), 15::smallint, now()',
    'now(), NULL, 15::smallint, now()',
    'now(), now(), NULL, now()',
    'now(), now(), 15::smallint, NULL',
  ]) {
    assert.equal(
      server.sql(database, `SELECT platform.session_limit(${given}) IS NOT NULL`),
      't',
      given,
    );
  }
});

test('session limits: at the very moment of a limit it has passed, and of two at one moment the idle one is told [FR-P1-021]', () => {
  const day = (time: string): string => `'2027-01-04 ${time}Z'::timestamptz`;
  const cases: [start: string, last: string, moment: string, passed: string][] = [
    ['10:00:00', '10:30:00', '10:44:59.999999', '-'],
    ['10:00:00', '10:30:00', '10:45:00', 'idle_limit'],
    ['01:00:00', '12:50:00', '12:59:59.999999', '-'],
    ['01:00:00', '12:50:00', '13:00:00', 'absolute_limit'],
    // Both come at 13:00.
    ['01:00:00', '12:45:00', '12:59:59.999999', '-'],
    ['01:00:00', '12:45:00', '13:00:00', 'idle_limit'],
    ['01:00:00', '12:45:00', '14:00:00', 'idle_limit'],
  ];
  for (const [start, last, moment, passed] of cases) {
    assert.equal(
      server.sql(
        database,
        `SELECT coalesce(platform.session_limit(${day(start)}, ${day(last)}, 15::smallint, ${day(moment)}), '-')`,
      ),
      passed,
      `${start}, ${last}, ${moment}`,
    );
  }
  // A second before each limit and at it, for each idle limit a firm may have.
  const at = '2027-01-04 20:00:00Z';
  for (const minutes of [5, 15, 30]) {
    for (const [idle, old, passed] of [
      [`${String(minutes)} minutes`, '1 hour', 'idle_limit'],
      ['1 minute', '12 hours', 'absolute_limit'],
    ] as const) {
      for (const [before, said] of [
        ['1 second', '-'],
        ['0 seconds', passed],
      ] as const) {
        assert.equal(
          server.sql(
            database,
            `SELECT coalesce(platform.session_limit(
               '${at}'::timestamptz - interval '${old}', '${at}'::timestamptz - interval '${idle}',
               ${String(minutes)}::smallint, '${at}'::timestamptz - interval '${before}'), '-')`,
          ),
          said,
          `${String(minutes)}: ${idle}, ${old}, ${before} before`,
        );
      }
    }
  }
});

test('sessions end: the rows are locked in the order of their id [ADR-055]', () => {
  const body = server.sql(
    database,
    "SELECT prosrc FROM pg_proc WHERE oid = 'platform.sessions_end_of(uuid)'::regprocedure",
  );
  assert.match(body, /ORDER BY s\.id\s+FOR NO KEY UPDATE/);
  assert.equal(body.match(/FOR NO KEY UPDATE/g)?.length, 1);
});

test('session end: a session of one’s own ends once, with its cause and the time of the transaction [FR-P1-023, FR-P1-024]', async () => {
  await asSuperuser(async (client) => {
    await forget(client);
    const [one, two, kept] = [await session(client), await session(client), await session(client)];
    await asPeople(async (login) => {
      assert.equal(await end(login, one, { ...ofMe, session: one }), 'ended');
      assert.equal(await standing(client, one), 'ended signed_out at');
      const first = await everything(client);
      assert.equal(await end(login, one), 'already');
      assert.equal(await everything(client), first, 'the first end stands as it was');
      await login.query('BEGIN');
      await login.query(opens(ofMe));
      await login.query('SELECT platform.session_end($1)', [two]);
      const { rows } = await login.query<{ at: string }>(
        'SELECT transaction_timestamp()::text AS at',
      );
      await login.query('COMMIT');
      const { rows: ends } = await client.query<{ at: string }>(
        `SELECT ended_at::text AS at FROM identity.session WHERE id = '${two}'`,
      );
      assert.deepEqual(ends, rows);
      assert.equal(await standing(client, two), 'ended ended_by_self at');
      assert.equal(await standing(client, kept), 'active');
      // A session that ended before its limits passed is not ended a second time by them.
      const old = await session(client, { idle: '2 hours', old: '3 hours', ended: 'operator_end' });
      assert.equal(await end(login, old), 'already');
      assert.equal(await standing(client, old), 'ended operator_end at');
    });
  });
});

test('session end: one of another person, of another firm and of nobody are told alike, and stay [FR-P1-023, FR-P2-001]', async () => {
  await asSuperuser(async (client) => {
    await forget(client);
    const theirs = await session(client, { account: colleague });
    const abroad = await session(client, { account: elsewhere });
    const late = await session(client, { account: colleague, idle: '1 hour', old: '2 hours' });
    const mine = await session(client);
    const before = await everything(client);
    await asPeople(async (login) => {
      for (const which of [theirs, abroad, late, nobody]) {
        assert.equal(await end(login, which), 'not_found', which);
      }
      // One's own under the scope of another firm, and that firm's own under it.
      assert.equal(
        await end(login, mine, { firm: firmB, account: me, session: mine }),
        'not_found',
      );
    });
    assert.equal(await everything(client), before);
  });
});

test('session end: no session and no user are refused, and nobody says a cause [FR-P1-023, LD-214]', async () => {
  await asSuperuser(async (client) => {
    await forget(client);
    await session(client);
    const before = await everything(client);
    await asPeople(async (login) => {
      assert.equal(await end(login, null), '22004');
      assert.equal(await endOf(login, null), '22004');
    });
    assert.equal(await everything(client), before);
  });
  assert.equal(
    server.sql(
      database,
      "SELECT string_agg(oid::regprocedure::text, ' ') FROM pg_proc WHERE proname = 'session_end'",
    ),
    'platform.session_end(uuid)',
  );
});

test('session end: the session of the scope is signed out and another is ended by its person, and no caller says which [FR-P1-023, FR-P1-024, LD-214]', async () => {
  await asSuperuser(async (client) => {
    await forget(client);
    const [one, two, three] = [newToken(), newToken(), newToken()];
    const mine = await session(client, { token: one });
    const other = await session(client, { token: two });
    const third = await session(client, { token: three });
    const late = await session(client, { idle: '20 minutes' });
    /** Under the real opener, and the id as it was sent. */
    const ends = (login: Client, token: string, which: string): Promise<unknown> =>
      inOwn(login, token, 'SELECT platform.session_end($1) AS said', [which]);
    await asPeople(async (login) => {
      assert.equal(await ends(login, one, other), 'ended');
      assert.equal(await standing(client, other), 'ended ended_by_self at');
      // Its limit had passed: that is the cause, whoever ends it.
      assert.equal(await ends(login, one, late), 'already');
      assert.equal(await standing(client, late), 'ended idle_limit at');
      assert.equal(await ends(login, one, mine.toUpperCase()), 'ended');
      assert.equal(await standing(client, mine), 'ended signed_out at');
      // What is ended opens nothing, so it is no scope's.
      assert.equal(await ends(login, one, third), 'not opened');
      assert.equal(await standing(client, third), 'active');
    });
  });
});

test('session end: of two sessions of a person each transaction has its own, and each ends the other’s [FR-P1-023, LD-214]', async () => {
  await asSuperuser(async (client) => {
    await forget(client);
    const [one, two] = [newToken(), newToken()];
    const [first, second] = [
      await session(client, { token: one }),
      await session(client, { token: two }),
    ];
    const own = 'SELECT platform.scope_session() AS said';
    const ends = 'SELECT platform.session_end($1) AS said';
    const said = async (login: Client, text: string, ...values: string[]): Promise<unknown> =>
      (await login.query<{ said: unknown }>(text, values)).rows[0]?.said;
    await asPeople((left) =>
      asPeople(async (right) => {
        for (const [login, token] of [
          [left, one],
          [right, two],
        ] as const) {
          await login.query('BEGIN');
          await login.query('SELECT * FROM platform.scope_begin($1)', [token]);
        }
        assert.deepEqual([await said(left, own), await said(right, own)], [first, second]);
        assert.equal(await said(left, ends, second), 'ended');
        assert.equal(await said(right, ends, first), 'ended');
        // The scope is what it was when it was opened, also once its session has ended.
        await left.query('COMMIT');
        assert.equal(await said(right, own), second);
        assert.equal(await said(right, ends, second), 'already');
        await right.query('COMMIT');
      }),
    );
    assert.deepEqual(
      [await standing(client, first), await standing(client, second)],
      ['ended ended_by_self at', 'ended ended_by_self at'],
    );
  });
});

test('session list: it marks the session of the scope and no other [FR-P1-023, LD-214]', async () => {
  await asSuperuser(async (client) => {
    await forget(client);
    const mine = await session(client, { idle: '3 minutes' });
    const [newest, oldest] = [await session(client), await session(client, { idle: '9 minutes' })];
    await asPeople(async (login) => {
      for (const own of [mine, newest, oldest]) {
        const rows = await listed(login, { ...ofMe, session: own });
        assert.deepEqual(
          rows.map(({ id, of_this_request: marked }) => [id, marked]),
          [newest, mine, oldest].map((id) => [id, id === own]),
        );
      }
      // A session that is not in the list is marked nowhere.
      const none = await listed(login, { ...ofMe, session: nobody });
      assert.deepEqual(
        none.map(({ of_this_request: marked }) => marked),
        [false, false, false],
      );
    });
  });
});

test('sessions end: a person who ends all of their own ends that of the scope with them, by an administrator [FR-P1-151, LD-214]', async () => {
  await asSuperuser(async (client) => {
    await forget(client);
    const [mine, other] = [await session(client), await session(client)];
    await asPeople(async (login) => {
      assert.equal(await endOf(login, me, { ...ofMe, session: mine }), 2);
    });
    for (const id of [mine, other]) {
      assert.equal(await standing(client, id), 'ended ended_by_administrator at');
    }
  });
});

test('session functions: only the scope of a person of the staff may call them [ADR-002, ADR-004]', async () => {
  await asSuperuser(async (client) => {
    await forget(client);
    const mine = await session(client);
    const before = await everything(client);
    const list = 'SELECT count(*)::integer FROM platform.sessions_of_self()';
    for (const role of people) {
      await connected(server.url(database, role), async (login) => {
        for (const kind of kinds) {
          for (const origin of origins) {
            if (kind === 'staff' && origin === 'person') continue;
            const account = kind === 'platform' ? null : me;
            const stated: Stated = { ...ofMe, account, kind, origin };
            for (const answer of [
              await called(login, stated, list),
              await end(login, mine, stated),
              // The scope is asked for first: what else is wrong is not told.
              await end(login, null, stated),
              await endOf(login, me, stated),
            ]) {
              // Some pairs are no scope at all: the writer of the scope refuses those itself.
              assert.ok(['42501', '22023'].includes(String(answer)), `${role} ${kind} ${origin}`);
            }
            if (kind !== 'platform' && kind !== 'link') {
              assert.equal(await end(login, mine, stated), notPermitted, `${kind} ${origin}`);
            }
          }
        }
        assert.equal(await called(login, null, list), notPermitted);
        assert.equal(await end(login, mine, null), notPermitted);
        assert.equal(await endOf(login, me, null), notPermitted);
        assert.equal(await everything(client), before, role);
        assert.equal(await called(login, ofMe, list), 1, `${role}: a person of the staff`);
      });
    }
    await connected(server.url(database, 'rcm_emergency'), async (login) => {
      assert.equal(await end(login, mine), 'ended');
    });
  });
});

test('sessions end: all the active sessions of a user of the firm end, and nobody else’s [FR-P1-151, FR-P2-001]', async () => {
  await asSuperuser(async (client) => {
    await forget(client);
    const theirs = [
      await session(client, { account: colleague }),
      await session(client, { account: colleague, idle: '1 hour', old: '2 hours' }),
    ];
    const done = await session(client, { account: colleague, ended: 'signed_out' });
    const mine = await session(client);
    const abroad = await session(client, { account: elsewhere });
    await asPeople(async (login) => {
      const before = await everything(client);
      // No user of the firm is none, and not a user without a session.
      assert.equal(await endOf(login, elsewhere), null, 'a user of another firm');
      assert.equal(await endOf(login, nobody), null, 'a user of none');
      assert.equal(await endOf(login, colleague, { firm: firmB, account: elsewhere }), null);
      assert.equal(await everything(client), before);

      assert.equal(await endOf(login, colleague), 2);
      for (const id of theirs) {
        assert.equal(await standing(client, id), 'ended ended_by_administrator at');
      }
      assert.equal(await standing(client, done), 'ended signed_out at');
      assert.equal(await standing(client, mine), 'active');
      assert.equal(await standing(client, abroad), 'active');
      assert.equal(await endOf(login, colleague), 0, 'nothing is left to end');
      await login.query('BEGIN');
      await login.query(opens(ofMe));
      await login.query('SELECT platform.sessions_end_of($1)', [me]);
      const { rows } = await login.query<{ at: string }>(
        'SELECT transaction_timestamp()::text AS at',
      );
      await login.query('COMMIT');
      const { rows: ends } = await client.query<{ at: string }>(
        `SELECT ended_at::text AS at FROM identity.session WHERE id = '${mine}' AND state = 'ended'`,
      );
      assert.deepEqual(ends, rows, 'one’s own, at the time of the transaction');
    });
  });
});

test('sessions end: calls that end the same sessions at once wait for each other and never in a ring [ADR-055, FR-P1-151]', async () => {
  await asSuperuser(async (client) => {
    await asPeople((one) =>
      asPeople(async (two) => {
        // The login ends a wait for a lock after 300 ms, which a slow machine can take to a commit.
        const patient = "SET lock_timeout = '10s'";
        for (const login of [one, two]) await login.query(patient);
        for (let round = 0; round < 20; round += 1) {
          await forget(client);
          const ids: string[] = [];
          for (let at = 0; at < 6; at += 1) ids.push(await session(client, { account: colleague }));
          const ofColleague: Stated = { firm: firmA, account: colleague };
          const [all, single, again] = await Promise.all([
            endOf(one, colleague),
            end(two, ids[round % 6] ?? '', ofColleague),
            asPeople(async (third) => {
              await third.query(patient);
              return endOf(third, colleague);
            }),
          ]);
          assert.ok(single === 'ended' || single === 'already', String(single));
          assert.equal(Number(all) + Number(again) + (single === 'ended' ? 1 : 0), 6);
        }
      }),
    );
  });
});

test('session functions: no function writes the word for an end from before the causes [LD-211]', () => {
  assert.equal(
    server.sql(
      database,
      `SELECT count(*) FILTER (WHERE prosrc LIKE '%before_causes%'), count(*) FILTER (WHERE prosrc LIKE '%ended_by_administrator%')
         FROM pg_proc WHERE pronamespace::regnamespace::text IN ('platform', 'queue', 'files')`,
    ),
    '0|1',
  );
});
