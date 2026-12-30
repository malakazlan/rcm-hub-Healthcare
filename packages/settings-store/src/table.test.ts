import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { openDatabase, type Database, type Transaction } from '@rcm/data';
import { startServer } from '@rcm/test-db';
import { productDatabase, productPooler, tables } from '@rcm/test-product';
import {
  a1,
  a2,
  b1,
  codeOf,
  firmA,
  firmB,
  firmsSql,
  insideOf,
  nowhere,
  people,
  tokenOf,
  type Person,
} from './test-support/firms.ts';

const server = startServer();
let name: string;
let db: Database;
let inside: ReturnType<typeof insideOf>;
before(async () => {
  name = await productDatabase(server);
  server.sql(name, firmsSql);
  const pooler = await productPooler(server);
  db = openDatabase({
    connectionString: pooler.url(name, 'rcm_application'),
    tables,
    connections: 2,
  });
  inside = insideOf(db);
});
after(async () => {
  await db.end();
  server.stop();
});

type Row = Record<string, string | number | boolean | null>;
/** A right first row of the first firm, as the application writes it. */
const right: Row = {
  firm_id: firmA,
  key: 'sample.word',
  practice_id: null,
  value: 'invented',
  version: 1,
  replaced_version: 0,
  weakens: false,
  reason: 'an invented reason',
};

const insert = (tx: Transaction, more: Row): Promise<unknown[]> => {
  const row = { ...right, ...more };
  const columns = Object.keys(row);
  return tx.query(
    `INSERT INTO settings.setting (${columns.join(', ')})
     VALUES (${columns.map((_, index) => `$${String(index + 1)}`).join(', ')})`,
    Object.values(row),
  );
};
const undo = new Error('undone');
/** What the database says to rows added in one transaction, of which nothing is kept. */
async function tried(who: Person, ...rows: Row[]): Promise<string> {
  try {
    return await codeOf(
      inside(who, async (tx) => {
        for (const row of rows) await insert(tx, row);
        throw undo;
      }),
    );
  } catch (error) {
    if (error === undo) return 'taken';
    throw error;
  }
}

/** What the database says to a row that the superuser adds: its rules, without the rights. */
function bySuperuser(more: Row): string {
  const row: Row = { ...right, written_by: 'person', set_by: people.admin.account, ...more };
  const texts = Object.values(row).map((value) => (value === null ? 'NULL' : `'${String(value)}'`));
  const [code = '', said = ''] = server
    .script(
      name,
      'postgres',
      `BEGIN;
       INSERT INTO settings.setting (${Object.keys(row).join(', ')}) VALUES (${texts.join(', ')});
       \\echo :SQLSTATE
       \\echo :LAST_ERROR_MESSAGE
       ROLLBACK;`,
    )
    .split('\n');
  return code === '00000' ? 'taken' : `${code} ${/constraint "(\w+)"/.exec(said)?.[1] ?? ''}`;
}

test('settings table: a row stands in the firm of the scope and in a practice it holds [NFR-ISO, SR-P2-014]', async () => {
  const [denied, unknown] = ['42501', '23503 setting_practice'];
  assert.equal(await tried('admin', {}), 'taken');
  assert.equal(await tried('admin', { practice_id: a1 }), 'taken');
  assert.equal(await tried('staff', { practice_id: a1 }), 'taken');
  // A value of the firm is changed by whoever holds the permission, whatever the practices.
  assert.equal(await tried('staff', {}), 'taken');
  assert.equal(await tried('staff', { practice_id: a2 }), denied);
  assert.equal(await tried('staff', { practice_id: b1 }), denied);
  assert.equal(await tried('admin', { firm_id: firmB }), denied);
  assert.equal(await tried('admin', { firm_id: firmB, practice_id: b1 }), denied);
  // Who holds every practice of the firm holds none of another: as if it did not exist.
  assert.equal(await tried('admin', { practice_id: b1 }), unknown);
  assert.equal(await tried('admin', { practice_id: nowhere }), unknown);
  // Without a scope nothing is added.
  assert.equal(
    server.script(
      name,
      'rcm_application',
      `INSERT INTO settings.setting (firm_id, key, value, version, replaced_version, weakens, reason)
       VALUES ('${firmA}', 'sample.word', 'invented', 1, 0, false, 'an invented reason');
       \\echo :SQLSTATE`,
    ),
    denied,
  );

  // And the same rows are read by the same people.
  const kept = [
    { reason: 'of the firm' },
    { practice_id: a1, reason: 'of the first practice' },
    { practice_id: a2, reason: 'of the second practice' },
  ];
  await inside('admin', async (tx) => {
    for (const row of kept) await insert(tx, { ...row, key: 'sample.seen' });
  });
  await inside('elsewhere', (tx) =>
    insert(tx, {
      firm_id: firmB,
      key: 'sample.seen',
      reason: 'of the other firm',
    }),
  );
  const read = "SELECT reason FROM settings.setting WHERE key = 'sample.seen' ORDER BY reason";
  const seen = async (who: Person): Promise<string[]> =>
    (await inside(who, (tx) => tx.query<{ reason: string }>(read))).map((row) => row.reason);
  const [ofFirm, ofFirst, ofSecond] = [
    'of the firm',
    'of the first practice',
    'of the second practice',
  ];
  assert.deepEqual(await seen('admin'), [ofFirm, ofFirst, ofSecond]);
  assert.deepEqual(await seen('staff'), [ofFirm, ofFirst]);
  assert.deepEqual(await seen('elsewhere'), ['of the other firm']);
  assert.equal(server.script(name, 'rcm_application', `${read};`), '');
  // The login that only reads sees what the scope sees.
  const byEmergency = (who: Person): string =>
    server.script(
      name,
      'postgres',
      `BEGIN;
       \\o /dev/null
       SELECT * FROM platform.scope_begin('${tokenOf(who)}');
       \\o
       SET LOCAL ROLE rcm_emergency;
       ${read};
       ROLLBACK;`,
    );
  assert.equal(byEmergency('staff'), [ofFirm, ofFirst].join('\n'));
  assert.equal(byEmergency('elsewhere'), 'of the other firm');
});

test('settings table: a row that says less or more than a value set by somebody is refused [GR-06, SR-P6-09]', async () => {
  const check = (name: string): string => `23514 setting_${name}`;
  const refused: [Row, string][] = [
    [{ key: 'ab' }, check('key')],
    [{ key: `a${'b'.repeat(100)}` }, check('key')],
    [{ key: 'Sample.word' }, check('key')],
    [{ key: 'sample word' }, check('key')],
    [{ key: '1sample' }, check('key')],
    [{ key: 'sample.word\n' }, check('key')],
    [{ value: '' }, check('value')],
    [{ value: 'é'.repeat(2001) }, check('value')],
    [{ version: 0, replaced_version: -1 }, check('version_number')],
    [{ version: 1_000_001, replaced_version: 1_000_000 }, check('version_number')],
    [{ version: 2 ** 31 - 1, replaced_version: 2 ** 31 - 2 }, check('version_number')],
    [{ version: 1, replaced_version: 1 }, check('replaced_version')],
    [{ version: 3, replaced_version: 1 }, check('replaced_version')],
    [{ reason: '' }, check('reason')],
    [{ reason: 'é'.repeat(1001) }, check('reason')],
    [{ key: null }, '23502'],
    [{ value: null }, '23502'],
    [{ version: null }, '23502'],
    [{ replaced_version: null }, '23502'],
    [{ weakens: null }, '23502'],
    [{ reason: null }, '23502'],
  ];
  for (const [row, expected] of refused) {
    assert.equal(await tried('admin', row), expected, JSON.stringify(row).slice(0, 80));
  }
  assert.equal(
    await tried(
      'admin',
      { key: 'abc', value: 'v', reason: 'r' },
      { key: 'a_1.b', value: 'é'.repeat(2000), reason: 'é'.repeat(1000) },
      { key: 'b'.repeat(100) },
      { key: 'sample.next', weakens: true },
    ),
    'taken',
  );
});

test('settings table: who set a value is the account of the scope, and nobody says otherwise [GR-06, FR-P6-005]', async () => {
  // Said by the database: the application cannot say it at all, not even as it is.
  for (const more of [
    { written_by: 'release' },
    { written_by: 'release', set_by: null },
    { set_by: people.staff.account },
    { set_by: people.elsewhere.account },
    { set_by: nowhere },
    { set_by: null },
    { written_by: 'person' },
    { set_by: people.admin.account },
  ]) {
    assert.equal(await tried('admin', more), '42501', JSON.stringify(more));
  }
  for (const who of ['admin', 'staff'] as const) {
    const rows = await inside(who, async (tx) => {
      await insert(tx, { key: `sample.by_${who}` });
      return tx.query('SELECT written_by, set_by FROM settings.setting WHERE key = $1', [
        `sample.by_${who}`,
      ]);
    });
    assert.deepEqual(rows, [{ written_by: 'person', set_by: people[who].account }], who);
  }

  // And whoever may say it one day, a later step of a release, is held to what makes sense.
  const [rule, account] = ['23514 setting_set_by', '23503 setting_account'];
  assert.equal(bySuperuser({}), 'taken');
  assert.equal(bySuperuser({ written_by: 'release', set_by: null }), 'taken');
  assert.equal(bySuperuser({ written_by: 'release' }), rule);
  assert.equal(bySuperuser({ set_by: null }), rule);
  assert.equal(bySuperuser({ written_by: 'system', set_by: null }), '23514 setting_written_by');
  assert.equal(bySuperuser({ written_by: null }), '23502 ');
  assert.equal(bySuperuser({ set_by: people.elsewhere.account }), account);
  assert.equal(bySuperuser({ set_by: nowhere }), account);
});

test('settings table: one row for each version of a value, of the firm and of a practice [FR-P6-005]', async () => {
  const twice = '23505 setting_version';
  assert.equal(await tried('admin', {}, {}), twice);
  assert.equal(await tried('admin', { practice_id: a1 }, { practice_id: a1 }), twice);
  // Another target, another key or the next version is another row.
  assert.equal(
    await tried(
      'admin',
      {},
      { practice_id: a1 },
      { practice_id: a2 },
      { key: 'sample.other' },
      { version: 2, replaced_version: 1 },
    ),
    'taken',
  );
  assert.equal(
    server.sql(
      name,
      `SELECT string_agg(pg_get_indexdef(indexrelid), E'\\n' ORDER BY indexrelid::regclass::text)
         FROM pg_index WHERE indrelid = 'settings.setting'::regclass`,
    ),
    [
      'CREATE UNIQUE INDEX setting_pkey ON settings.setting USING btree (id)',
      'CREATE UNIQUE INDEX setting_version ON settings.setting USING btree (firm_id, key, target, version)',
    ].join('\n'),
  );
});

test('settings table: a version follows the one before it, of the same key and target [FR-P6-005, GR-06]', async () => {
  const missing = '23503 setting_previous';
  const at = (version: number): Row => ({ version, replaced_version: version - 1 });
  // On an empty key only the first, up to the highest there may be.
  for (const version of [2, 5, 7, 1_000_000]) {
    assert.equal(await tried('admin', at(version)), missing, String(version));
    assert.equal(await tried('admin', { ...at(version), practice_id: a1 }), missing);
  }
  assert.equal(await tried('admin', at(1), at(2), at(3)), 'taken');
  assert.equal(await tried('admin', at(1), at(3)), missing);
  assert.equal(await tried('admin', at(1), { ...at(2), key: 'sample.other' }), missing);
  // The first of one target does not let in the second of another.
  const [ofA1, ofA2] = [{ practice_id: a1 }, { practice_id: a2 }];
  assert.equal(await tried('admin', { ...at(1), ...ofA1 }, { ...at(2), ...ofA1 }), 'taken');
  assert.equal(await tried('admin', { ...at(1), ...ofA1 }, at(2)), missing);
  assert.equal(await tried('admin', { ...at(1), ...ofA1 }, { ...at(2), ...ofA2 }), missing);
  assert.equal(await tried('admin', at(1), { ...at(2), ...ofA1 }), missing);
  // Nor that of another firm, which is kept while this is asked.
  await inside('elsewhere', (tx) => insert(tx, { firm_id: firmB, key: 'sample.first' }));
  assert.equal(await tried('admin', { ...at(2), key: 'sample.first' }), missing);
  // What it follows is worked out by the database, and nobody states it.
  for (const more of [{ target: firmA }, { target: a1 }, { previous: 1 }, { previous: null }]) {
    assert.equal(await tried('admin', more), '428C9', JSON.stringify(more));
    assert.equal(bySuperuser(more), '428C9 ', JSON.stringify(more));
  }
});

test('settings table: it only grows, whoever is signed in to the database [GR-06, FR-P6-005]', async () => {
  await inside('admin', (tx) => insert(tx, { key: 'sample.kept' }));
  const rows = (): string => server.sql(name, 'SELECT t::text FROM settings.setting t ORDER BY id');
  const kept = rows();
  assert.notEqual(kept, '');
  const logins = [
    'rcm_application',
    'rcm_emergency',
    'rcm_job_bulk',
    'rcm_job_interactive',
    'rcm_job_normal',
    'rcm_migration',
    'rcm_queue',
    'rcm_resolve',
    'rcm_sign_in',
  ];
  assert.equal(
    server.sql(
      name,
      "SELECT string_agg(rolname, ' ' ORDER BY rolname) FROM pg_roles WHERE rolcanlogin AND rolname ~ '^rcm_'",
    ),
    logins.join(' '),
  );
  const values = `'${firmA}', 'sample.word', 'invented', 1, 0, false, 'an invented reason'`;
  const columns = 'firm_id, key, value, version, replaced_version, weakens, reason';
  const writes = [
    "UPDATE settings.setting SET value = 'another'",
    'UPDATE settings.setting SET reason = reason',
    'DELETE FROM settings.setting',
    'TRUNCATE settings.setting',
    `INSERT INTO settings.setting (${columns}, in_force_from) VALUES (${values}, clock_timestamp())`,
    `INSERT INTO settings.setting (${columns}, id) VALUES (${values}, uuidv7())`,
    // Of these the application alone may do the next, and only in its firm.
    `INSERT INTO settings.setting (${columns}) VALUES (${values})`,
  ];
  for (const login of logins) {
    const expected = writes.map((_, index) =>
      login === 'rcm_application' && index === writes.length - 1 ? '00000' : '42501',
    );
    // As the superuser that becomes the login inside the transaction, so that each of them
    // has a scope and one that only reads by default may ask to write: the right is the wall.
    assert.deepEqual(
      server
        .script(
          name,
          'postgres',
          `BEGIN;
           \\o /dev/null
           SELECT * FROM platform.scope_begin('${tokenOf('admin')}');
           \\o
           SET LOCAL ROLE ${login};
           ${writes
             .map(
               (write) => `SAVEPOINT one; ${write}; \\echo :SQLSTATE\nROLLBACK TO SAVEPOINT one;`,
             )
             .join('\n')}
           ROLLBACK;`,
        )
        .split('\n'),
      expected,
      login,
    );
  }
  assert.equal(rows(), kept);

  // Every right on the table, by hand.
  assert.equal(
    server.sql(
      name,
      `SELECT string_agg(grantee || ' ' || privilege_type || ' ' || columns, E'\\n' ORDER BY grantee, privilege_type)
         FROM (SELECT grantee, privilege_type, string_agg(column_name, ',' ORDER BY column_name) AS columns
                 FROM information_schema.column_privileges
                WHERE table_schema = 'settings' AND grantee <> 'rcm_owner_tables'
                GROUP BY grantee, privilege_type) t`,
    ),
    [
      'rcm_application INSERT firm_id,key,practice_id,reason,replaced_version,value,version,weakens',
      'rcm_application SELECT firm_id,id,in_force_from,key,practice_id,previous,reason,replaced_version,set_by,target,value,version,weakens,written_by',
      'rcm_emergency SELECT firm_id,id,in_force_from,key,practice_id,previous,reason,replaced_version,set_by,target,value,version,weakens,written_by',
    ].join('\n'),
  );
});

test('settings table: a value is in force from the moment it is written, by the clock of the database [GR-06]', async () => {
  const [row] = await inside('admin', async (tx) => {
    await tx.query('SELECT 1');
    await insert(tx, { key: 'sample.clock' });
    await insert(tx, { key: 'sample.clock', version: 2, replaced_version: 1 });
    return tx.query<{ versions: number[]; is_right: boolean }>(
      `SELECT array_agg(version ORDER BY in_force_from) AS versions,
              min(in_force_from) > transaction_timestamp()
                AND count(DISTINCT in_force_from) = 2
                AND max(in_force_from) < clock_timestamp() AS is_right
         FROM settings.setting WHERE key = 'sample.clock'`,
    );
  });
  assert.deepEqual(row, { versions: [1, 2], is_right: true });
});

test('settings table: its declaration, and the action of a change [FR-P6-002, NFR-ISO]', () => {
  const declared = tables.find(({ name }) => name === 'settings.setting');
  assert.ok(declared);
  // No row of it is locked: no login holds the right that a lock asks for.
  assert.deepEqual(declared, {
    name: 'settings.setting',
    kind: 'fact',
    shape: { by: 'practice', firmRows: true },
    rights: { rcm_application: ['SELECT', 'INSERT'], rcm_emergency: ['SELECT'] },
    writableColumns: [
      'firm_id',
      'key',
      'practice_id',
      'value',
      'version',
      'replaced_version',
      'weakens',
      'reason',
    ],
    dataClass: 'C3',
    erase: { with: 'firm' },
    export: true,
    text: { key: 'code', value: 'person', reason: 'person', written_by: 'code' },
  });
  assert.equal(
    server.sql(name, "SELECT code, class, detail_keys FROM audit.action WHERE code ~ '^setting'"),
    'setting.change|change|{key,version,replaced_version,weakens}',
  );
});
