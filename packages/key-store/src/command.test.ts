import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { startServer } from '@rcm/test-db';
import { front } from './test-support/front.ts';
import { as } from './test-support/keys.ts';

const server = startServer();
after(() => {
  server.stop();
});

const root = resolve(import.meta.dirname, '../../..');
const superuserAddress = 'RCM_KEYS_DATABASE_SUPERUSER_URL';
const migrationAddress = 'RCM_KEYS_DATABASE_MIGRATION_URL';
const timeLimit = 'RCM_DATABASE_TIME_LIMIT_SECONDS';
const migration = '20261227030000_key_store.sql';
/** The number of the lock that one run holds at a time. */
const runLock = 7_041_000_001;

interface Answer {
  code: number | null;
  out: string[];
  err: string[];
}
const done = (...out: string[]): Answer => ({ code: 0, out, err: [] });
const failed = (code: number, ...err: string[]): Answer => ({ code, out: [], err });
const same = done('check: no difference');

const lines = (text: string): string[] => text.split('\n').filter((line) => line !== '');

/** A program of the repository as a process of its own, with these variables and no other. */
async function program(path: string, words: string[], env: Record<string, string>) {
  const child = spawn(process.execPath, [resolve(root, path), ...words], { env, timeout: 60_000 });
  let [out, err] = ['', ''];
  child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
  await once(child, 'close');
  assert.doesNotMatch(`${out}${err}`, /postgres(?:ql)?:|127\.0\.0\.1|@/);
  return { code: child.exitCode, out: lines(out), err: lines(err) };
}

type Word = 'roles' | 'migrate' | 'check';
const words: Word[] = ['roles', 'migrate', 'check'];
const ofKeys: Record<Word, Record<string, string>> = {
  roles: { [superuserAddress]: server.url('postgres') },
  migrate: { [migrationAddress]: server.url('rcm_keys', 'rcm_keys_migration') },
  check: { [superuserAddress]: server.url('rcm_keys') },
};

/** A word of the command of the keys, with the address a release gives it unless another is named. */
const keys = (word: Word, environment: Record<string, string> = {}): Promise<Answer> =>
  program('packages/key-store/src/command.ts', [word], { ...ofKeys[word], ...environment });

/** A word of the command of the product, on its database unless another is named. */
const product = (word: Word, database = 'rcm', role = 'rcm_migration'): Promise<Answer> =>
  program('packages/schema/src/command.ts', [word], {
    RCM_DATABASE_SUPERUSER_URL: server.url(database),
    RCM_DATABASE_MIGRATION_URL: server.url(database, role),
  });

const drop = (name: string): void => {
  server.sql('postgres', `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
};
const localeOfRcm =
  "TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER builtin BUILTIN_LOCALE 'C.UTF-8' LC_COLLATE 'C' LC_CTYPE 'C'";

/** The database of the product as a release leaves it. The one of the test before goes. */
async function makeProduct(): Promise<void> {
  drop('rcm');
  server.sql('postgres', `CREATE DATABASE rcm ${localeOfRcm}`);
  assert.deepEqual(await product('roles'), done('roles: applied'));
  assert.equal((await product('migrate')).code, 0);
}

/** The database of the keys as a release leaves it. The one of the test before goes. */
async function makeKeys(): Promise<void> {
  drop('rcm_keys');
  assert.deepEqual(await keys('roles'), done('roles: applied'));
  assert.deepEqual(await keys('migrate'), done(`migrate: applied ${migration}`));
}

/** Everything that a run could change on the server and in one database of it. */
const state = (database: string): string =>
  [
    ...[
      'SELECT datname, datdba, encoding, datlocprovider, datcollate, datctype, datlocale, daticurules, datconnlimit, datacl FROM pg_database ORDER BY 1',
      'SELECT * FROM pg_roles ORDER BY rolname',
      'SELECT roleid, member, grantor, admin_option, inherit_option, set_option FROM pg_auth_members ORDER BY 1, 2, 3',
      'SELECT * FROM pg_db_role_setting ORDER BY 1, 2',
      'SELECT nspname, nspacl FROM pg_namespace ORDER BY 1',
      `SELECT CASE WHEN to_regclass('platform.schema_migration') IS NULL THEN 'none'
         ELSE query_to_xml('SELECT * FROM platform.schema_migration ORDER BY name', true, false, '')::text END`,
    ].map((query) => server.sql(database, query)),
    server.dumpSchema(database).replaceAll(/^\\(?:un)?restrict .*\n/gm, ''),
  ].join('\n');

// First in the file: no role of the keys is made yet.
test('keys command: roles makes the database and its roles, and again it changes nothing [LD-178]', async () => {
  await makeProduct();
  // The check of the product before there is any neighbour.
  assert.deepEqual(await product('check'), same);

  assert.deepEqual(await keys('roles'), done('roles: applied'));
  const made = (name: string): string =>
    server.sql(
      name,
      `SELECT encoding, datlocprovider, datcollate, datctype, datlocale, daticurules
         FROM pg_database WHERE datname = current_database()`,
    );
  // The file is applied in the new database, and nothing of it where the command began.
  for (const [name, isThere] of [
    ['rcm_keys', 't'],
    ['postgres', 'f'],
  ] as const) {
    const found = server.sql(name, "SELECT to_regclass('platform.schema_migration') IS NOT NULL");
    assert.equal(found, isThere, name);
  }
  assert.equal(made('rcm_keys'), made('rcm'));
  assert.notEqual(made('rcm_keys'), made('postgres'), 'what is copied differs from the default');
  assert.equal(
    server.sql(
      'rcm_keys',
      "SELECT string_agg(rolname, ' ' ORDER BY rolname) FROM pg_roles WHERE rolname ~ 'key'",
    ),
    'rcm_key_service rcm_keys_migration rcm_owner_keys',
  );

  const [before, ofProduct] = [state('rcm_keys'), state('rcm')];
  assert.deepEqual(await keys('roles'), done('roles: applied'));
  assert.equal(state('rcm_keys'), before);
  assert.equal(state('rcm'), ofProduct);
});

test('keys command: check names what is missing before migrate, and nothing after it [LD-178]', async () => {
  await makeProduct();
  drop('rcm_keys');
  assert.deepEqual(
    await keys('check'),
    failed(3, 'check: the database answered with the error 3D000: its own log says more'),
  );
  assert.deepEqual(await keys('roles'), done('roles: applied'));
  const missing = [
    'key_begins',
    'key_changes',
    'key_of_one_firm',
    'key_stays',
    'object_key_changes',
  ];
  const triggers = {
    leaf_key: ['begins', 'changes', 'stays'],
    object_key: ['begins', 'changes', 'stays'],
    wrapping_key: ['begins', 'changes', 'of_one_firm', 'stays'],
  };
  assert.deepEqual(
    await keys('check'),
    failed(
      1,
      ...[
        `check: ${migration}:1 not-recorded: this file is not recorded as applied: run \`migrate\``,
        ...Object.entries(triggers).flatMap(([table, names]) => [
          `check: keys.${table}: declared in tables.ts and not in the database`,
          ...names.map(
            (name) =>
              `check: keys.${table}: the trigger ${table}_${name} is declared in tables.ts and not in the database`,
          ),
        ]),
        ...missing.map(
          (name) => `check: keys.${name}(): declared in functions.ts and not in the database`,
        ),
      ].sort(),
    ),
  );

  assert.deepEqual(await keys('migrate'), done(`migrate: applied ${migration}`));
  assert.deepEqual(await keys('check'), same);
  assert.deepEqual(await keys('migrate'), done('migrate: nothing to apply'));
  assert.deepEqual(await keys('roles'), done('roles: applied'));
  assert.deepEqual(await keys('check'), same);
});

test('keys command: a word on the wrong database does nothing there [LD-178]', async () => {
  await makeProduct();
  await makeKeys();
  drop('RCM_KEYS');
  server.sql('postgres', 'CREATE DATABASE "RCM_KEYS" TEMPLATE rcm_keys');
  const wrong = (word: string, name: string, right: string): Answer =>
    failed(2, `${word}: this is the database ${name}, and the command is for ${right}`);

  // The address of the product, in the variable of the keys.
  const before = state('rcm');
  for (const word of words) {
    const right = word === 'roles' ? 'postgres' : 'rcm_keys';
    for (const role of ['postgres', 'rcm_migration']) {
      const address = server.url('rcm', role);
      assert.deepEqual(
        await keys(word, { [superuserAddress]: address, [migrationAddress]: address }),
        wrong(word, 'rcm', right),
      );
    }
    // The name is compared as it is written.
    const beside = server.url('RCM_KEYS');
    assert.deepEqual(
      await keys(word, { [superuserAddress]: beside, [migrationAddress]: beside }),
      wrong(word, 'RCM_KEYS', right),
    );
  }
  // The migration login of the keys does not come as far as the question.
  assert.deepEqual(
    await keys('migrate', { [migrationAddress]: server.url('rcm', 'rcm_keys_migration') }),
    failed(3, 'migrate: the database answered with the error 42501: its own log says more'),
  );
  assert.equal(state('rcm'), before);
  assert.equal(server.sql('rcm', "SELECT to_regnamespace('keys') IS NULL"), 't');

  // And the address of the keys in the variables of the product.
  const ofTheKeys = state('rcm_keys');
  for (const word of words) {
    assert.deepEqual(await product(word, 'rcm_keys', 'postgres'), wrong(word, 'rcm_keys', 'rcm'));
  }
  assert.equal(state('rcm_keys'), ofTheKeys);

  // A database whose name differs in its letters only is not taken for the one that is missing.
  drop('rcm_keys');
  assert.deepEqual(await keys('roles'), done('roles: applied'));
  assert.equal(server.sql('rcm_keys', "SELECT to_regnamespace('keys') IS NULL"), 't');
  drop('RCM_KEYS');
});

test('keys command: both databases check clean beside each other, whichever was made first [LD-178]', async () => {
  const dropAll = (): void => {
    for (const name of ['rcm', 'rcm_keys']) drop(name);
    for (const name of [
      ...['rcm_key_service', 'rcm_keys_migration', 'rcm_owner_keys'],
      ...['rcm_application', 'rcm_emergency', 'rcm_migration'],
      ...['rcm_owner_audit', 'rcm_owner_scope', 'rcm_owner_tables'],
    ]) {
      server.sql('postgres', `DROP ROLE IF EXISTS ${name}`);
    }
  };
  for (const order of [
    [makeProduct, makeKeys],
    [makeKeys, makeProduct],
  ]) {
    dropAll();
    for (const make of order) await make();
    assert.deepEqual(await product('check'), same);
    assert.deepEqual(await keys('check'), same);
  }

  // The roles of the keys without their database, as after it was dropped by hand.
  drop('rcm_keys');
  assert.deepEqual(await product('check'), same);
  await makeKeys();
  assert.deepEqual(await product('check'), same);
  assert.deepEqual(await keys('check'), same);

  // Without the product there is nothing to copy, and the database is made all the same.
  dropAll();
  await makeKeys();
  assert.deepEqual(await keys('check'), same);
  assert.equal(
    server.sql(
      'postgres',
      `SELECT count(DISTINCT (encoding, datlocprovider, datcollate, datctype, datlocale))
         FROM pg_database WHERE datname IN ('rcm_keys', 'template0')`,
    ),
    '1',
  );
});

test('keys command: the database is made as that of the product is, with its language and rules [LD-178]', async () => {
  const kinds = [
    localeOfRcm,
    "TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER icu ICU_LOCALE 'de-DE' ICU_RULES '&V << w <<< W' LC_COLLATE 'C' LC_CTYPE 'C.UTF-8'",
    "TEMPLATE template0 ENCODING 'LATIN1' LOCALE_PROVIDER libc LC_COLLATE 'C' LC_CTYPE 'POSIX'",
  ];
  const seen = new Set<string>();
  for (const kind of kinds) {
    drop('rcm');
    drop('rcm_keys');
    server.sql('postgres', `CREATE DATABASE rcm ${kind}`);
    assert.deepEqual(await keys('roles'), done('roles: applied'), kind);
    const [ofKeysOnly, ofProduct] = ['rcm_keys', 'rcm'].map((name) =>
      server.sql(
        'postgres',
        `SELECT encoding, datlocprovider, datcollate, datctype, datlocale, daticurules
           FROM pg_database WHERE datname = '${name}'`,
      ),
    );
    assert.equal(ofKeysOnly, ofProduct, kind);
    seen.add(ofKeysOnly ?? '');
  }
  assert.equal(seen.size, 3);
});

/** Each change is told by the check, the whole of it, and gone again when it is undone. */
async function told(
  check: () => Promise<Answer>,
  database: string,
  cases: [change: string, undo: string, ...lines: string[]][],
): Promise<void> {
  for (const [change, undo, ...expected] of cases) {
    server.sql(database, change);
    assert.deepEqual(
      await check(),
      failed(1, ...expected.sort().map((line) => `check: ${line}`)),
      change,
    );
    server.sql(database, undo);
    assert.deepEqual(await check(), same, undo);
  }
}

/** What is set for a whole database, or for all of the server, holds for every role in it. */
const settingsOfAll = (database: string): [string, string, ...string[]][] => [
  // With this one no trigger fires and no foreign key is asked.
  [
    `ALTER DATABASE ${database} SET session_replication_role = 'replica'`,
    `ALTER DATABASE ${database} RESET session_replication_role`,
    'every role: session_replication_role is set for this database',
  ],
  [
    "ALTER ROLE ALL SET session_replication_role = 'replica'",
    'ALTER ROLE ALL RESET session_replication_role',
    'every role: session_replication_role is set for every database',
  ],
  [
    `ALTER DATABASE ${database} SET work_mem = '1GB'; ALTER ROLE ALL SET work_mem = '2GB';
     ALTER DATABASE ${database} SET search_path = public`,
    `ALTER DATABASE ${database} RESET ALL; ALTER ROLE ALL RESET ALL`,
    'every role: search_path is set for this database',
    'every role: work_mem is set for every database',
    'every role: work_mem is set for this database',
  ],
];

test('keys command: the check of the product tells what a role of the keys can do in it [SR-P4-044]', async () => {
  await makeProduct();
  await makeKeys();
  await told(() => product('check'), 'rcm', [
    ...settingsOfAll('rcm'),
    [
      'GRANT CONNECT ON DATABASE rcm TO rcm_key_service',
      'REVOKE CONNECT ON DATABASE rcm FROM rcm_key_service',
      'rcm_key_service: holds CONNECT on this database',
    ],
    [
      'ALTER TABLE audit.action OWNER TO rcm_owner_keys',
      'ALTER TABLE audit.action OWNER TO rcm_owner_tables',
      'audit.action: belongs to rcm_owner_keys, and tables.ts says rcm_owner_tables',
      'audit.action: owned by rcm_owner_keys, which is not an owner of roles.ts',
      'rcm_owner_keys: owns table audit.action',
    ],
    [
      'GRANT SELECT (code) ON audit.action TO rcm_key_service',
      'REVOKE SELECT (code) ON audit.action FROM rcm_key_service',
      'audit.action: rcm_key_service SELECT(code) is held and not declared',
      'rcm_key_service: holds a right on column code of table audit.action',
    ],
    [
      'GRANT rcm_owner_tables TO rcm_keys_migration',
      'REVOKE rcm_owner_tables FROM rcm_keys_migration',
      'rcm_keys_migration: is a member of rcm_owner_tables',
    ],
    [
      'GRANT rcm_key_service TO rcm_application',
      'REVOKE rcm_key_service FROM rcm_application',
      'rcm_application: is a member of rcm_key_service',
    ],
    [
      'ALTER ROLE rcm_key_service SUPERUSER',
      'ALTER ROLE rcm_key_service NOSUPERUSER',
      'rcm_key_service: SUPERUSER is set',
    ],
    // What every role holds, a neighbour holds: the lines about PUBLIC say it.
    [
      'GRANT EXECUTE ON FUNCTION platform.scope_firm() TO PUBLIC',
      'REVOKE EXECUTE ON FUNCTION platform.scope_firm() FROM PUBLIC',
      'platform.scope_firm(): every role may run this function',
    ],
    [
      'GRANT SELECT ON audit.action TO PUBLIC',
      'REVOKE SELECT ON audit.action FROM PUBLIC',
      'audit.action: PUBLIC SELECT is held and not declared',
    ],
    [
      'GRANT CONNECT ON DATABASE rcm TO PUBLIC',
      'REVOKE CONNECT ON DATABASE rcm FROM PUBLIC',
      'PUBLIC: holds CONNECT on database rcm',
    ],
  ]);
});

test('keys command: the check of the keys tells what a role of the product can do in it [SR-P4-044]', async () => {
  await makeProduct();
  await makeKeys();
  await told(() => keys('check'), 'rcm_keys', [
    ...settingsOfAll('rcm_keys'),
    [
      'GRANT CONNECT ON DATABASE rcm_keys TO rcm_application',
      'REVOKE CONNECT ON DATABASE rcm_keys FROM rcm_application',
      'rcm_application: holds CONNECT on this database',
    ],
    [
      'ALTER TABLE keys.leaf_key OWNER TO rcm_owner_tables',
      'ALTER TABLE keys.leaf_key OWNER TO rcm_owner_keys',
      'keys.leaf_key: belongs to rcm_owner_tables, and tables.ts says rcm_owner_keys',
      'keys.leaf_key: owned by rcm_owner_tables, which is not an owner of roles.ts',
      'rcm_owner_tables: owns table keys.leaf_key',
    ],
    [
      'GRANT SELECT (wrapped) ON keys.leaf_key TO rcm_application',
      'REVOKE SELECT (wrapped) ON keys.leaf_key FROM rcm_application',
      'keys.leaf_key: rcm_application SELECT(wrapped) is held and not declared',
      'rcm_application: holds a right on column wrapped of table keys.leaf_key',
    ],
    [
      'GRANT rcm_owner_keys TO rcm_migration',
      'REVOKE rcm_owner_keys FROM rcm_migration',
      'rcm_migration: is a member of rcm_owner_keys',
    ],
    // By which the application would read the wrapped keys.
    [
      'GRANT rcm_key_service TO rcm_application',
      'REVOKE rcm_key_service FROM rcm_application',
      'rcm_application: is a member of rcm_key_service',
    ],
    [
      'GRANT rcm_application TO rcm_key_service',
      'REVOKE rcm_application FROM rcm_key_service',
      'rcm_key_service: is a member of rcm_application',
    ],
    [
      'ALTER ROLE rcm_application SUPERUSER',
      'ALTER ROLE rcm_application NOSUPERUSER',
      'rcm_application: SUPERUSER is set',
    ],
    [
      'GRANT EXECUTE ON FUNCTION keys.key_stays() TO PUBLIC',
      'REVOKE EXECUTE ON FUNCTION keys.key_stays() FROM PUBLIC',
      'keys.key_stays(): every role may run this function',
    ],
    [
      'GRANT USAGE ON SCHEMA keys TO PUBLIC',
      'REVOKE USAGE ON SCHEMA keys FROM PUBLIC',
      'schema keys: PUBLIC USAGE is held on it',
    ],
  ]);
});

test('keys command: the check tells every change of what holds the keys [LD-178]', async () => {
  await makeKeys();
  const table = 'keys.wrapping_key';
  const trigger = `CREATE TRIGGER wrapping_key_changes BEFORE UPDATE ON ${table}
     FOR EACH ROW EXECUTE FUNCTION keys.key_changes()`;
  const asOwner = (text: string): string => `SET ROLE rcm_owner_keys; ${text}`;
  const body = server.sql(
    'rcm_keys',
    "SELECT pg_get_functiondef('keys.key_changes()'::regprocedure)",
  );
  const other = body.replace("OLD.state = 'destroyed'", 'false');
  assert.notEqual(other, body);
  const kept = server.sql('rcm_keys', 'SELECT sha256 FROM platform.schema_migration');

  await told(() => keys('check'), 'rcm_keys', [
    [
      asOwner(`ALTER TABLE ${table} DISABLE TRIGGER wrapping_key_changes`),
      asOwner(`ALTER TABLE ${table} ENABLE TRIGGER wrapping_key_changes`),
      `${table}: the trigger wrapping_key_changes is switched off`,
    ],
    [
      asOwner(`DROP TRIGGER wrapping_key_changes ON ${table}`),
      asOwner(trigger),
      `${table}: the trigger wrapping_key_changes is declared in tables.ts and not in the database`,
    ],
    [
      asOwner(
        `DROP TRIGGER wrapping_key_changes ON ${table}; ${trigger.replace('UPDATE', 'UPDATE OF state')}`,
      ),
      asOwner(`DROP TRIGGER wrapping_key_changes ON ${table}; ${trigger}`),
      `${table}: the trigger wrapping_key_changes is not the one that tables.ts declares`,
    ],
    // The one that holds a practice to one firm: only its condition is changed.
    [
      asOwner(`DROP TRIGGER wrapping_key_of_one_firm ON ${table};
        CREATE TRIGGER wrapping_key_of_one_firm BEFORE INSERT ON ${table}
          FOR EACH ROW WHEN (NEW.kind = 'practice' AND NEW.version > 2)
          EXECUTE FUNCTION keys.key_of_one_firm()`),
      asOwner(`DROP TRIGGER wrapping_key_of_one_firm ON ${table};
        CREATE TRIGGER wrapping_key_of_one_firm BEFORE INSERT ON ${table}
          FOR EACH ROW WHEN (NEW.kind = 'practice' AND NEW.version > 1)
          EXECUTE FUNCTION keys.key_of_one_firm()`),
      `${table}: the trigger wrapping_key_of_one_firm is not the one that tables.ts declares`,
    ],
    [other, body, 'keys.key_changes(): its definition is not the one in function-bodies.json'],
    [
      `GRANT UPDATE (firm) ON ${table} TO rcm_key_service`,
      `REVOKE UPDATE (firm) ON ${table} FROM rcm_key_service`,
      `${table}: rcm_key_service UPDATE(firm) is held and not declared`,
    ],
    [
      `REVOKE UPDATE (state) ON ${table} FROM rcm_key_service`,
      asOwner(`GRANT UPDATE (state) ON ${table} TO rcm_key_service`),
      `${table}: rcm_key_service UPDATE(state) is declared and not held`,
    ],
    [
      `GRANT DELETE ON ${table} TO rcm_key_service`,
      `REVOKE DELETE ON ${table} FROM rcm_key_service`,
      `${table}: rcm_key_service DELETE is held and not declared`,
    ],
    [
      asOwner('CREATE TABLE keys.fourth (a integer)'),
      'DROP TABLE keys.fourth',
      'keys.fourth: not declared in tables.ts',
    ],
    [
      asOwner(`CREATE FUNCTION keys.more() RETURNS integer LANGUAGE sql
         SET search_path = pg_catalog, pg_temp AS 'SELECT 1'`),
      'DROP FUNCTION keys.more()',
      'keys.more(): not declared in functions.ts',
    ],
    [
      "UPDATE platform.schema_migration SET sha256 = 'x' || sha256",
      `UPDATE platform.schema_migration SET sha256 = '${kept}'`,
      `${migration}:1 changed: this file was applied and has changed since: restore it and write a new migration`,
    ],
    [
      'ALTER ROLE rcm_key_service CONNECTION LIMIT -1',
      'ALTER ROLE rcm_key_service CONNECTION LIMIT 20',
      'rcm_key_service: connection limit is -1, declared 20',
    ],
    [
      'GRANT INSERT ON platform.schema_migration TO rcm_key_service',
      'REVOKE INSERT ON platform.schema_migration FROM rcm_key_service',
      'platform.schema_migration: rcm_key_service INSERT is held and not declared',
    ],
  ]);
});

test('keys command: no login of one database enters the other, by its rights alone [SR-P4-044]', async () => {
  await makeProduct();
  await makeKeys();
  const entered = (database: string, role: string): Promise<string> =>
    as(server.url(database, role), () => Promise.resolve('entered')).catch(
      (error: unknown) => (error as { code?: string }).code ?? 'no code',
    );
  for (const role of ['rcm_application', 'rcm_emergency', 'rcm_migration']) {
    assert.equal(await entered('rcm', role), 'entered', role);
    assert.equal(await entered('rcm_keys', role), '42501', role);
    assert.equal(await entered('postgres', role), '42501', role);
  }
  for (const role of ['rcm_key_service', 'rcm_keys_migration']) {
    assert.equal(await entered('rcm_keys', role), 'entered', role);
    assert.equal(await entered('rcm', role), '42501', role);
    assert.equal(await entered('postgres', role), '42501', role);
  }
});

/** The first line of every statement that the server logged, of the databases told to log. */
const statements = (): string[] =>
  [
    ...spawnSync(process.env.CONTAINER_CLI ?? 'docker', ['logs', server.container], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    }).stderr.matchAll(/LOG: {2}(?:statement|execute [^:]+): (.*)/g),
  ].map(([, text = '']) => text);

test('keys command: a connection that is led to another database asks its name before it does anything [LD-178]', async (t) => {
  for (const [name, word, role] of [
    ['rcm', 'migrate', 'rcm_migration'],
    ['rcm', 'check', 'postgres'],
    ['rcm_keys', 'migrate', 'rcm_keys_migration'],
    ['rcm_keys', 'check', 'postgres'],
  ] as const) {
    drop('elsewhere');
    // Where it is led stands all that the word would need to go on.
    if (name === 'rcm') {
      drop('rcm');
      server.sql('postgres', `CREATE DATABASE rcm ${localeOfRcm}`);
      assert.deepEqual(await product('roles'), done('roles: applied'));
    } else {
      drop('rcm_keys');
      assert.deepEqual(await keys('roles'), done('roles: applied'));
    }
    server.sql('postgres', `CREATE DATABASE elsewhere TEMPLATE ${name}`);
    const [login, its] =
      name === 'rcm'
        ? ['rcm_migration', 'rcm_owner_tables, rcm_owner_scope, rcm_owner_audit']
        : ['rcm_keys_migration', 'rcm_owner_keys'];
    server.sql('postgres', `GRANT CONNECT ON DATABASE elsewhere TO ${login}`);
    server.sql('postgres', `GRANT CREATE ON DATABASE elsewhere TO ${its}`);
    const before = state('elsewhere');
    const logged = statements().length;
    server.sql('postgres', "ALTER DATABASE elsewhere SET log_statement = 'all'");

    const { port, asked } = await front(t, server.url(name), {
      lead: (database, connection) => (connection === 2 ? 'elsewhere' : database),
    });
    const address = new URL(server.url(name, role));
    address.port = String(port);
    const prefix = name === 'rcm' ? 'RCM' : 'RCM_KEYS';
    const answer = await program(
      name === 'rcm' ? 'packages/schema/src/command.ts' : 'packages/key-store/src/command.ts',
      [word],
      {
        [`${prefix}_DATABASE_SUPERUSER_URL`]: address.href,
        [`${prefix}_DATABASE_MIGRATION_URL`]: address.href,
      },
    );
    assert.deepEqual(
      answer,
      failed(2, `${word}: this is the database elsewhere, and the command is for ${name}`),
    );
    assert.deepEqual(asked, [name, name]);

    // It was asked its name, and nothing after it: no lock, no schema, not even for a moment.
    server.sql('elsewhere', "SELECT 'the end'");
    await until('the server logs the end', () => statements().at(-1) === "SELECT 'the end'");
    assert.deepEqual(statements().slice(logged), [
      'SELECT pg_catalog.current_database() AS name',
      "SELECT 'the end'",
    ]);
    server.sql('postgres', 'ALTER DATABASE elsewhere RESET log_statement');
    assert.equal(state('elsewhere'), before);
  }
  drop('elsewhere');
});

test('keys command: roles goes on over the address of a deployment, and over no address that would change [LD-178]', async (t) => {
  // The socket of the server, as the stack names it.
  const folder = mkdtempSync(join(tmpdir(), 'keys-command-'));
  t.after(() => {
    rmSync(folder, { recursive: true, force: true });
  });
  const { asked } = await front(t, server.url('postgres'), {
    path: join(folder, '.s.PGSQL.5432'),
  });
  drop('rcm_keys');
  assert.deepEqual(
    await keys('roles', {
      [superuserAddress]: `postgres://postgres@localhost/postgres?host=${folder}`,
    }),
    done('roles: applied'),
  );
  assert.deepEqual(asked, ['postgres', 'rcm_keys']);

  // The driver reads a per cent sign that begins no code as itself, and then the signs
  // beside it another way when the address is written anew.
  const { host } = new URL(server.url('postgres'));
  const some = randomBytes(6).toString('hex');
  const refused = failed(
    2,
    `roles: ${superuserAddress} would read differently with another database in it: write each special sign in it as its code, as %25 for %`,
  );
  drop('rcm_keys');
  for (const address of [
    `postgres://postgres:${some}%zz^@${host}/postgres`,
    `postgres://${some}%zz^@${host}/postgres`,
    `postgres://postgres@${host}/postgres?application_name=${some}%zz<`,
  ]) {
    assert.deepEqual(await keys('roles', { [superuserAddress]: address }), refused);
    assert.equal(
      server.sql('postgres', "SELECT count(*) FROM pg_database WHERE datname = 'rcm_keys'"),
      '0',
    );
  }
  // The same signs, each as its code, are taken.
  assert.deepEqual(
    await keys('roles', {
      [superuserAddress]: `postgres://postgres:${some}%25zz%5E@${host}/postgres`,
    }),
    done('roles: applied'),
  );
});

test('keys command: the new database is asked for its name before the roles are applied to it [LD-178]', async () => {
  await makeKeys();
  const logged = statements().length;
  // In this database alone, so nothing of the first connection of `roles` is in the log.
  server.sql('postgres', "ALTER DATABASE rcm_keys SET log_statement = 'all'");
  assert.deepEqual(await keys('roles'), done('roles: applied'));
  await until('the server logs the file', () => statements().length >= logged + 2);
  assert.deepEqual(statements().slice(logged, logged + 2), [
    'SELECT pg_catalog.current_database() AS name',
    '-- Generated from packages/key-store/src/roles.ts. Do not edit:',
  ]);
});

test('keys command: roles goes on from a database that is there and not finished [LD-178]', async () => {
  // As it stands when the connection was lost after it was made: open to every role.
  drop('rcm_keys');
  server.sql('postgres', 'CREATE DATABASE rcm_keys');
  const open = (): string =>
    server.sql('rcm_keys', "SELECT has_database_privilege('public', 'rcm_keys', 'CONNECT')");
  assert.equal(open(), 't');
  assert.deepEqual(await keys('roles'), done('roles: applied'));
  assert.equal(open(), 'f');
  assert.deepEqual(await keys('migrate'), done(`migrate: applied ${migration}`));
  assert.deepEqual(await keys('check'), same);

  // One that holds a schema of that name from somebody else is not taken for ours.
  drop('rcm_keys');
  assert.deepEqual(await keys('roles'), done('roles: applied'));
  server.sql('rcm_keys', 'CREATE SCHEMA keys; CREATE TABLE keys.wrapping_key (a integer)');
  assert.deepEqual(
    await keys('migrate'),
    failed(3, 'migrate: the database answered with the error 42P06: its own log says more'),
  );
  const { code, err } = await keys('check');
  assert.equal(code, 1);
  for (const line of [
    'check: schema keys: owned by postgres, which is not an owner of roles.ts',
    'check: keys.wrapping_key: owned by postgres, which is not an owner of roles.ts',
    'check: keys.wrapping_key: tables.ts names the column wrapped, which is not there',
  ]) {
    assert.ok(err.includes(line), line);
  }
});

/** Whether the command has seen that there is no database, and is held in the making of it. */
const isHeld = (): boolean =>
  server.sql(
    'postgres',
    "SELECT count(*) FROM pg_stat_activity WHERE query LIKE 'CREATE DATABASE%' AND wait_event_type = 'Lock'",
  ) === '1';
async function until(what: string, isTrue: () => boolean): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!isTrue()) {
    if (Date.now() > deadline) throw new Error(`${what}: not in time`);
    await pause(50);
  }
}

test('keys command: two that make the database at a time both end well [LD-178]', async () => {
  for (let round = 0; round < 3; round += 1) {
    drop('rcm_keys');
    assert.deepEqual(
      await Promise.all([keys('roles'), keys('roles'), keys('roles')]),
      [1, 2, 3].map(() => done('roles: applied')),
    );
  }
  assert.deepEqual(await keys('migrate'), done(`migrate: applied ${migration}`));
  assert.deepEqual(await keys('check'), same);

  // One made by hand, in the moment after the command saw that there is none: it is there
  // before the making begins, or while it runs.
  for (const [hold, byHand] of [
    ["COMMENT ON DATABASE template0 IS 'held'", 'CREATE DATABASE rcm_keys TEMPLATE template1'],
    ['ALTER DATABASE by_hand RENAME TO rcm_keys', null],
  ] as const) {
    drop('rcm_keys');
    drop('by_hand');
    server.sql('postgres', 'CREATE DATABASE by_hand');
    await as(server.url('postgres'), async (holder) => {
      await holder.query('BEGIN');
      await holder.query(hold);
      const run = keys('roles');
      await until('the command is held', isHeld);
      if (byHand !== null) server.sql('postgres', byHand);
      await holder.query('COMMIT');
      assert.deepEqual(await run, done('roles: applied'), hold);
    });
    assert.deepEqual(await keys('migrate'), done(`migrate: applied ${migration}`));
    assert.deepEqual(await keys('check'), same);
  }
  drop('by_hand');

  // What else stops the making is told as it is, and the next run makes it.
  drop('rcm_keys');
  await as(server.url('postgres'), async (holder) => {
    await holder.query("BEGIN; COMMENT ON DATABASE template0 IS 'held'");
    assert.deepEqual(
      await keys('roles'),
      failed(3, 'roles: the database answered with the error 55P03: its own log says more'),
    );
  });
  assert.deepEqual(await keys('roles'), done('roles: applied'));
});

test('keys command: each failure has the exit code and the line of the product’s [LD-178]', async () => {
  await makeProduct();
  await makeKeys();
  const one = { roles: superuserAddress, migrate: migrationAddress, check: superuserAddress };
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address() as AddressInfo;
  listener.close();
  await once(listener, 'close');
  for (const word of words) {
    const variable = one[word];
    // The address of the product is not read in the place of the one that is missing.
    assert.deepEqual(
      await program('packages/key-store/src/command.ts', [word], {
        RCM_DATABASE_SUPERUSER_URL: server.url('rcm_keys'),
        RCM_DATABASE_MIGRATION_URL: server.url('rcm_keys', 'rcm_keys_migration'),
      }),
      failed(
        2,
        `${word}: ${variable} must hold the address of the database, with a role and a database in it`,
      ),
    );
    const nowhere = new URL(ofKeys[word][variable] ?? '');
    nowhere.port = String(port);
    assert.deepEqual(
      await keys(word, { [variable]: nowhere.href }),
      failed(
        3,
        `${word}: the database could not be reached: see that it runs and that the address is right`,
      ),
    );
    assert.deepEqual(
      await keys(word, { [timeLimit]: '0' }),
      failed(2, `${word}: ${timeLimit} must be a whole number from 1 to 3600, or not be set`),
    );
  }
  assert.deepEqual(
    await program('packages/key-store/src/command.ts', [], {}),
    failed(2, 'keys: give one word: roles, migrate or check'),
  );

  // Both variables with one address: the superuser is not the migration login.
  const refused = failed(2, `migrate: ${migrationAddress} must name the role rcm_keys_migration`);
  assert.deepEqual(await keys('migrate', { [migrationAddress]: server.url('rcm_keys') }), refused);
  server.sql('rcm_keys', 'GRANT CONNECT ON DATABASE rcm_keys TO rcm_migration');
  const asProduct = server.url('rcm_keys', 'rcm_migration');
  const answer = await keys('migrate', { [migrationAddress]: asProduct });
  server.sql('rcm_keys', 'REVOKE CONNECT ON DATABASE rcm_keys FROM rcm_migration');
  assert.deepEqual(answer, refused);
  server.sql('postgres', 'GRANT CONNECT ON DATABASE postgres TO rcm_key_service');
  const asService = server.url('postgres', 'rcm_key_service');
  const lesser = await keys('roles', { [superuserAddress]: asService });
  server.sql('postgres', 'REVOKE CONNECT ON DATABASE postgres FROM rcm_key_service');
  assert.deepEqual(lesser, failed(2, `roles: ${superuserAddress} must name a superuser`));

  const busy = (word: string): Answer =>
    failed(4, `${word}: another run holds the database: wait until it has ended, then run again`);
  const outOfTime = (word: string): Answer =>
    failed(
      3,
      `${word}: stopped, because its 2 seconds are over (${timeLimit}): see what the database waits for, then run again`,
    );
  await as(server.url('rcm_keys'), async (other) => {
    await other.query('SELECT pg_advisory_lock($1)', [runLock]);
    await as(server.url('postgres'), async (another) => {
      await another.query('SELECT pg_advisory_lock($1)', [runLock]);
      assert.deepEqual(
        await Promise.all([
          keys('migrate', { [timeLimit]: '8' }),
          keys('roles', { [timeLimit]: '14' }),
        ]),
        [busy('migrate'), busy('roles')],
      );
    });
  });

  // The second connection of `roles` is held to the time as the first is, and has the
  // other parts of the address.
  const named = new URL(server.url('postgres'));
  named.searchParams.set('application_name', 'of a release');
  await as(server.url('rcm_keys'), async (other) => {
    await other.query('BEGIN; LOCK TABLE platform.schema_migration');
    let cutAfter = Infinity;
    const ofRoles = keys('roles', { [superuserAddress]: named.href, [timeLimit]: '2' });
    const stopped = Promise.all([
      ofRoles,
      keys('check', { [timeLimit]: '2' }),
      keys('migrate', { [timeLimit]: '2' }),
    ]);
    await until(
      'the second connection waits',
      () =>
        server.sql(
          'rcm_keys',
          `SELECT datname FROM pg_stat_activity
            WHERE application_name = 'of a release' AND wait_event_type = 'Lock'`,
        ) === 'rcm_keys',
    );
    // It is cut there, and does not go on until its lock is given up after five seconds.
    const since = Date.now();
    void ofRoles.then(() => (cutAfter = Date.now() - since));
    assert.deepEqual(await stopped, [outOfTime('roles'), outOfTime('check'), outOfTime('migrate')]);
    assert.ok(cutAfter < 4000, `${String(cutAfter)} ms`);
  });
  assert.deepEqual(await keys('check'), same);

  const { scripts } = JSON.parse(
    readFileSync(resolve(import.meta.dirname, '../package.json'), 'utf8'),
  ) as { scripts: Record<string, string> };
  assert.equal(scripts.keys, 'node src/command.ts');
});
