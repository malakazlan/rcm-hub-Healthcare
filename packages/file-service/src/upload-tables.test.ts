import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { openDatabase, type Database, type Transaction } from '@rcm/data';
import { startServer } from '@rcm/test-db';
import { productDatabase, productPooler, tables } from '@rcm/test-product';
import { codeOf } from './test-support/firms.ts';
import {
  a1,
  a2,
  b1,
  firmA,
  firmB,
  nowhere,
  people,
  tokenOf,
  uploadsSql,
  type Person,
} from './test-support/uploads.ts';

const server = startServer();
let name: string;
let db: Database;
before(async () => {
  name = await productDatabase(server);
  server.sql(name, uploadsSql);
  const pooler = await productPooler(server);
  db = openDatabase({
    connectionString: pooler.url(name, 'rcm_application'),
    tables,
    connections: 3,
  });
});
beforeEach(() => {
  server.sql(
    name,
    `DELETE FROM files.received_file; DELETE FROM files.received_file_live_key;
     DELETE FROM files.upload; DELETE FROM files.stored_object;`,
  );
});
after(async () => {
  await db.end();
  server.stop();
});

const inside = async <T>(who: Person, work: (tx: Transaction) => Promise<T>): Promise<T> => {
  const answer = await db.inScope(tokenOf(who), work);
  assert.ok(answer.opened, `${who} did not open`);
  return answer.value;
};
const said = (who: Person, text: string, values: unknown[] = []): Promise<string> =>
  codeOf(inside(who, (tx) => tx.query(text, values)));
/** Asks for the exit code of the superuser's psql: the constraint that refused, or nothing. */
function refusedBy(sql: string): string | null {
  try {
    server.sql(name, `BEGIN; ${sql}; ROLLBACK;`);
    return null;
  } catch (error) {
    return /constraint "(\w+)"|column "(\w+)"/.exec(String(error))?.slice(1).find(Boolean) ?? '';
  }
}

const uploadId = '0193a000-0000-7000-8000-000000000e01';
const objectId = '0193a000-0000-7000-8000-000000000e02';
const fileId = '0193a000-0000-7000-8000-000000000e03';
const keyId = '0193a000-0000-7000-8000-000000000e04';
const keyed = `\\x01${'cd'.repeat(32)}`;
const plain = `\\x${'ab'.repeat(32)}`;

const insertOf = (table: string, row: Record<string, string | number | null>): string =>
  `INSERT INTO ${table} (${Object.keys(row).join(', ')})
   VALUES (${Object.values(row)
     .map((value) => (value === null ? 'NULL' : `'${String(value)}'`))
     .join(', ')})`;
const addUpload = (id = uploadId, more = {}): string => {
  const row = {
    id,
    firm_id: firmA,
    account_id: people.biller.account,
    practice_id: a1,
    declared_size: '3',
    bytes_stored: '3',
    ...more,
  };
  return insertOf('files.upload', row);
};
const addObject = (id = objectId, firm: string = firmA): string =>
  `INSERT INTO files.stored_object (id, firm_id, owner_type, owner_id, object_token, size, content_hash, key_reference)
   VALUES ('${id}', '${firm}', 'received_file', '${fileId}', gen_random_uuid(), 31, '${plain}', gen_random_uuid())`;

test('upload table: a row is of the one who began it, and of a practice of the firm [SR-P4-022, NFR-ISO]', async () => {
  const add = 'INSERT INTO files.upload (practice_id, declared_size) VALUES ($1, 10)';
  assert.equal(await said('biller', add, [a1]), 'taken');
  assert.equal(await said('biller', add, [b1]), '23503 upload_practice');
  assert.equal(await said('biller', add, [nowhere]), '23503 upload_practice');
  const named = 'INSERT INTO files.upload (firm_id, account_id, practice_id, declared_size)';
  const { biller, colleague, elsewhere } = people;
  assert.equal(
    await said('biller', `${named} VALUES ($1, $2, $3, 10)`, [firmA, biller.account, a2]),
    'taken',
  );
  for (const [firm, account, practice] of [
    [firmA, colleague.account, a1],
    [firmB, elsewhere.account, b1],
  ]) {
    assert.equal(
      await said('biller', `${named} VALUES ($1, $2, $3, 10)`, [firm, account, practice]),
      '42501',
    );
  }
  const seen = (who: Person): Promise<unknown[]> =>
    inside(who, (tx) => tx.query('SELECT id FROM files.upload'));
  assert.equal((await seen('biller')).length, 2);
  for (const who of ['colleague', 'lead', 'elsewhere'] as const) {
    assert.deepEqual(await seen(who), [], who);
    assert.deepEqual(
      await inside(who, (tx) => tx.query('UPDATE files.upload SET bytes_stored = 1 RETURNING id')),
      [],
    );
  }
  assert.equal(await said('biller', 'DELETE FROM files.upload'), '42501');
});

test('upload table: it begins open for 24 hours, and each rule of a column holds [ST-P4-006, ST-P4-007]', async () => {
  const [row] = await inside('biller', (tx) =>
    tx.query<Record<string, unknown>>(
      `INSERT INTO files.upload (practice_id, declared_size) VALUES ($1, 209715200)
       RETURNING *, extract(epoch FROM expires_at - started_at)::integer AS seconds`,
      [a1],
    ),
  );
  assert.ok(row);
  assert.equal(row.seconds, 86_400);
  const { state, bytes_stored, ended_at, received_file_id, firm_id, account_id } = row;
  assert.deepEqual(
    { state, bytes_stored, ended_at, received_file_id, firm_id, account_id },
    {
      state: 'open',
      bytes_stored: '0',
      ended_at: null,
      received_file_id: null,
      firm_id: firmA,
      account_id: people.biller.account,
    },
  );
  const now = '2027-01-15T00:00:00Z';
  for (const [constraint, more] of [
    ['upload_declared_size', { declared_size: 0, bytes_stored: 0 }],
    ['upload_declared_size', { declared_size: 209_715_201 }],
    ['upload_bytes_stored', { bytes_stored: 4 }],
    ['upload_bytes_stored', { bytes_stored: -1 }],
    ['upload_state', { state: 'done', ended_at: now }],
    ['upload_ended_at', { state: 'cancelled' }],
    ['upload_ended_at', { ended_at: now }],
    ['upload_received_file', { state: 'complete', ended_at: now }],
    ['upload_received_file', { state: 'expired', ended_at: now, received_file_id: fileId }],
    ['practice_id', { practice_id: null }],
  ] as const) {
    assert.equal(refusedBy(addUpload(uploadId, more)), constraint);
  }
  for (const more of [
    {},
    { state: 'expired', ended_at: now },
    { state: 'complete', ended_at: now, received_file_id: fileId },
  ]) {
    assert.equal(refusedBy(addUpload(uploadId, more)), null);
  }
  const done = { state: 'complete', ended_at: now, received_file_id: fileId };
  assert.equal(
    refusedBy(`${addUpload(uploadId, done)}; ${addUpload(nowhere, done)}`),
    'upload_received_file_once',
  );
  // What was begun stays: neither its size, nor its practice, nor its times are changed.
  for (const column of ['declared_size', 'practice_id', 'account_id', 'started_at']) {
    assert.equal(await said('biller', `UPDATE files.upload SET ${column} = ${column}`), '42501');
  }
});

test('receipt: no login role reads or writes files.received_file; the function alone does [SR-P4-029]', () => {
  const statements = (table: string): string[] => [
    `SELECT 1 FROM ${table}`,
    `INSERT INTO ${table} (firm_id) VALUES ('${firmA}')`,
    `UPDATE ${table} SET firm_id = firm_id`,
    `DELETE FROM ${table}`,
  ];
  for (const role of ['rcm_application', 'rcm_emergency']) {
    for (const table of ['files.received_file', 'files.received_file_live_key']) {
      for (const statement of statements(table)) {
        // A superuser takes on the role, so that nothing but its rights is asked.
        assert.throws(
          () => server.sql(name, `SET ROLE ${role}; ${statement}`),
          /permission denied for (?:table|schema)/,
          `${role}: ${statement}`,
        );
      }
    }
  }
  const ofTheCheck = (does: string): string =>
    `check_${does} rcm_owner_files true search_path=pg_catalog, pg_temp rcm_job_normal,rcm_owner_files`;
  const ofTheReading = (does: string): string =>
    `${does} rcm_owner_files true search_path=pg_catalog, pg_temp rcm_job_normal,rcm_owner_files`;
  const ofAPerson = (does: string): string =>
    `${does} rcm_owner_files true search_path=pg_catalog, pg_temp rcm_application,rcm_owner_files`;
  const ofItsOwner = (does: string): string =>
    `${does} rcm_owner_files false search_path=pg_catalog, pg_temp rcm_owner_files`;
  assert.equal(
    server.sql(
      name,
      `SELECT string_agg(proname || ' ' || pg_get_userbyid(proowner) || ' ' || prosecdef::text || ' '
                || coalesce(array_to_string(proconfig, ','), '-') || ' '
                || (SELECT string_agg(grantee::regrole::text, ',' ORDER BY grantee::regrole::text)
                      FROM aclexplode(proacl) WHERE privilege_type = 'EXECUTE'), E'\\n' ORDER BY proname)
         FROM pg_proc WHERE pronamespace = 'files'::regnamespace`,
    ),
    [
      ofItsOwner('area_in_page'),
      'area_turned rcm_owner_files false search_path=pg_catalog, pg_temp rcm_owner_files',
      ...['begin', 'fail'].map(ofTheCheck),
      'check_held rcm_owner_files false search_path=pg_catalog, pg_temp rcm_owner_files',
      ofTheCheck('object'),
      'check_practice rcm_owner_files false search_path=pg_catalog, pg_temp rcm_owner_files',
      ...['refuse', 'seal', 'wait'].map(ofTheCheck),
      'end_live_key rcm_owner_files false search_path=pg_catalog, pg_temp rcm_owner_files',
      ofAPerson('erasure_due'),
      'file_give_up rcm_owner_files true search_path=pg_catalog, pg_temp rcm_application,rcm_owner_files',
      ofAPerson('flag_resolve'),
      ofAPerson('flags_of'),
      'hold_guard rcm_owner_tables false search_path=pg_catalog, pg_temp rcm_owner_tables',
      'hold_lock rcm_owner_files false search_path=pg_catalog, pg_temp rcm_owner_files',
      ofAPerson('hold_set'),
      'holds_copy rcm_owner_files false search_path=pg_catalog, pg_temp rcm_owner_files',
      ofAPerson('holds_of'),
      'kind_decide rcm_owner_files true search_path=pg_catalog, pg_temp rcm_application,rcm_owner_files',
      'kind_guard rcm_owner_tables false search_path=pg_catalog, pg_temp rcm_owner_tables',
      'kind_held rcm_owner_files false search_path=pg_catalog, pg_temp rcm_owner_files',
      'kind_move rcm_owner_files false search_path=pg_catalog, pg_temp rcm_owner_files',
      'kind_propose rcm_owner_files true search_path=pg_catalog, pg_temp rcm_job_normal,rcm_owner_files',
      ofItsOwner('mask_allowed'),
      ...['confirm', 'correct'].map((does) => ofAPerson(`mask_${does}`)),
      ...['covers', 'drop'].map((does) => ofItsOwner(`mask_${does}`)),
      ofAPerson('mask_enlarge'),
      ofItsOwner('mask_in_place'),
      ofAPerson('mask_mark'),
      ...['of', 'page', 'part_visible', 'put', 'settle'].map((does) => ofItsOwner(`mask_${does}`)),
      ofAPerson('masks_of'),
      'object_record rcm_owner_files true search_path=pg_catalog, pg_temp rcm_job_normal,rcm_owner_files',
      ofAPerson('page_keep_masked'),
      'page_mask_guard rcm_owner_tables false search_path=pg_catalog, pg_temp rcm_owner_tables',
      ofAPerson('page_open'),
      'part_download rcm_owner_files true search_path=pg_catalog, pg_temp rcm_application,rcm_owner_files',
      // The gate and its two parts are parsed when they are made, and find no name later.
      'part_in_scope rcm_owner_files false - rcm_owner_files',
      'part_open rcm_owner_files true search_path=pg_catalog, pg_temp rcm_application,rcm_owner_files',
      ...['remove', 'restore'].map(
        (does) =>
          `part_${does} rcm_owner_files true search_path=pg_catalog, pg_temp rcm_application,rcm_owner_files`,
      ),
      'part_visible rcm_owner_files false - rcm_owner_files',
      ...['count', 'list'].map(
        (does) =>
          `parts_${does} rcm_owner_files true search_path=pg_catalog, pg_temp rcm_application,rcm_owner_files`,
      ),
      ...['read_begin', 'read_fail'].map(ofTheReading),
      'read_held rcm_owner_files false search_path=pg_catalog, pg_temp rcm_owner_files',
      ofTheReading('read_object'),
      ofAPerson('read_release'),
      ofTheReading('read_store'),
      'receipt_held rcm_owner_files false search_path=pg_catalog, pg_temp rcm_owner_files',
      'receive_file rcm_owner_files true search_path=pg_catalog, pg_temp rcm_application,rcm_owner_files',
      'removal_allowed rcm_owner_files false search_path=pg_catalog, pg_temp rcm_owner_files',
      'removal_firm rcm_owner_files false search_path=pg_catalog, pg_temp rcm_owner_files',
      'removals_of rcm_owner_files true search_path=pg_catalog, pg_temp rcm_application,rcm_owner_files',
      'restricted_permission rcm_owner_files false - rcm_owner_files',
      'retention_guard rcm_owner_tables false search_path=pg_catalog, pg_temp rcm_owner_tables',
      'retention_in_force rcm_owner_tables false search_path=pg_catalog, pg_temp rcm_owner_tables',
      ...['lengthen', 'versions', 'years'].map((does) => ofAPerson(`retention_${does}`)),
      'stored_object_state_guard rcm_owner_tables false search_path=pg_catalog, pg_temp rcm_owner_tables',
      ofTheReading('text_object_record'),
      'text_version_in_force rcm_owner_tables false search_path=pg_catalog, pg_temp rcm_owner_tables',
      'ticket_issue rcm_owner_files true search_path=pg_catalog, pg_temp rcm_application,rcm_owner_files',
      'ticket_take rcm_owner_files true search_path=pg_catalog, pg_temp rcm_application,rcm_owner_files',
      'upload_bytes_awaited rcm_owner_files true search_path=pg_catalog, pg_temp rcm_application,rcm_owner_files',
    ].join('\n'),
  );
});

const receive = (who: Person, more: Partial<Record<string, unknown>> = {}) => {
  const given = {
    upload: uploadId,
    received_file: fileId,
    object: objectId,
    keyed_hash: keyed,
    content_hash: plain,
    size: 3,
    file_name: 'an invented name.pdf',
    ...more,
  };
  return inside(who, (tx) =>
    tx.query<Record<string, unknown>>(
      'SELECT * FROM files.receive_file($1, $2, $3, $4, $5, $6, $7)',
      Object.values(given),
    ),
  );
};

test('receipt: the function receives for the person of the scope, and only a whole open upload of theirs [SR-P4-029, SR-P4-022]', async () => {
  server.sql(name, `${addUpload()}; ${addObject()};`);
  // Without a scope nobody is known, and in the scope of another it is not theirs.
  assert.throws(
    () =>
      server.sql(
        name,
        `SET ROLE rcm_application;
         SELECT * FROM files.receive_file('${uploadId}', '${fileId}', '${objectId}', '${keyed}', '${plain}', 3, 'x')`,
      ),
    /a file is received under the scope of a person/,
  );
  for (const who of ['colleague', 'lead', 'elsewhere'] as const) {
    assert.equal(await codeOf(receive(who)), '55000', who);
  }
  assert.equal(await codeOf(receive('biller', { upload: nowhere })), '55000');
  assert.equal(await codeOf(receive('biller', { size: 2 })), '55000');
  server.sql(name, `UPDATE files.upload SET bytes_stored = 2`);
  assert.equal(await codeOf(receive('biller')), '55000');
  server.sql(
    name,
    `UPDATE files.upload SET bytes_stored = 3, state = 'cancelled', ended_at = now()`,
  );
  assert.equal(await codeOf(receive('biller')), '55000');
  assert.equal(server.sql(name, 'SELECT count(*) FROM files.received_file_live_key'), '0');

  server.sql(name, `UPDATE files.upload SET state = 'open', ended_at = NULL`);
  const [row] = await receive('biller');
  assert.ok(row);
  assert.equal(row.outcome, 'received');
  assert.equal(
    server.sql(
      name,
      `SELECT concat_ws(' ', f.firm_id, f.receipt_id = '${String(row.receipt)}', f.origin, f.origin_account_id,
                        f.file_name, f.size, f.state, f.version, f.erase_when_unheld,
                        f.earlier_receipt_id IS NULL, f.object, k.firm_id, k.is_live)
         FROM files.received_file f JOIN files.received_file_live_key k ON k.id = f.receipt_id`,
    ),
    `${firmA} t upload ${people.biller.account} an invented name.pdf 3 received 1 f t ${objectId} ${firmA} t`,
  );
});

test('receipt: the functions serve a scope that the staff opened, and no other [SR-P4-029, LD-202]', () => {
  server.sql(name, `${addUpload()}; ${addObject()};`);
  // The scope of the biller in every way, but of this kind. A superuser writes it.
  const under = (kind: string, asks: string): string =>
    server.sql(
      name,
      `BEGIN;
       DO $$ BEGIN PERFORM platform.scope_write('${firmA}', '${people.biller.account}', '${kind}', 'person', true, '{}', '{}', '{}', ${['staff', 'portal', 'operator'].includes(kind) ? 'gen_random_uuid()' : 'NULL'}, 'sample.run'); END $$;
       SET LOCAL ROLE rcm_application;
       SELECT ${asks};
       ROLLBACK;`,
    );
  const receives = `(files.receive_file('${uploadId}', '${fileId}', '${objectId}', '${keyed}', '${plain}', 3, 'x')).outcome`;
  assert.match(under('staff', receives), /received/);
  for (const kind of ['portal', 'operator', 'job', 'platform', 'link']) {
    assert.throws(
      () => under(kind, receives),
      /a file is received under the scope of a person/,
      kind,
    );
  }
  server.sql(name, 'UPDATE files.upload SET bytes_stored = 1');
  assert.match(under('staff', 'files.upload_bytes_awaited()'), /\b2\b/);
  assert.match(under('job', 'files.upload_bytes_awaited()'), /\b0\b/);
});

test('receipt: an object of another firm makes no received file [FR-P4-050, NFR-ISO]', async () => {
  server.sql(name, `${addUpload()}; ${addObject(objectId, firmB)};`);
  assert.equal(await codeOf(receive('biller')), '23503 received_file_stored_object');
  assert.equal(
    await codeOf(receive('biller', { object: nowhere })),
    '23503 received_file_stored_object',
  );
});

test('receipt: one upload makes one receipt, also when the function is called twice [FR-P4-006, SR-P4-029]', async () => {
  server.sql(name, `${addUpload()}; ${addObject()}; ${addObject(nowhere)};`);
  const twice = inside('biller', async (tx) => {
    const ask = (file: string, object: string, hash: string) =>
      tx.query('SELECT * FROM files.receive_file($1, $2, $3, $4, $5, 3, $6)', [
        ...[uploadId, file, object, hash, plain, 'x'],
      ]);
    await ask(fileId, objectId, keyed);
    // The upload is still open, and the bytes are said to be others.
    await ask(a1, nowhere, `\\x01${'ef'.repeat(32)}`);
  });
  assert.equal(await codeOf(twice), '23505 received_file_upload_once');
  await receive('biller');
  assert.equal(server.sql(name, 'SELECT upload_id FROM files.received_file'), uploadId);
});

test('receipt: a duplicate is told of the firm of the scope alone [FR-P4-039, NFR-ISO]', async () => {
  const more = { firm_id: firmB, account_id: people.elsewhere.account, practice_id: b1 };
  const [ofB, objectOfB, fileOfB] = [nowhere, a2, b1];
  server.sql(
    name,
    `${addUpload()}; ${addObject()}; ${addUpload(ofB, more)}; ${addObject(objectOfB, firmB)};`,
  );
  // One keyed hash in two firms: no two keys give it, and the wall does not rest on that.
  const given = { upload: ofB, received_file: fileOfB, object: objectOfB };
  assert.equal((await receive('biller'))[0]?.outcome, 'received');
  assert.equal((await receive('elsewhere', given))[0]?.outcome, 'received');
  const [again] = await receive('elsewhere', { ...given, received_file: a1 });
  assert.deepEqual(
    [again?.outcome, again?.earlier_account],
    ['duplicate', people.elsewhere.account],
  );
});

test('receipt: each rule of a column of the two tables holds [FR-P4-003, FR-P4-005, FR-P4-006]', () => {
  const key = (more = ''): string =>
    `INSERT INTO files.received_file_live_key (id, firm_id, content_hash${more === '' ? '' : ', is_live'})
     VALUES ('${keyId}', '${firmA}', '${keyed}'${more})`;
  const another = (live: string): string =>
    `INSERT INTO files.received_file_live_key (firm_id, content_hash, is_live)
     VALUES ('${firmA}', '${keyed}', ${live})`;
  assert.equal(refusedBy(`${key()}; ${another('true')}`), 'received_file_live_key_live');
  assert.equal(refusedBy(`${key()}; ${another('false')}; ${another('false')}`), null);
  assert.equal(
    refusedBy(
      `INSERT INTO files.received_file_live_key (firm_id, content_hash) VALUES ('${firmA}', '${plain}')`,
    ),
    'received_file_live_key_content_hash',
  );
  // The same hash in another firm is another row of it.
  assert.equal(refusedBy(`${key()}; ${another('true').replace(firmA, firmB)}`), null);

  const file = (more: Record<string, string | number | null> = {}): string => {
    const row = {
      id: fileId,
      firm_id: firmA,
      receipt_id: keyId,
      content_hash: plain,
      size: 3,
      file_name: 'x',
      origin: 'upload',
      origin_account_id: people.biller.account,
      object: objectId,
      state: 'received',
      ...more,
    };
    return `${key()}; ${addObject()};
            ${insertOf('files.received_file', row)}`;
  };
  for (const [constraint, more] of [
    ['received_file_content_hash', { content_hash: keyed }],
    ['received_file_size', { size: 0 }],
    ['received_file_size', { size: 209_715_201 }],
    ['received_file_file_name', { file_name: '' }],
    ['received_file_file_name', { file_name: 'x'.repeat(256) }],
    ['received_file_origin', { origin: 'mail', origin_account_id: null }],
    ['received_file_origin_account', { origin_account_id: null }],
    ['received_file_origin_account', { origin: 'platform' }],
    ['received_file_state', { state: 'refused' }],
    ['received_file_receipt', { receipt_id: nowhere }],
    ['received_file_receipt', { firm_id: firmB, origin_account_id: people.elsewhere.account }],
    ['received_file_earlier_receipt', { earlier_receipt_id: nowhere }],
    ['received_file_account', { origin_account_id: people.elsewhere.account }],
  ] as const) {
    assert.equal(refusedBy(file(more)), constraint, JSON.stringify(more));
  }
  for (const more of [
    {},
    { size: 209_715_200, file_name: 'x'.repeat(255) },
    { file_name: null },
    { origin: 'platform', origin_account_id: null },
    { origin: 'client_user' },
    { state: 'being_erased' },
  ]) {
    assert.equal(refusedBy(file(more)), null, JSON.stringify(more));
  }
});

test('upload: what the open uploads of the firm still bring is counted, without those that are over [ST-P4-006]', async () => {
  const of = (n: number): string => `0193a000-0000-7000-8000-000000000f0${String(n)}`;
  const { colleague, elsewhere } = people;
  const awaited = (who: Person): Promise<unknown[]> =>
    inside(who, (tx) => tx.query('SELECT files.upload_bytes_awaited() AS bytes'));
  assert.deepEqual(await awaited('biller'), [{ bytes: '0' }]);
  server.sql(
    name,
    [
      addUpload(of(1), { declared_size: 100, bytes_stored: 40 }),
      addUpload(of(2), { declared_size: 7, bytes_stored: 0, account_id: colleague.account }),
      addUpload(of(3), {
        declared_size: 1000,
        state: 'cancelled',
        ended_at: '2027-01-15T00:00:00Z',
      }),
      addUpload(of(4), { declared_size: 1000, started_at: '2020-01-01T00:00:00Z' }),
      addUpload(of(5), {
        declared_size: 500,
        bytes_stored: 0,
        firm_id: firmB,
        account_id: elsewhere.account,
        practice_id: b1,
      }),
    ].join('; '),
  );
  // Of the whole firm, whoever asks, and of no other.
  assert.deepEqual(await awaited('biller'), [{ bytes: '67' }]);
  assert.deepEqual(await awaited('neighbour'), [{ bytes: '67' }]);
  assert.deepEqual(await awaited('elsewhere'), [{ bytes: '500' }]);
});

test('upload tables: their declarations are the ones written here [SR-P4-022, SR-P4-029, ADR-055]', () => {
  const door = {
    kind: 'editable',
    shape: { by: 'none' },
    rights: {},
    ownerReads: [{ owner: 'rcm_owner_files', columns: 'all' }],
    ownerChanges: ['rcm_owner_files'],
    dataClass: 'C4',
    erase: { with: 'firm' },
  };
  assert.deepEqual(
    tables.filter((table) =>
      /^files\.(?:upload|received|part|classification|retention|legal|ticket|refused)/.test(
        table.name,
      ),
    ),
    [
      {
        name: 'files.upload',
        kind: 'editable',
        shape: { by: 'account', column: 'account_id' },
        rights: { rcm_application: ['SELECT', 'INSERT', 'UPDATE'] },
        writableColumns: ['firm_id', 'account_id', 'practice_id', 'declared_size'],
        updatableColumns: ['bytes_stored', 'state', 'ended_at', 'received_file_id'],
        ownerReads: [{ owner: 'rcm_owner_files', columns: 'all' }],
        dataClass: 'C3',
        erase: { with: 'firm' },
        export: { not: 'an upload in progress is of the working of the server' },
        text: { state: 'code' },
        lockPlace: { place: 5, within: 0 },
      },
      {
        ...door,
        name: 'files.received_file_live_key',
        export: { not: 'a keyed hash of the working of the server' },
        text: { content_hash: 'secret' },
        lockPlace: { place: 5, within: 1 },
      },
      {
        ...door,
        name: 'files.received_file',
        export: { not: 'the sealed file is not exported; its parts are' },
        text: {
          content_hash: 'code',
          file_name: 'patient',
          origin: 'code',
          state: 'code',
          file_kind: 'code',
          reason: 'code',
        },
        lockPlace: { place: 5, within: 2 },
      },
      {
        ...door,
        name: 'files.part',
        export: true,
        text: {
          file_name: 'patient',
          transfer_trace_number: 'patient',
          origin: 'code',
          state: 'code',
          document_kind: 'code',
          file_kind: 'code',
          restricted_kind: 'code',
          reason: 'code',
          received_file_hash: 'secret',
          content_hash: 'code',
          byte_ranges: 'code',
          page_range: 'code',
        },
        lockPlace: { place: 5, within: 3 },
        triggers: {
          kind_guard:
            'CREATE TRIGGER kind_guard BEFORE UPDATE OF document_kind, restricted_kind ON files.part FOR EACH ROW EXECUTE FUNCTION files.kind_guard()',
        },
      },
      {
        ...door,
        name: 'files.classification_and_link',
        export: true,
        text: { subject: 'code', document_kind: 'code', state: 'code' },
        lockPlace: { place: 5, within: 4 },
      },
      {
        ...door,
        name: 'files.retention_rule',
        dataClass: 'C3',
        export: true,
        text: { document_kind: 'code', state: 'code' },
        triggers: {
          retention_in_force:
            "CREATE CONSTRAINT TRIGGER retention_in_force AFTER UPDATE ON files.retention_rule DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN ((old.state = 'in_force'::text)) EXECUTE FUNCTION files.retention_in_force()",
          retention_guard:
            'CREATE TRIGGER retention_guard BEFORE INSERT OR DELETE OR UPDATE ON files.retention_rule FOR EACH ROW EXECUTE FUNCTION files.retention_guard()',
        },
      },
      {
        ...door,
        name: 'files.legal_hold',
        export: true,
        text: { scope_kind: 'code', reason: 'patient', state: 'code' },
        triggers: {
          hold_guard:
            'CREATE TRIGGER hold_guard BEFORE INSERT OR DELETE OR UPDATE ON files.legal_hold FOR EACH ROW EXECUTE FUNCTION files.hold_guard()',
        },
      },
      {
        ...door,
        name: 'files.ticket',
        export: { not: 'a ticket is of the working of the server: its events are in the trail' },
        text: { ticket_hash: 'secret', file_hash: 'secret', purpose: 'code', state: 'code' },
      },
      {
        name: 'files.refused_file_record',
        kind: 'fact',
        shape: { by: 'none' },
        rights: {},
        ownerReads: [{ owner: 'rcm_owner_files', columns: 'all' }],
        ownerWrites: ['rcm_owner_files'],
        dataClass: 'C4',
        erase: { with: 'firm' },
        export: { not: 'a record of the working of the server, of a file that was not kept' },
        text: { content_hash: 'secret', reason: 'code' },
        lockPlace: { place: 5, within: 5 },
      },
    ],
  );
});
