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

const uuid = (tail: string): string => `cd000000-0000-4000-8000-0000000000${tail}`;
type Row = Record<string, string | number | null>;
/** A right row of the first firm, as the application writes it. */
const right: Row = {
  firm_id: firmA,
  practice_id: null,
  owner_type: 'received_file',
  owner_id: uuid('01'),
  object_token: uuid('02'),
  size: 28,
  content_hash: `\\x${'ab'.repeat(32)}`,
  key_reference: uuid('03'),
};
/** A second one that shares no value of a key with it. */
const another: Row = {
  ...right,
  object_token: uuid('12'),
  key_reference: uuid('13'),
};

const insert = (tx: Transaction, row: Row): Promise<Record<string, unknown>[]> => {
  const columns = Object.keys(row);
  return tx.query(
    `INSERT INTO files.stored_object (${columns.join(', ')})
     VALUES (${columns.map((_, index) => `$${String(index + 1)}`).join(', ')}) RETURNING *`,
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

test('stored object table: a row stands in the firm of the scope and in a practice it holds [NFR-ISO, SR-P2-014]', async () => {
  const [denied, unknown] = ['42501', '23503 stored_object_practice'];
  assert.equal(await tried('admin', right), 'taken');
  assert.equal(await tried('admin', { ...right, practice_id: a2 }), 'taken');
  assert.equal(await tried('staff', { ...right, practice_id: a1 }), 'taken');
  assert.equal(await tried('staff', right), 'taken');
  assert.equal(await tried('staff', { ...right, practice_id: a2 }), denied);
  assert.equal(await tried('admin', { ...right, firm_id: firmB }), denied);
  assert.equal(await tried('admin', { ...right, firm_id: firmB, practice_id: b1 }), denied);
  assert.equal(await tried('admin', { ...right, practice_id: b1 }), unknown);
  assert.equal(await tried('admin', { ...right, practice_id: nowhere }), unknown);
});

test('stored object table: each rule of a column holds [FR-P4-020]', async () => {
  const wrong: [string, Row][] = [
    ['stored_object_owner_type', { owner_type: 'ab' }],
    ['stored_object_owner_type', { owner_type: 'a'.repeat(41) }],
    ['stored_object_owner_type', { owner_type: 'Received_file' }],
    ['stored_object_owner_type', { owner_type: 'files.part' }],
    ['stored_object_owner_type', { owner_type: '1part' }],
    ['stored_object_size', { size: -1 }],
    ['stored_object_size', { size: 1_099_511_627_777 }],
    ['stored_object_content_hash', { content_hash: `\\x${'ab'.repeat(31)}` }],
    ['stored_object_content_hash', { content_hash: `\\x${'ab'.repeat(33)}` }],
  ];
  for (const [constraint, more] of wrong) {
    assert.equal(await tried('admin', { ...right, ...more }), `23514 ${constraint}`);
  }
  for (const more of [
    { owner_type: 'abc' },
    { owner_type: 'a'.repeat(40) },
    { size: 0 },
    { size: 1_099_511_627_776 },
  ]) {
    assert.equal(await tried('admin', { ...right, ...more }), 'taken');
  }
  for (const column of Object.keys(right)) {
    if (column === 'practice_id' || column === 'firm_id') continue;
    assert.equal(await tried('admin', { ...right, [column]: null }), '23502', column);
  }
});

test('stored object table: a token, a location and a key are of one object [SR-P4-024]', async () => {
  assert.equal(await tried('admin', right, another), 'taken');
  for (const [column, constraint] of [
    ['object_token', 'stored_object_object_token'],
    ['key_reference', 'stored_object_key_reference'],
  ] as const) {
    assert.equal(
      await tried('admin', right, { ...another, [column]: right[column] ?? null }),
      `23505 ${constraint}`,
    );
  }
});

test('stored object table: the database says where it is, which key wraps it, when it was stored and its state [FR-P4-020, SR-P4-024]', async () => {
  const [ofFirm, ofPractice] = await inside('admin', async (tx) => [
    ...(await insert(tx, right)),
    ...(await insert(tx, { ...another, practice_id: a1 })),
  ]);
  try {
    assert.equal(ofFirm?.wrapped_by, 'firm_key');
    assert.equal(ofPractice?.wrapped_by, 'practice_key');
    // The location is that of its token, and nobody states one, not even that.
    assert.equal(ofFirm.location, `cd/${uuid('02')}`);
    assert.equal(ofPractice.location, `cd/${uuid('12')}`);
    for (const location of [`cd/${uuid('02')}`, `cd/${uuid('99')}`, `../cd/${uuid('02')}`]) {
      assert.equal(await tried('admin', { ...right, location }), '428C9', location);
    }
    assert.deepEqual([ofFirm.state, ofFirm.last_checked_at], ['stored', null]);
    assert.ok(ofFirm.stored_at instanceof Date);
    for (const [column, value] of [
      ['wrapped_by', 'practice_key'],
      ['state', 'withheld'],
      ['stored_at', '2026-01-01T00:00:00Z'],
      ['last_checked_at', '2026-01-01T00:00:00Z'],
      ['id', uuid('04')],
    ] as const) {
      const code = await tried('admin', { ...right, [column]: value });
      assert.equal(code, column === 'wrapped_by' ? '428C9' : '42501', column);
    }

    // Of a row that is there its state and the time of its check change, and nothing else.
    const update = (set: string): Promise<string> =>
      codeOf(
        inside('admin', (tx) =>
          tx.query(`UPDATE files.stored_object SET ${set} WHERE id = $1`, [ofFirm.id]),
        ),
      );
    assert.equal(await update('last_checked_at = clock_timestamp()'), 'taken');
    assert.equal(await update("state = 'lost'"), '23514 stored_object_state');
    assert.equal(await update("state = 'withheld'"), 'taken');
    for (const column of [...Object.keys(right), 'id', 'stored_at']) {
      assert.equal(await update(`${column} = ${column}`), '42501', column);
    }
    assert.equal(
      await codeOf(inside('admin', (tx) => tx.query('DELETE FROM files.stored_object'))),
      '42501',
    );
  } finally {
    server.sql(name, 'DELETE FROM files.stored_object');
  }
});

test('stored object table: its declaration and its rights [FR-P4-020, NFR-ISO, ADR-055]', () => {
  assert.deepEqual(
    tables.find((table) => table.name === 'files.stored_object'),
    {
      name: 'files.stored_object',
      kind: 'editable',
      shape: { by: 'practice', firmRows: true },
      rights: { rcm_application: ['SELECT', 'INSERT', 'UPDATE'] },
      writableColumns: [
        'firm_id',
        'practice_id',
        'owner_type',
        'owner_id',
        'object_token',
        'size',
        'content_hash',
        'key_reference',
      ],
      updatableColumns: ['last_checked_at', 'state'],
      // Whose an object is, for the seal of a file, and what opens it for its check.
      ownerReads: [
        {
          owner: 'rcm_owner_files',
          columns: [
            ...['id', 'firm_id', 'practice_id', 'owner_type', 'owner_id'],
            ...['object_token', 'key_reference', 'content_hash', 'state'],
          ],
        },
      ],
      ownerWrites: ['rcm_owner_files'],
      // The image of a page of which more is covered now is discarded with that.
      ownerUpdates: [{ owner: 'rcm_owner_files', columns: ['state'] }],
      // And stays so.
      triggers: {
        stored_object_state_guard:
          'CREATE TRIGGER stored_object_state_guard BEFORE UPDATE ON files.stored_object FOR EACH ROW EXECUTE FUNCTION files.stored_object_state_guard()',
      },
      dataClass: 'C4',
      erase: { with: 'firm' },
      export: { not: 'the bytes leave with the record that owns them' },
      text: {
        owner_type: 'code',
        location: 'code',
        content_hash: 'code',
        wrapped_by: 'code',
        state: 'code',
      },
      lockPlace: { place: 5, within: 9 },
    },
  );
  // The store's own form and one row a location, whatever makes the column.
  assert.equal(
    server.sql(
      name,
      `SELECT string_agg(conname || ' ' || contype::text, ',' ORDER BY conname) FROM pg_constraint
        WHERE conrelid = 'files.stored_object'::regclass AND contype IN ('c', 'u') AND conname ~ 'location'`,
    ),
    'stored_object_location c,stored_object_location_once u',
  );
  assert.equal(
    server.sql(
      name,
      `SELECT string_agg(grantee || ' ' || privilege_type || ' ' || columns, E'\\n' ORDER BY grantee, privilege_type)
         FROM (SELECT grantee, privilege_type, string_agg(column_name, ',' ORDER BY column_name) AS columns
                 FROM information_schema.column_privileges
                WHERE table_schema = 'files' AND table_name = 'stored_object' AND grantee <> 'rcm_owner_tables'
                GROUP BY grantee, privilege_type) t`,
    ),
    [
      'rcm_application INSERT content_hash,firm_id,key_reference,object_token,owner_id,owner_type,practice_id,size',
      'rcm_application SELECT content_hash,firm_id,id,key_reference,last_checked_at,location,object_token,owner_id,owner_type,practice_id,size,state,stored_at,wrapped_by',
      'rcm_application UPDATE last_checked_at,state',
      'rcm_owner_files INSERT content_hash,firm_id,id,key_reference,last_checked_at,location,object_token,owner_id,owner_type,practice_id,size,state,stored_at,wrapped_by',
      'rcm_owner_files SELECT content_hash,firm_id,id,key_reference,object_token,owner_id,owner_type,practice_id,state',
      'rcm_owner_files UPDATE state',
    ].join('\n'),
  );
});
