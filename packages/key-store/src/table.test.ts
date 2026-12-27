import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import { startServer } from '@rcm/test-db';
import { productDatabase } from '@rcm/test-product';
import { keyTables } from './index.ts';
import {
  a1,
  a2,
  as,
  b1,
  firmA,
  firmB,
  keyDatabase,
  token,
  type Login,
} from './test-support/keys.ts';

const server = startServer();
after(() => {
  server.stop();
});

let product = '';
let keys = '';
before(async () => {
  // The roles are of the whole server: the product's are made before and again after.
  product = await productDatabase(server);
  keys = await keyDatabase(server);
  await productDatabase(server);
});

const service = (): string => server.url(keys, 'rcm_key_service');
const migration = (): string => server.url(keys, 'rcm_keys_migration');
/** The bytes of a wrapped key, which nothing here opens. */
const bytes = (length = 81): Buffer => randomBytes(length);

const noRight = '42501';
const changed = '23514 key_change';
const isDestroyed = '23514 key_is_destroyed';
const stays = '23514 key_stays';

const insertWrapping = `INSERT INTO keys.wrapping_key
  (kind, firm, practice, version, wrapped, wrapped_by_version) VALUES ($1, $2, $3, $4, $5, $6)`;
const insertLeaf = `INSERT INTO keys.leaf_key
  (kind, firm, version, wrapped, wrapped_by_version) VALUES ($1, $2, $3, $4, $5)`;
const insertObject = `INSERT INTO keys.object_key
  (object_token, firm, practice, wrapped_key, wrapped_by, wrapping_key_version)
  VALUES ($1, $2, $3, $4, $5, $6)`;

const connects = (database: string, role: string): Promise<string> =>
  as(server.url(database, role), async () => Promise.resolve('connected')).catch(
    (error: unknown) => (error as { code?: string }).code ?? 'no code',
  );

test("key store: its tables are in a database of their own, and the product's login cannot enter it [SR-P4-044]", async () => {
  const productRoles = ['rcm_application', 'rcm_emergency', 'rcm_migration'];
  const keyRoles = ['rcm_key_service', 'rcm_keys_migration'];
  for (const role of productRoles) {
    assert.equal(await connects(product, role), 'connected', role);
    assert.equal(await connects(keys, role), noRight, role);
  }
  for (const role of keyRoles) {
    assert.equal(await connects(keys, role), 'connected', role);
    assert.equal(await connects(product, role), noRight, role);
  }
  // An owner logs in nowhere.
  assert.equal(await connects(keys, 'rcm_owner_keys'), '28000');

  const tablesOf = (database: string): string =>
    server.sql(
      database,
      `SELECT string_agg(schemaname || '.' || tablename || ' ' || tableowner, ', ' ORDER BY tablename)
         FROM pg_tables WHERE schemaname = 'keys'`,
    );
  assert.equal(
    tablesOf(keys),
    'keys.leaf_key rcm_owner_keys, keys.object_key rcm_owner_keys, keys.wrapping_key rcm_owner_keys',
  );
  assert.equal(tablesOf(product), '');
  assert.equal(
    server.sql(
      keys,
      `SELECT string_agg(coalesce(r.rolname, 'PUBLIC') || ' ' || a.privilege_type, ', '
                         ORDER BY r.rolname)
         FROM pg_database d, aclexplode(d.datacl) a LEFT JOIN pg_roles r ON r.oid = a.grantee
        WHERE d.datname = current_database() AND a.grantee <> d.datdba`,
    ),
    'rcm_key_service CONNECT, rcm_keys_migration CONNECT, rcm_owner_keys CREATE',
  );
  // Nothing in it points outside it.
  assert.equal(server.sql(keys, "SELECT count(*) FROM pg_constraint WHERE contype = 'f'"), '0');
});

test("key store: the service's login holds these rights and no other [LD-177]", async () => {
  const held = server.sql(
    keys,
    `SELECT c.relname || ' ' || a.privilege_type FROM pg_class c, aclexplode(c.relacl) a
      WHERE a.grantee = 'rcm_key_service'::regrole
     UNION ALL
     SELECT c.relname || ' ' || a.privilege_type || ' ' || t.attname
       FROM pg_class c JOIN pg_attribute t ON t.attrelid = c.oid, aclexplode(t.attacl) a
      WHERE a.grantee = 'rcm_key_service'::regrole
     UNION ALL
     SELECT 'schema ' || n.nspname || ' ' || a.privilege_type
       FROM pg_namespace n, aclexplode(n.nspacl) a WHERE a.grantee = 'rcm_key_service'::regrole
     UNION ALL
     SELECT 'function ' || p.proname FROM pg_proc p, aclexplode(p.proacl) a
      WHERE a.grantee = 'rcm_key_service'::regrole
     ORDER BY 1`,
  );
  assert.deepEqual(held.split('\n'), [
    'leaf_key INSERT',
    'leaf_key SELECT',
    'leaf_key UPDATE state',
    'leaf_key UPDATE wrapped',
    'leaf_key UPDATE wrapped_by_version',
    'object_key INSERT',
    'object_key SELECT',
    'object_key UPDATE practice',
    'object_key UPDATE state',
    'object_key UPDATE wrapped_by',
    'object_key UPDATE wrapped_key',
    'object_key UPDATE wrapping_key_version',
    'schema keys USAGE',
    'wrapping_key INSERT',
    'wrapping_key SELECT',
    'wrapping_key UPDATE state',
    'wrapping_key UPDATE wrapped',
    'wrapping_key UPDATE wrapped_by_version',
  ]);
  // And they are the ones that the declaration states.
  const declared = keyTables.flatMap(({ name, rights, updatableColumns = [] }) => {
    const table = name.replace('keys.', '');
    return [
      ...(rights.rcm_key_service ?? [])
        .filter((right) => right !== 'UPDATE')
        .map((right) => `${table} ${right}`),
      ...updatableColumns.map((column) => `${table} UPDATE ${column}`),
    ];
  });
  assert.deepEqual([...declared, 'schema keys USAGE'].sort(), held.split('\n'));

  const others = server.sql(
    keys,
    `SELECT DISTINCT coalesce(r.rolname, 'PUBLIC')
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace, aclexplode(c.relacl) a
       LEFT JOIN pg_roles r ON r.oid = a.grantee WHERE n.nspname = 'keys' ORDER BY 1`,
  );
  assert.equal(others, 'rcm_key_service\nrcm_owner_keys');
  // Nor does another role reach the schema they stand in.
  const reaches = server.sql(
    keys,
    `SELECT coalesce(r.rolname, 'PUBLIC') || ' ' || a.privilege_type
       FROM pg_namespace n, aclexplode(n.nspacl) a LEFT JOIN pg_roles r ON r.oid = a.grantee
      WHERE n.nspname = 'keys' ORDER BY 1`,
  );
  assert.deepEqual(reaches.split('\n'), [
    'rcm_key_service USAGE',
    'rcm_owner_keys CREATE',
    'rcm_owner_keys USAGE',
  ]);

  await as(service(), async ({ said }) => {
    for (const statement of [
      'SELECT * FROM platform.schema_migration',
      'CREATE TABLE keys.mine (id integer)',
      'CREATE TEMPORARY TABLE mine (id integer)',
      'CREATE FUNCTION keys.mine() RETURNS integer LANGUAGE sql AS $$SELECT 1$$',
      'DO $$BEGIN END$$',
      'SET ROLE rcm_owner_keys',
      'SET SESSION AUTHORIZATION rcm_owner_keys',
      "SET session_replication_role = 'replica'",
      'SELECT keys.key_stays()',
    ]) {
      assert.equal(await said(statement), noRight, statement);
    }
  });
});

test("key store: the service's login adds and destroys, and can do nothing else to a row [LD-177]", async () => {
  await as(service(), async ({ query, said }) => {
    // It adds.
    const old = bytes();
    assert.equal(await said(insertWrapping, ['platform', null, null, 1, bytes(), 2]), 'taken 1');
    assert.equal(await said(insertWrapping, ['firm', firmA, null, 1, old, 2]), 'taken 1');
    assert.equal(await said(insertWrapping, ['practice', firmA, a1, 1, bytes(), 2]), 'taken 1');
    assert.equal(await said(insertLeaf, ['data', firmA, 1, old, 2]), 'taken 1');
    assert.equal(await said(insertLeaf, ['platform_hash', null, 1, bytes(), 2]), 'taken 1');
    assert.equal(await said(insertObject, [token('01'), firmA, null, old, 'firm', 2]), 'taken 1');
    assert.equal(await said(insertObject, [token('02'), firmA, a1, old, 'practice', 2]), 'taken 1');
    assert.equal(
      await said(insertObject, [token('03'), null, null, bytes(), 'platform', 2]),
      'taken 1',
    );

    const rows: [table: string, where: string, wrapped: string, by: string][] = [
      ['keys.wrapping_key', "kind = 'firm'", 'wrapped', 'wrapped_by_version'],
      ['keys.leaf_key', "kind = 'data'", 'wrapped', 'wrapped_by_version'],
      ['keys.object_key', `object_token = '${token('02')}'`, 'wrapped_key', 'wrapping_key_version'],
    ];
    for (const [table, where, wrapped, by] of rows) {
      const update = (set: string, ...values: unknown[]): Promise<string> =>
        said(`UPDATE ${table} SET ${set} WHERE ${where}`, values);
      const asItStands = async (): Promise<unknown> =>
        (await query(`SELECT * FROM ${table} WHERE ${where}`)).rows;
      const before = await asItStands();

      // It removes nothing.
      for (const statement of [
        `DELETE FROM ${table}`,
        `DELETE FROM ${table} WHERE false`,
        `TRUNCATE ${table}`,
        `DROP TABLE ${table}`,
        `ALTER TABLE ${table} DISABLE TRIGGER ALL`,
        `ALTER TABLE ${table} DISABLE TRIGGER USER`,
      ]) {
        assert.equal(await said(statement), noRight, statement);
      }
      // It states no identity and no time of a row that is there.
      for (const set of [
        `firm = '${firmB}'`,
        "made_at = '2020-01-01'",
        "destroyed_at = '2020-01-01'",
        table === 'keys.object_key' ? `object_token = '${token('09')}'` : "kind = 'hash'",
        table === 'keys.object_key' ? `key_reference = '${token('09')}'` : 'version = 9',
      ]) {
        assert.equal(await update(set), noRight, `${table} ${set}`);
      }
      // Other bytes are written only with a later version of what wraps them.
      const other = bytes();
      assert.equal(await update(`${wrapped} = $1`, other), changed);
      assert.equal(await update(`${wrapped} = $1, ${by} = 2`, other), changed);
      assert.equal(await update(`${wrapped} = $1, ${by} = 1`, other), changed);
      assert.equal(await update(`${by} = 3`), changed, 'a version with the bytes of before');
      assert.equal(await update("state = 'in_use'"), changed, 'a change that changes nothing');
      // A key is destroyed whole or not at all.
      assert.equal(await update("state = 'destroyed'"), changed);
      assert.equal(await update(`${wrapped} = NULL`), changed);
      assert.equal(await update(`${wrapped} = NULL, ${by} = 3`), changed);
      assert.equal(await update(`${wrapped} = NULL, state = 'destroyed', ${by} = 3`), changed);
      assert.equal(await update(`${wrapped} = $1, ${by} = 3, state = 'destroyed'`, other), changed);
      assert.equal(await update(`${wrapped} = $1, ${by} = 3, state = 'lost'`, other), changed);
      assert.deepEqual(await asItStands(), before);

      assert.equal(await update(`${wrapped} = $1, ${by} = 5`, other), 'taken 1');
      assert.equal(await update(`${wrapped} = $1, ${by} = 4`, old), changed);
      assert.equal(await update(`${wrapped} = $1, ${by} = 5`, old), changed);

      // It destroys, and nothing brings the key back.
      assert.equal(await update(`${wrapped} = NULL, state = 'destroyed'`), 'taken 1');
      const gone = await asItStands();
      for (const set of [
        `${wrapped} = $1, state = 'in_use'`,
        `${wrapped} = $1, state = 'in_use', ${by} = 6`,
        `${wrapped} = $1, state = 'destroyed', ${by} = 6`,
      ]) {
        assert.equal(await update(set, old), isDestroyed, set);
      }
      assert.equal(await update("state = 'in_use'"), isDestroyed);
      assert.equal(await update(`${wrapped} = NULL, state = 'destroyed'`), isDestroyed);
      assert.deepEqual(await asItStands(), gone);
    }
    // Nor does a new row in the place of the old one.
    assert.equal(
      await said(insertWrapping, ['firm', firmA, null, 1, old, 2]),
      '23505 wrapping_key_version',
    );
    assert.equal(await said(insertLeaf, ['data', firmA, 1, old, 2]), '23505 leaf_key_version');
    assert.equal(
      await said(insertObject, [token('02'), firmA, a1, old, 'practice', 2]),
      '23505 object_key_object',
    );
    // An insert that turns into an update is judged as one.
    assert.equal(
      await said(
        `${insertLeaf} ON CONFLICT ON CONSTRAINT leaf_key_version
         DO UPDATE SET wrapped = excluded.wrapped, state = 'in_use'`,
        ['data', firmA, 1, old, 9],
      ),
      isDestroyed,
    );
    assert.equal(
      await said(
        `MERGE INTO keys.leaf_key k USING (VALUES (1)) v ON k.kind = 'data'
         WHEN MATCHED THEN DELETE`,
      ),
      noRight,
    );
  });
});

test('key store: the key of an object moves from its firm to a practice, and no other way [SR-P4-045]', async () => {
  await as(service(), async ({ said }) => {
    const add = (tail: string, ...rest: unknown[]): Promise<string> =>
      said(insertObject, [token(tail), ...rest]);
    assert.equal(await add('11', firmA, null, bytes(), 'firm', 4), 'taken 1');
    assert.equal(await add('12', null, null, bytes(), 'platform', 4), 'taken 1');
    const move = (tail: string, practice: string | null, by: string, version = 9, key = bytes()) =>
      said(
        `UPDATE keys.object_key SET practice = $2, wrapped_by = $3, wrapping_key_version = $4,
                wrapped_key = $5 WHERE object_token = $1`,
        [token(tail), practice, by, version, key],
      );

    // An operator's object belongs to nobody, whatever comes.
    assert.equal(await move('12', a1, 'practice'), changed);
    assert.equal(await move('12', null, 'firm'), changed);
    // Named without being wrapped by it, or the other way about.
    assert.equal(await move('11', a1, 'firm'), changed);
    assert.equal(await move('11', null, 'practice'), '23514 object_key_wrapped_by');
    assert.equal(
      await said(
        `UPDATE keys.object_key SET practice = $2, wrapped_by = 'practice' WHERE object_token = $1`,
        [token('11'), a1],
      ),
      changed,
      'with the bytes of before',
    );
    assert.equal(
      await said(
        `UPDATE keys.object_key SET practice = $2, wrapped_by = 'practice', wrapped_key = NULL,
                state = 'destroyed' WHERE object_token = $1`,
        [token('11'), a1],
      ),
      changed,
      'destroyed on the way',
    );
    // The versions of a practice's key are counted from 1, so this one may be the smaller.
    assert.equal(await move('11', a1, 'practice', 1), 'taken 1');
    // Not to another practice, and not back.
    assert.equal(await move('11', a2, 'practice'), changed);
    assert.equal(await move('11', null, 'firm'), changed);
    assert.equal(await move('11', a1, 'practice'), 'taken 1', 'a later version of the same key');
  });
});

test('key store: a row is what its kind says, or it is refused [NFR-KEY-02]', async () => {
  await as(service(), async ({ query, said }) => {
    const wrapping = (...values: unknown[]): Promise<string> => said(insertWrapping, values);
    const leaf = (...values: unknown[]): Promise<string> => said(insertLeaf, values);
    const object = (...values: unknown[]): Promise<string> => said(insertObject, values);
    const ofKind = '23514 wrapping_key_kind';
    for (const [kind, firm, practice] of [
      ['platform', firmB, null],
      ['platform', null, b1],
      ['firm', null, null],
      ['firm', firmB, b1],
      ['practice', firmB, null],
      ['practice', null, b1],
      ['root', null, null],
      ['data', firmB, null],
    ]) {
      assert.equal(await wrapping(kind, firm, practice, 1, bytes(), 1), ofKind, String(kind));
    }
    for (const [kind, firm] of [
      ['data', null],
      ['hash', null],
      ['platform_hash', firmB],
      ['firm', firmB],
    ]) {
      assert.equal(await leaf(kind, firm, 1, bytes(), 1), '23514 leaf_key_kind', String(kind));
    }
    for (const [firm, practice, by] of [
      [null, b1, 'practice'],
      [null, b1, 'platform'],
      [firmB, b1, 'firm'],
      [firmB, b1, 'platform'],
      [firmB, null, 'practice'],
      [firmB, null, 'platform'],
      [null, null, 'firm'],
      [null, null, 'practice'],
      [null, null, 'root'],
    ]) {
      assert.equal(
        await object(token('21'), firm, practice, bytes(), by, 1),
        '23514 object_key_wrapped_by',
        `${String(firm)} ${String(practice)} ${String(by)}`,
      );
    }

    // Exactly the 81 bytes of a wrapped key.
    for (const length of [0, 80, 82]) {
      assert.equal(
        await wrapping('firm', firmB, null, 1, bytes(length), 1),
        '23514 wrapping_key_length',
      );
      assert.equal(await leaf('data', firmB, 1, bytes(length), 1), '23514 leaf_key_length');
      assert.equal(
        await object(token('21'), firmB, null, bytes(length), 'firm', 1),
        '23514 object_key_length',
      );
    }
    // The versions, of the key and of what wraps it.
    for (const version of [0, 65_536]) {
      const named = String(version);
      assert.equal(
        await wrapping('firm', firmB, null, version, bytes(), 1),
        '23514 wrapping_key_versions',
        named,
      );
      assert.equal(
        await wrapping('firm', firmB, null, 1, bytes(), version),
        '23514 wrapping_key_versions',
        named,
      );
      assert.equal(await leaf('data', firmB, 1, bytes(), version), '23514 leaf_key_versions');
      assert.equal(
        await object(token('21'), firmB, null, bytes(), 'firm', version),
        '23514 object_key_versions',
      );
    }
    assert.equal(await leaf('data', firmB, 0, bytes(), 1), '23514 leaf_key_versions');
    assert.equal(await leaf('data', firmB, 256, bytes(), 1), '23514 leaf_key_versions');
    // Both ends are versions.
    assert.equal(await wrapping('firm', firmB, null, 65_535, bytes(), 65_535), 'taken 1');
    assert.equal(await leaf('data', firmB, 255, bytes(), 65_535), 'taken 1');
    assert.equal(await object(token('21'), firmB, null, bytes(), 'firm', 65_535), 'taken 1');

    // One key of a kind, a firm, a practice and a version; one key for an object.
    const twice = '23505 wrapping_key_version';
    assert.equal(await wrapping('platform', null, null, 7, bytes(), 1), 'taken 1');
    assert.equal(await wrapping('platform', null, null, 7, bytes(), 1), twice);
    assert.equal(await wrapping('firm', firmB, null, 65_535, bytes(), 1), twice);
    assert.equal(await wrapping('practice', firmB, b1, 1, bytes(), 1), 'taken 1');
    assert.equal(await wrapping('practice', firmB, b1, 7, bytes(), 1), 'taken 1');
    assert.equal(await wrapping('practice', firmB, b1, 7, bytes(), 1), twice);
    assert.equal(await leaf('platform_hash', null, 7, bytes(), 1), 'taken 1');
    assert.equal(await leaf('platform_hash', null, 7, bytes(), 1), '23505 leaf_key_version');
    assert.equal(await leaf('hash', firmB, 255, bytes(), 1), 'taken 1');
    assert.equal(
      await object(token('21'), firmA, null, bytes(), 'firm', 1),
      '23505 object_key_object',
    );
    // A practice is of one firm.
    assert.equal(
      await wrapping('practice', firmA, b1, 1, bytes(), 1),
      '23505 wrapping_key_practice',
    );

    // A row begins in use, at the time of the database, whatever is sent with it.
    const lies: [string, string][] = [
      ['wrapping_key (kind, firm, version, wrapped, wrapped_by_version', `'firm', '${firmB}', 9`],
      ['leaf_key (kind, firm, version, wrapped, wrapped_by_version', `'data', '${firmB}', 9`],
      [
        'object_key (object_token, firm, wrapped_by, wrapped_key, wrapping_key_version',
        `'${token('22')}', '${firmB}', 'firm'`,
      ],
    ];
    for (const [into, values] of lies) {
      const insert = (more: string, given: string): string =>
        `INSERT INTO keys.${into}, ${more}) VALUES (${values}, ${given})`;
      assert.equal(await said(insert('state', "NULL, 1, 'destroyed'")), '23514 key_begins', into);
      assert.equal(await said(insert('state', "$1, 1, 'lost'"), [bytes()]), '23514 key_begins');
      const table = into.split(' ')[0] ?? '';
      assert.equal(await said(insert('state', "NULL, 1, 'in_use'")), `23514 ${table}_state`);
      const { rows } = await query(
        `${insert('made_at, destroyed_at', "$1, 1, '2020-01-01', '2020-01-01'")}
         RETURNING made_at > clock_timestamp() - interval '1 minute' AS is_now,
                   made_at <= clock_timestamp() AS is_past, destroyed_at, state`,
        [bytes()],
      );
      assert.deepEqual(rows, [
        { is_now: true, is_past: true, destroyed_at: null, state: 'in_use' },
      ]);
    }
    // The reference of an object's key is made here when none is given, and is no other's.
    const { rows } = await query('SELECT key_reference FROM keys.object_key WHERE firm = $1', [
      firmB,
    ]);
    assert.equal(new Set(rows.map((row) => row.key_reference)).size, 2);
  });
});

test('key store: a practice is of one firm in every version of its key [NFR-KEY-02]', async () => {
  const ofAnother = '23514 key_of_one_firm';
  const isTaken = '23505 wrapping_key_practice';
  const practice = (tail: string): string => token(`e${tail}`);
  const roles: [string, string, string[]][] = [
    ['0', service(), []],
    ['4', migration(), ['SET ROLE rcm_owner_keys']],
  ];
  for (const [first, url, acting] of roles) {
    const [held, bare] = [first, String(Number(first) + 1)].map(practice) as [string, string];
    const add = (login: Login, firm: string, whose: string, version: number): Promise<string> =>
      login.said(insertWrapping, ['practice', firm, whose, version, bytes(), 1]);
    await as(url, async (one) => {
      for (const statement of acting) await one.query(statement);
      assert.equal(await add(one, firmA, held, 1), 'taken 1');
      for (const version of [2, 3, 65_535]) {
        assert.equal(await add(one, firmB, held, version), ofAnother);
        // Of nobody yet, so a later version would claim it past the first.
        assert.equal(await add(one, firmB, bare, version), ofAnother);
      }
      assert.equal(await add(one, firmB, held, 1), isTaken);
      assert.equal(await add(one, firmA, held, 2), 'taken 1');
      // The first version says whose it is when it is destroyed as well.
      const destroy = `UPDATE keys.wrapping_key SET wrapped = NULL, state = 'destroyed'
                        WHERE practice = $1 AND version = 1`;
      assert.equal(await one.said(destroy, [held]), 'taken 1');
      assert.equal(await add(one, firmA, held, 3), 'taken 1');
      assert.equal(await add(one, firmB, held, 4), ofAnother);
      // Two rows of one statement: the second sees the first.
      assert.equal(
        await one.said(
          `INSERT INTO keys.wrapping_key (kind, firm, practice, version, wrapped, wrapped_by_version)
           VALUES ('practice', $1, $2, 1, $3, 1), ('practice', $1, $2, 2, $3, 1)`,
          [firmA, bare, bytes()],
        ),
        'taken 2',
      );
      assert.equal(await add(one, firmB, bare, 3), ofAnother);
    });

    // Two at once. Of these practices nobody has a key yet.
    const [open, late, given] = (first === '0' ? ['a', 'b', 'c'] : ['d', 'e', 'f']).map(
      practice,
    ) as [string, string, string];
    await as(url, (one) =>
      as(url, async (two) => {
        for (const statement of acting) {
          await one.query(statement);
          await two.query(statement);
        }
        // One firm has the first version and has not committed: the other waits for nothing
        // and is refused a later one, inside a snapshot of its own too.
        await one.query('BEGIN');
        assert.equal(await add(one, firmA, open, 1), 'taken 1');
        assert.equal(await add(one, firmA, open, 2), 'taken 1');
        assert.equal(await add(two, firmB, open, 3), ofAnother);
        await two.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
        await two.query('SELECT 1');
        await one.query('COMMIT');
        assert.equal(await add(two, firmB, open, 3), ofAnother);
        await two.query('ROLLBACK');
        assert.equal(await add(two, firmB, open, 3), ofAnother);

        // The other way about: the later version is asked for first, in an open transaction.
        await two.query('BEGIN');
        assert.equal(await add(two, firmB, late, 2), ofAnother);
        assert.equal(await add(one, firmA, late, 1), 'taken 1');
        await two.query('ROLLBACK');
        assert.equal(await add(two, firmB, late, 2), ofAnother);

        // Two first versions: the second waits, and is taken only when the first is undone.
        await one.query('BEGIN');
        assert.equal(await add(one, firmA, given, 1), 'taken 1');
        const waiting = add(two, firmB, given, 1);
        await one.query('ROLLBACK');
        assert.equal(await waiting, 'taken 1');
        assert.equal(await add(one, firmA, given, 2), ofAnother);
        assert.equal(await add(two, firmB, given, 2), 'taken 1');
      }),
    );
  }
  // Whatever was tried, no practice has the keys of two firms.
  assert.equal(
    server.sql(
      keys,
      `SELECT count(*) FROM (SELECT FROM keys.wrapping_key WHERE kind = 'practice'
        GROUP BY practice HAVING count(DISTINCT firm) > 1) two`,
    ),
    '0',
  );
});

test('key store: what the database refuses it refuses the owner of its tables as well [LD-177]', async () => {
  const wrapped = bytes();
  await as(service(), async ({ said }) => {
    assert.equal(await said(insertWrapping, ['firm', firmA, null, 31, wrapped, 5]), 'taken 1');
    assert.equal(await said(insertLeaf, ['hash', firmA, 31, wrapped, 5]), 'taken 1');
    assert.equal(
      await said(insertObject, [token('31'), firmA, null, wrapped, 'firm', 5]),
      'taken 1',
    );
  });
  await as(migration(), async ({ query, said }) => {
    // The migration login holds nothing of its own on them: it acts as the owner.
    assert.equal(await said('SELECT * FROM keys.object_key'), noRight);
    await query('SET ROLE rcm_owner_keys');
    const rows: [table: string, where: string, key: string, by: string, fixed: string[]][] = [
      [
        'keys.wrapping_key',
        'version = 31',
        'wrapped',
        'wrapped_by_version',
        ["kind = 'platform'", `firm = '${firmB}'`, `practice = '${a2}'`, 'version = 32'],
      ],
      [
        'keys.leaf_key',
        'version = 31',
        'wrapped',
        'wrapped_by_version',
        ["kind = 'data'", `firm = '${firmB}'`, 'version = 32'],
      ],
      [
        'keys.object_key',
        `object_token = '${token('31')}'`,
        'wrapped_key',
        'wrapping_key_version',
        [
          `key_reference = '${token('39')}'`,
          `object_token = '${token('39')}'`,
          `firm = '${firmB}'`,
        ],
      ],
    ];
    for (const [table, where, key, by, fixed] of rows) {
      const update = (set: string, ...values: unknown[]): Promise<string> =>
        said(`UPDATE ${table} SET ${set} WHERE ${where}`, values);
      assert.equal(await said(`DELETE FROM ${table} WHERE ${where}`), stays);
      assert.equal(await said(`DELETE FROM ${table} WHERE false`), stays);
      assert.equal(await said(`TRUNCATE ${table}`), stays);
      for (const set of fixed) {
        // Beside a change that would be taken by itself.
        assert.equal(await update(`${key} = $1, ${by} = 6, ${set}`, bytes()), changed, set);
        assert.equal(await update(`${key} = NULL, state = 'destroyed', ${set}`), changed, set);
      }
      assert.equal(await update(`${key} = $1, ${by} = 4`, bytes()), changed);

      const times = async (): Promise<unknown> =>
        (
          await query(
            `SELECT made_at::text, destroyed_at IS NULL AS lives,
                    destroyed_at > clock_timestamp() - interval '1 minute' AS is_now
               FROM ${table} WHERE ${where}`,
          )
        ).rows[0];
      const { made_at: made } = (await times()) as { made_at: string };
      const lie = "made_at = '2020-01-01', destroyed_at = '2020-01-01'";
      assert.equal(await update(`${key} = $1, ${by} = 6, ${lie}`, bytes()), 'taken 1');
      assert.deepEqual(await times(), { made_at: made, lives: true, is_now: null });
      assert.equal(await update(`${key} = NULL, state = 'destroyed', ${lie}`), 'taken 1');
      assert.deepEqual(await times(), { made_at: made, lives: false, is_now: true });
      assert.equal(await update(`${key} = $1, ${by} = 7, state = 'in_use'`, wrapped), isDestroyed);
      assert.equal(await update("destroyed_at = '2020-01-01'"), isDestroyed);
    }
  });
});

test('key store: each table has its triggers, and the owner has their functions [LD-177]', () => {
  // The letter O says that a trigger is on for every session of a role that is no superuser.
  const found = server.sql(
    keys,
    `SELECT c.relname || ' ' || t.tgname || ' ' || t.tgenabled::text || ' ' || pg_get_userbyid(p.proowner)
       FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_proc p ON p.oid = t.tgfoid
      WHERE NOT t.tgisinternal ORDER BY 1`,
  );
  assert.deepEqual(
    found.split('\n'),
    ['leaf_key', 'object_key', 'wrapping_key'].flatMap((table) =>
      ['begins', 'changes', ...(table === 'wrapping_key' ? ['of_one_firm'] : []), 'stays'].map(
        (name) => `${table} ${table}_${name} O rcm_owner_keys`,
      ),
    ),
  );
});
