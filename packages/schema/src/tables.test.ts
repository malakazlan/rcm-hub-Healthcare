import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { startServer } from '@rcm/test-db';
import { Client, type DatabaseError } from 'pg';
import { renderBootstrap } from './bootstrap.ts';
import { catalogueDifferences, functionBodies } from './check-catalogue.ts';
import { functionId, functions } from './functions.ts';
import { parseMigration } from './files.ts';
import { declarationProblems, draftMigration, generate, render } from './generate.ts';
import { logins, owners } from './roles.ts';
import { checkMigration } from './rules.ts';
import { tables, type Table } from './tables.ts';
import { firmsSql, sampleColumns, samples, sampleSql } from './test-support/samples.ts';
import {
  migrationsSql,
  openerDeclared,
  openerSql,
  opens,
  type Stated,
} from './test-support/scope.ts';

const server = startServer();
after(() => {
  server.stop();
});

const all = [...tables, ...samples];
const sample = (name: string): Table => {
  const found = samples.find((table) => table.name === `sample.${name}`);
  assert.ok(found, name);
  return found;
};
const [migrationRecord] = tables;
assert.ok(migrationRecord);
const sorted = (lines: string[]): string[] => [...lines].sort();
const notAnOwner = 'which is not an owner of roles.ts';

/**
 * A bootstrapped database with the migrations of the product, the opener of the tests and
 * the sample tables as the generator makes them.
 */
function database(): string {
  const name = server.createDatabase();
  server.sql(name, renderBootstrap(owners, logins));
  server.sql(name, migrationsSql);
  server.sql(name, openerSql);
  server.sql(name, sampleSql);
  server.sql(name, firmsSql(firmA, firmB));
  return name;
}

/** Runs statements as the owner of tables, as a migration would. */
const asOwner = (name: string, statements: string): string =>
  server.sql(name, `SET ROLE rcm_owner_tables;\n${statements}`);

async function as<T>(role: string, name: string, work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: server.url(name, role) });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** What the database differs in from the declarations, the opener of the tests declared with them. */
async function differences(name: string, declared = all): Promise<string[]> {
  const opener = openerDeclared('');
  const bodies = await functionBodies(server.url(name));
  // The months of the monthly tables are not asked here: this database is made from the
  // text of the migrations, without the run that makes them (months.test.ts asks).
  return catalogueDifferences(server.url(name), declared, null, [
    ...functions,
    { ...opener, body: bodies[functionId(opener)] ?? '' },
  ]);
}

/** The code PostgreSQL gave for refusing the statement, or the number of rows it reached. */
async function outcome(client: Client, statement: string): Promise<string | number> {
  try {
    const result = await client.query(statement);
    return result.rowCount ?? 0;
  } catch (error) {
    return (error as DatabaseError).code ?? 'no code';
  }
}

const notPermitted = '42501';
const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;
const firmA = uuid('0a');
const firmB = uuid('0b');
const first = uuid('10');
const second = uuid('20');
const third = uuid('30');
const me = uuid('c1');
const other = uuid('c2');

/** One transaction under the stated scope. What it changes stays. */
async function scoped(client: Client, stated: Stated, work: () => Promise<void>): Promise<void> {
  await client.query('BEGIN');
  try {
    await client.query(opens(stated));
    await work();
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

/** As `outcome`, inside a transaction, which goes on after a refusal. */
async function attempt(client: Client, statement: string): Promise<string | number> {
  await client.query('SAVEPOINT attempt');
  const result = await outcome(client, statement);
  await client.query(typeof result === 'number' ? 'RELEASE attempt' : 'ROLLBACK TO attempt');
  return result;
}

test('kinds: the declarations are sound; a right outside the kind, an unknown role and an empty reason are refused', () => {
  assert.deepEqual(declarationProblems(all), []);

  const event = sample('claim_event');
  const withoutColumns: Table = { ...event };
  delete withoutColumns.writableColumns;
  const wrong: [Table, RegExp][] = [
    [
      { ...event, rights: { rcm_application: ['SELECT', 'UPDATE'] } },
      /^sample\.claim_event: a table of the kind "fact" gives nobody UPDATE$/,
    ],
    [{ ...event, kind: 'derived' }, /a table of the kind "derived" gives nobody INSERT/],
    [
      { ...event, kind: 'versioned', rights: { rcm_application: ['DELETE'] } },
      /"versioned" gives nobody DELETE/,
    ],
    [
      { ...event, rights: { rcm_migration_two: ['SELECT'] } },
      /rcm_migration_two is not a login of roles\.ts/,
    ],
    [{ ...event, rights: { rcm_owner_tables: ['SELECT'] } }, /rcm_owner_tables is not a login/],
    [
      { ...event, rights: { rcm_application: ['SELECT', 'SELECT'] } },
      /rcm_application holds a right twice/,
    ],
    [
      { ...event, rights: { rcm_emergency: ['SELECT', 'INSERT'] } },
      /rcm_emergency only reads and is given INSERT/,
    ],
    [
      { ...event, rights: { rcm_migration: ['SELECT'] } },
      /rcm_migration applies migrations and holds no right on a customer table/,
    ],
    [{ ...event, shape: { by: 'none' } }, /a table no role reads gives no role a right/],
    [
      { ...event, shape: { by: 'firm', permission: "x') or true --" } },
      /name the permission as area\.action/,
    ],
    [
      { ...event, shape: { by: 'firm', permission: 'settings' } },
      /name the permission as area\.action/,
    ],
    [
      { ...event, shape: { by: 'account', column: 'id) or (true' } },
      /"id\) or \(true" is not a plain name/,
    ],
    [{ ...event, name: 'claim_event' }, /name it with its schema/],
    [{ ...event, name: 'sample.claim event' }, /"claim event" is not a plain name/],
    [{ ...event, text: { 'no te': 'firm' } }, /"no te" is not a plain name/],
    [{ ...event, erase: { kept: '' } }, /say why its rows are kept/],
    [{ ...event, export: { not: '' } }, /say why it is not exported/],
    [{ ...event, writableColumns: ['note; DROP'] }, /"note; DROP" is not a plain name/],
    [withoutColumns, /state the columns a role may write, or 'all'/],
    [{ ...event, writableColumns: [] }, /the list of columns a role may write is empty/],
    [{ ...event, writableColumns: ['note', 'note'] }, /a column a role may write is listed twice/],
    [
      { ...migrationRecord, shape: { by: 'platform', reason: ' ' } },
      /say why it is not a customer table/,
    ],
    [{ ...migrationRecord, dataClass: 'C3' }, /data of the class C3 belongs in a customer table/],
    [{ ...migrationRecord, dataClass: 'C4' }, /data of the class C4 belongs in a customer table/],
    [{ ...migrationRecord, text: { name: 'patient' } }, /name holds text about a person/],
    [{ ...migrationRecord, text: { name: 'person' } }, /name holds text about a person/],
    [{ ...migrationRecord, erase: { with: 'firm' } }, /is not erased with one/],
    [{ ...migrationRecord, export: true }, /is not exported/],
  ];
  for (const [table, problem] of wrong) {
    const problems = declarationProblems([table]);
    assert.equal(problems.length, 1, `${String(problem)}: ${problems.join('; ')}`);
    assert.match(problems[0] ?? '', problem);
  }
  assert.deepEqual(declarationProblems([event, event]), ['sample.claim_event: declared twice']);

  // A table whose rows are locked says where it stands in the one lock order (record 055).
  const placed = (name: string, place: number, within: number): Table => ({
    ...event,
    name,
    lockPlace: { place, within },
  });
  // The same place with another position, and the same position in another place, are free.
  assert.deepEqual(
    declarationProblems([
      placed('sample.a', 0, 0),
      placed('sample.b', 8, 3),
      placed('sample.c', 0, 3),
      placed('sample.d', 8, 0),
    ]),
    [],
  );
  assert.deepEqual(
    declarationProblems([
      placed('sample.a', 3, 1),
      placed('sample.b', 3, 1),
      placed('sample.c', 9, 0),
      placed('sample.d', -1, 0),
      placed('sample.e', 2.5, 0),
      placed('sample.f', 2, -1),
      placed('sample.g', 2, 0.5),
    ]),
    [
      'sample.b: its place in the lock order is the place of sample.a',
      'sample.c: its lock place is not a place from 0 to 8 with a position inside it',
      'sample.d: its lock place is not a place from 0 to 8 with a position inside it',
      'sample.e: its lock place is not a place from 0 to 8 with a position inside it',
      'sample.f: its lock place is not a place from 0 to 8 with a position inside it',
      'sample.g: its lock place is not a place from 0 to 8 with a position inside it',
    ],
  );
  assert.deepEqual(declarationProblems([{ ...event, writableColumns: 'all' }]), []);
});

/** A table whose rows are added whole and changed in one column only. */
const partly = (more: Partial<Table>): Table => ({
  ...sample('claim_event'),
  kind: 'versioned',
  rights: { rcm_application: ['SELECT', 'INSERT', 'UPDATE'] },
  writableColumns: 'all',
  ...more,
});

test('kinds: the columns that may be changed are apart from those that may be stated [LD-178]', () => {
  const grantsOf = (table: Table): string[] =>
    render(table)
      .split('\n')
      .filter((line) => line.startsWith('GRANT'));
  const on = 'ON sample.claim_event TO rcm_application;';
  assert.deepEqual(grantsOf(partly({ updatableColumns: ['note', 'made_by'] })), [
    `GRANT SELECT ${on}`,
    `GRANT INSERT ${on}`,
    `GRANT UPDATE (note, made_by) ${on}`,
  ]);
  assert.deepEqual(grantsOf(partly({ writableColumns: ['id'], updatableColumns: ['note'] })), [
    `GRANT SELECT ${on}`,
    `GRANT INSERT (id) ${on}`,
    `GRANT UPDATE (note) ${on}`,
  ]);
  // Without the field nothing is another than it was, and two tables of the product have it.
  assert.deepEqual(grantsOf(partly({ writableColumns: ['note'] })), [
    `GRANT SELECT ${on}`,
    `GRANT INSERT (note) ${on}`,
    `GRANT UPDATE (note) ${on}`,
  ]);
  assert.deepEqual(
    tables.filter((table) => 'updatableColumns' in table).map(({ name }) => name),
    ['files.stored_object', 'files.upload'],
  );

  const reads: Table['rights'] = { rcm_application: ['SELECT', 'INSERT'] };
  const changes: Table['rights'] = { rcm_application: ['SELECT', 'UPDATE'] };
  const without = (table: Table): Table => {
    const left = { ...table };
    delete left.writableColumns;
    return left;
  };
  const cases: [Table, ...string[]][] = [
    [partly({ updatableColumns: ['note'] })],
    // What is only changed is never stated whole, so there is nothing more to say.
    [without(partly({ rights: changes, updatableColumns: ['note'] }))],
    [without(partly({ rights: changes })), "state the columns a role may write, or 'all'"],
    [
      without(partly({ updatableColumns: ['note'] })),
      "state the columns a role may write, or 'all'",
    ],
    [
      partly({ rights: reads, updatableColumns: ['note'] }),
      'names columns that may be changed and gives nobody UPDATE',
    ],
    [partly({ updatableColumns: [] }), 'the list of columns a role may change is empty'],
    [
      partly({ updatableColumns: ['note', 'made_by', 'note'] }),
      'a column a role may change is listed twice',
    ],
    [partly({ updatableColumns: ['no te'] }), '"no te" is not a plain name'],
    [
      partly({ writableColumns: ['note'], updatableColumns: ['id'], monthly: { key: 'id' } }),
      'its months are divided by id, which only the database writes',
    ],
  ];
  for (const [table, ...told] of cases) {
    assert.deepEqual(
      declarationProblems([table]),
      told.map((text) => `sample.claim_event: ${text}`),
    );
  }
});

/** The last condition of every policy of a role that logs in: whose request opened the scope. */
const ofStaff = '(select platform.scope_is_of_staff())';

test('policies: each shape gives its generated text; a reader stands only inside a sub-select [ADR-002]', () => {
  const firm = 'firm_id = (select platform.scope_firm())';
  const practice = `${firm} and ((select platform.scope_all()) or practice_id = any((select platform.scope_practices())::uuid[])) and ${ofStaff}`;
  // The roles come in the order of their names, whatever the order of the declaration.
  assert.deepEqual(generate(sample('claim_event')).policies, [
    {
      name: 'rcm_application_select',
      command: 'SELECT',
      role: 'rcm_application',
      using: practice,
      check: null,
    },
    {
      name: 'rcm_application_insert',
      command: 'INSERT',
      role: 'rcm_application',
      using: null,
      check: practice,
    },
    {
      name: 'rcm_emergency_select',
      command: 'SELECT',
      role: 'rcm_emergency',
      using: practice,
      check: null,
    },
  ]);
  const [, , update] = generate(sample('firm_setting')).policies;
  const byPermission = `${firm} and (select platform.scope_reaches('settings.manage', null)) and ${ofStaff}`;
  assert.deepEqual([update?.using, update?.check], [byPermission, byPermission]);
  assert.deepEqual(generate(sample('signing_key')), { isForced: true, grants: [], policies: [] });

  // The statements themselves, word for word: the catalogue check trusts them on both sides.
  const own = `${firm} and account_id = (select platform.scope_account()) and ${ofStaff}`;
  assert.equal(
    render(sample('preference')),
    [
      'ALTER TABLE sample.preference ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;',
      `CREATE POLICY rcm_application_select ON sample.preference FOR SELECT TO rcm_application USING (${own});`,
      `CREATE POLICY rcm_application_update ON sample.preference FOR UPDATE TO rcm_application USING (${own}) WITH CHECK (${own});`,
      'GRANT SELECT ON sample.preference TO rcm_application;',
      'GRANT UPDATE (account_id, note) ON sample.preference TO rcm_application;',
    ].join('\n'),
  );
  assert.equal(
    render(sample('signing_key')),
    'ALTER TABLE sample.signing_key ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;',
  );
  assert.equal(
    render(migrationRecord),
    'GRANT SELECT ON platform.schema_migration TO rcm_migration;\nGRANT INSERT ON platform.schema_migration TO rcm_migration;',
  );

  for (const table of samples) {
    for (const { using, check } of generate(table).policies) {
      const text = `${using ?? ''} ${check ?? ''}`;
      const readers = text.match(/platform\.scope_/g)?.length ?? 0;
      const inSubSelect = text.match(/\(select platform\.scope_[a-z_]+\([^()]*\)\)/g)?.length ?? 0;
      assert.ok(readers > 0 && readers === inSubSelect, `${table.name}: ${text}`);
    }
  }
});

test('policies: the firm’s own row, a named column and an owner’s reading give their generated text [ADR-002]', () => {
  const core = (name: string, more: Partial<Table>): Table => ({
    ...sample('claim_state'),
    name: `sample.${name}`,
    rights: { rcm_application: ['SELECT'] },
    ...more,
  });
  const firm = 'firm_id = (select platform.scope_firm())';

  // The firm itself has no firm_id: its id is the firm of the scope.
  assert.equal(
    render(core('firm', { shape: { by: 'tenant' } })),
    [
      'ALTER TABLE sample.firm ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;',
      `CREATE POLICY rcm_application_select ON sample.firm FOR SELECT TO rcm_application USING (id = (select platform.scope_firm()) and ${ofStaff});`,
      'GRANT SELECT ON sample.firm TO rcm_application;',
    ].join('\n'),
  );
  // The practice itself is read by its id.
  assert.equal(
    generate(core('practice', { shape: { by: 'practice', column: 'id' } })).policies[0]?.using,
    `${firm} and ((select platform.scope_all()) or id = any((select platform.scope_practices())::uuid[])) and ${ofStaff}`,
  );
  // Rows of the firm beside those of its practices: an empty practice is of the whole firm,
  // to read and to write, and a practice is of whoever holds it as in the shape without them.
  const ofFirmToo = `${firm} and (practice_id is null or (select platform.scope_all()) or practice_id = any((select platform.scope_practices())::uuid[])) and ${ofStaff}`;
  assert.deepEqual(
    generate(
      core('notice', {
        shape: { by: 'practice', firmRows: true },
        rights: { rcm_application: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'] },
        writableColumns: 'all',
      }),
    ).policies.map(({ command, using, check }) => [command, using, check]),
    [
      ['SELECT', ofFirmToo, null],
      ['INSERT', null, ofFirmToo],
      ['UPDATE', ofFirmToo, ofFirmToo],
      ['DELETE', ofFirmToo, null],
    ],
  );
  // An owner reads for its functions: the columns named, every row, and the function's own
  // condition is the wall. A table no login role reads still has that policy.
  const session = core('session', {
    shape: { by: 'none' },
    rights: {},
    ownerReads: [{ owner: 'rcm_owner_scope', columns: ['id', 'firm_id'] }],
  });
  assert.equal(
    render(session),
    [
      'ALTER TABLE sample.session ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;',
      'CREATE POLICY rcm_owner_scope_select ON sample.session FOR SELECT TO rcm_owner_scope USING (true);',
      'GRANT SELECT (id, firm_id) ON sample.session TO rcm_owner_scope;',
    ].join('\n'),
  );
  // After the policies and rights of the roles that log in; a table without row security
  // gets the right alone.
  const both = core('grant', {
    shape: { by: 'firm', permission: 'user.role.assign' },
    ownerReads: [{ owner: 'rcm_owner_scope', columns: 'all' }],
  });
  assert.deepEqual(render(both).split('\n').slice(1), [
    `CREATE POLICY rcm_application_select ON sample.grant FOR SELECT TO rcm_application USING (${firm} and (select platform.scope_reaches('user.role.assign', null)) and ${ofStaff});`,
    'CREATE POLICY rcm_owner_scope_select ON sample.grant FOR SELECT TO rcm_owner_scope USING (true);',
    'GRANT SELECT ON sample.grant TO rcm_application;',
    'GRANT SELECT ON sample.grant TO rcm_owner_scope;',
  ]);
  // Rows that may be of a practice: whoever holds the permission for the firm reads them all;
  // who holds it for assigned practices, which is asked of one that the scope holds, reads
  // the rows of those. Every question stands in a sub-select, so none is asked for a row.
  const byPractice = `${firm} and ((select platform.scope_reaches('practice.assign', null)) or (of_practice is not null and (select platform.scope_reaches('practice.assign', coalesce((platform.scope_practices())[1], '00000000-0000-0000-0000-000000000000'))) and ((select platform.scope_all()) or of_practice = any((select platform.scope_practices())::uuid[])))) and ${ofStaff}`;
  const ofPractice = core('assignment', {
    shape: { by: 'firm', permission: 'practice.assign', practice: 'of_practice' },
    rights: { rcm_application: ['SELECT', 'UPDATE'] },
    writableColumns: ['note'],
  });
  assert.deepEqual(
    generate(ofPractice).policies.map(({ using, check }) => [using, check]),
    [
      [byPractice, null],
      [byPractice, byPractice],
    ],
  );
  assert.equal(
    render({
      ...migrationRecord,
      rights: {},
      ownerReads: [{ owner: 'rcm_owner_scope', columns: ['name'] }],
    }),
    'GRANT SELECT (name) ON platform.schema_migration TO rcm_owner_scope;',
  );

  const problems = (more: Partial<Table>): string[] => declarationProblems([core('one', more)]);
  assert.deepEqual(problems({ ownerReads: [{ owner: 'rcm_application', columns: 'all' }] }), [
    'sample.one: rcm_application reads as an owner and is not an owner of roles.ts',
  ]);
  assert.deepEqual(problems({ ownerReads: [{ owner: 'rcm_owner_scope', columns: [] }] }), [
    'sample.one: rcm_owner_scope reads as an owner and no column is named',
  ]);
  assert.deepEqual(problems({ ownerReads: [{ owner: 'rcm_owner_scope', columns: ['Id; x'] }] }), [
    'sample.one: "Id; x" is not a plain name',
  ]);
  assert.deepEqual(
    problems({
      ownerReads: [
        { owner: 'rcm_owner_scope', columns: 'all' },
        { owner: 'rcm_owner_scope', columns: ['id'] },
      ],
    }),
    ['sample.one: rcm_owner_scope reads as an owner twice'],
  );
  const permission = 'practice.assign';
  assert.deepEqual(problems({ shape: { by: 'firm', permission, practice: 'x) or (true' } }), [
    'sample.one: "x) or (true" is not a plain name',
  ]);
  assert.deepEqual(problems({ shape: { by: 'practice', column: 'the id' } }), [
    'sample.one: "the id" is not a plain name',
  ]);
  assert.deepEqual(problems({ shape: { by: 'practice', column: 'firm_id' } }), [
    'sample.one: the column of its practice cannot be firm_id',
  ]);
  assert.deepEqual(problems({ shape: { by: 'account', column: 'firm_id' } }), [
    'sample.one: the column of its account cannot be firm_id',
  ]);
  assert.deepEqual(
    problems({ ownerReads: [{ owner: 'rcm_owner_scope', columns: ['id', 'state', 'id'] }] }),
    ['sample.one: rcm_owner_scope reads a column twice'],
  );
  // The owner of a table is under the table's row security like anybody; a reading of
  // its own would lift that. And the table of the key has its own owner to keep every
  // other owner from it.
  assert.deepEqual(problems({ ownerReads: [{ owner: 'rcm_owner_tables', columns: 'all' }] }), [
    'sample.one: rcm_owner_tables owns the table and needs no reading of its own',
  ]);
  assert.deepEqual(
    problems({
      owner: 'rcm_owner_scope',
      ownerReads: [{ owner: 'rcm_owner_tables', columns: 'all' }],
    }),
    ['sample.one: a table with an owner of its own is read by no other owner'],
  );
  assert.deepEqual(
    problems({
      owner: 'rcm_owner_scope',
      ownerReads: [{ owner: 'rcm_owner_scope', columns: ['id'] }],
    }),
    [
      'sample.one: rcm_owner_scope owns the table and needs no reading of its own',
      'sample.one: a table with an owner of its own is read by no other owner',
    ],
  );
});

test('catalogue: a change to what an owner reads is reported [ADR-002]', async () => {
  const name = database();
  asOwner(
    name,
    `GRANT SELECT (ended_at) ON identity.session TO rcm_owner_scope;
     GRANT SELECT ON identity.account TO rcm_owner_scope;
     REVOKE SELECT (state) ON identity.practice_assignment FROM rcm_owner_scope;
     GRANT UPDATE (state) ON identity.role_grant TO rcm_owner_scope;
     ALTER POLICY rcm_owner_scope_select ON identity.role_grant TO PUBLIC;
     ALTER POLICY rcm_owner_scope_select ON identity.location_setting TO rcm_owner_scope, rcm_application;
     DROP POLICY rcm_owner_scope_select ON identity.firm;
     CREATE POLICY rcm_owner_scope_select ON identity.firm FOR ALL TO rcm_owner_scope USING (true);
     DROP POLICY rcm_owner_scope_select ON identity.practice_assignment;`,
  );
  assert.deepEqual(
    await differences(name),
    sorted([
      'identity.account: rcm_owner_scope SELECT is held and not declared',
      'identity.firm: the policy rcm_owner_scope_select differs from the generated one',
      'identity.location_setting: the policy rcm_owner_scope_select differs from the generated one',
      'identity.practice_assignment: rcm_owner_scope SELECT(state) is declared and not held',
      'identity.practice_assignment: the policy rcm_owner_scope_select is missing',
      'identity.role_grant: rcm_owner_scope UPDATE(state) is held and not declared',
      'identity.role_grant: the policy rcm_owner_scope_select differs from the generated one',
      'identity.session: rcm_owner_scope SELECT(ended_at) is held and not declared',
    ]),
  );
});

test('policies: an owner that writes gets the right to insert and a wall at the firm of the scope [ADR-005]', () => {
  const trail = (more: Partial<Table>): Table => ({
    ...sample('claim_state'),
    name: 'sample.trail',
    shape: { by: 'none' },
    rights: {},
    ownerWrites: ['rcm_owner_audit'],
    ...more,
  });
  const firm = 'firm_id = (select platform.scope_firm())';
  // Whatever the function of the owner says, the row it adds is of the scope's firm.
  assert.equal(
    render(trail({})),
    [
      'ALTER TABLE sample.trail ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;',
      `CREATE POLICY rcm_owner_audit_insert ON sample.trail FOR INSERT TO rcm_owner_audit WITH CHECK (${firm});`,
      'GRANT INSERT ON sample.trail TO rcm_owner_audit;',
    ].join('\n'),
  );
  // Beside what it reads, and after what the logins get.
  assert.deepEqual(
    render(
      trail({
        shape: { by: 'firm', permission: 'audit.view' },
        rights: { rcm_application: ['SELECT'] },
        ownerReads: [{ owner: 'rcm_owner_audit', columns: ['id'] }],
      }),
    )
      .split('\n')
      .slice(1),
    [
      `CREATE POLICY rcm_application_select ON sample.trail FOR SELECT TO rcm_application USING (${firm} and (select platform.scope_reaches('audit.view', null)) and ${ofStaff});`,
      'CREATE POLICY rcm_owner_audit_select ON sample.trail FOR SELECT TO rcm_owner_audit USING (true);',
      `CREATE POLICY rcm_owner_audit_insert ON sample.trail FOR INSERT TO rcm_owner_audit WITH CHECK (${firm});`,
      'GRANT SELECT ON sample.trail TO rcm_application;',
      'GRANT SELECT (id) ON sample.trail TO rcm_owner_audit;',
      'GRANT INSERT ON sample.trail TO rcm_owner_audit;',
    ],
  );

  const problems = (more: Partial<Table>): string[] => declarationProblems([trail(more)]);
  assert.deepEqual(problems({}), []);
  assert.deepEqual(problems({ ownerWrites: ['rcm_application'] }), [
    'sample.trail: rcm_application writes as an owner and is not an owner of roles.ts',
  ]);
  assert.deepEqual(problems({ ownerWrites: ['rcm_owner_audit', 'rcm_owner_audit'] }), [
    'sample.trail: rcm_owner_audit writes as an owner twice',
  ]);
  assert.deepEqual(problems({ ownerWrites: ['rcm_owner_tables'] }), [
    'sample.trail: rcm_owner_tables owns the table and needs no writing of its own',
  ]);
  // The wall is the firm of the row: a table that holds none has no such writer.
  assert.deepEqual(
    problems({
      shape: { by: 'platform', reason: 'a list' },
      dataClass: 'C2',
      erase: { kept: 'it holds nothing of a customer' },
      export: { not: 'nothing of a firm is in it' },
    }),
    ['sample.trail: an owner writes only a table that holds firm_id'],
  );
  assert.deepEqual(problems({ shape: { by: 'tenant' } }), [
    'sample.trail: an owner writes only a table that holds firm_id',
  ]);
  assert.deepEqual(problems({ owner: 'rcm_owner_scope' }), [
    'sample.trail: a table with an owner of its own is read by no other owner',
  ]);
});

test('catalogue: a change to what an owner writes is reported [ADR-005]', async () => {
  const name = database();
  assert.deepEqual(await differences(name), []);
  asOwner(
    name,
    `GRANT UPDATE ON audit.event TO rcm_owner_audit;
     GRANT SELECT ON audit.event_unsealed TO rcm_owner_audit;
     REVOKE INSERT ON audit.event_record FROM rcm_owner_audit;
     DROP POLICY rcm_owner_audit_insert ON audit.event_unsealed;
     DROP POLICY rcm_owner_audit_insert ON audit.identity_record;
     CREATE POLICY rcm_owner_audit_insert ON audit.identity_record FOR INSERT TO rcm_owner_audit WITH CHECK (true);
     ALTER POLICY rcm_owner_audit_insert ON audit.event_record TO rcm_owner_audit, rcm_application;
     CREATE POLICY rcm_owner_audit_update ON audit.event FOR UPDATE TO rcm_owner_audit USING (true);`,
  );
  assert.deepEqual(
    await differences(name),
    sorted([
      'audit.event: rcm_owner_audit UPDATE is held and not declared',
      'audit.event: the policy rcm_owner_audit_update is not a generated one',
      'audit.event_record: rcm_owner_audit INSERT is declared and not held',
      'audit.event_record: the policy rcm_owner_audit_insert differs from the generated one',
      'audit.event_unsealed: rcm_owner_audit SELECT is held and not declared',
      'audit.event_unsealed: the policy rcm_owner_audit_insert is missing',
      'audit.identity_record: the policy rcm_owner_audit_insert differs from the generated one',
    ]),
  );
  // The wall compares the firm of the row: a table without the column cannot have it.
  const other = database();
  asOwner(
    other,
    `CREATE TABLE sample.loose (id uuid PRIMARY KEY DEFAULT uuidv7(), note text);
     ALTER TABLE sample.loose ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
     GRANT INSERT ON sample.loose TO rcm_owner_audit;`,
  );
  const loose: Table = {
    ...sample('signing_key'),
    name: 'sample.loose',
    ownerWrites: ['rcm_owner_audit'],
    text: { note: 'code' },
  };
  assert.deepEqual(await differences(other, [...all, loose]), [
    'sample.loose: its shape needs the column firm_id, which is not there',
  ]);
  const setting = sample('firm_setting');
  const ofPractice: Table = {
    ...setting,
    shape: { by: 'firm', permission: 'settings.manage', practice: 'of_practice' },
  };
  assert.ok(
    (
      await differences(other, [...all.filter(({ name }) => name !== setting.name), ofPractice])
    ).includes('sample.firm_setting: its shape needs the column of_practice, which is not there'),
  );
});

test('policies: an owner that changes rows gets the three rights and sees every row [ADR-014]', () => {
  const step = (more: Partial<Table>): Table => ({
    ...sample('signing_key'),
    name: 'sample.step',
    ownerReads: [{ owner: 'rcm_owner_audit', columns: 'all' }],
    ownerChanges: ['rcm_owner_audit'],
    ...more,
  });
  assert.equal(
    render(step({})),
    [
      'ALTER TABLE sample.step ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;',
      'CREATE POLICY rcm_owner_audit_select ON sample.step FOR SELECT TO rcm_owner_audit USING (true);',
      'CREATE POLICY rcm_owner_audit_insert ON sample.step FOR INSERT TO rcm_owner_audit WITH CHECK (true);',
      'CREATE POLICY rcm_owner_audit_update ON sample.step FOR UPDATE TO rcm_owner_audit USING (true) WITH CHECK (true);',
      'CREATE POLICY rcm_owner_audit_delete ON sample.step FOR DELETE TO rcm_owner_audit USING (true);',
      'GRANT SELECT ON sample.step TO rcm_owner_audit;',
      'GRANT INSERT ON sample.step TO rcm_owner_audit;',
      'GRANT UPDATE ON sample.step TO rcm_owner_audit;',
      'GRANT DELETE ON sample.step TO rcm_owner_audit;',
    ].join('\n'),
  );

  const problems = (more: Partial<Table>): string[] => declarationProblems([step(more)]);
  const reads = (owner: string, columns: string[] | 'all' = 'all'): Partial<Table> => ({
    ownerReads: [{ owner, columns }],
    ownerChanges: [owner],
  });
  assert.deepEqual(problems({}), []);
  assert.deepEqual(problems({ ownerChanges: ['rcm_application'], ownerReads: [] }), [
    'sample.step: rcm_application changes rows as an owner and is not an owner of roles.ts',
    'sample.step: rcm_application changes rows as an owner and does not read the whole table',
  ]);
  assert.deepEqual(problems({ ownerChanges: ['rcm_owner_audit', 'rcm_owner_audit'] }), [
    'sample.step: rcm_owner_audit changes rows as an owner twice',
  ]);
  assert.deepEqual(problems(reads('rcm_owner_tables')), [
    'sample.step: rcm_owner_tables owns the table and needs no reading of its own',
    'sample.step: rcm_owner_tables owns the table and needs no right to change rows of its own',
  ]);
  // A change names its row by a condition, and that is a reading.
  assert.deepEqual(problems(reads('rcm_owner_audit', ['id'])), [
    'sample.step: rcm_owner_audit changes rows as an owner and does not read the whole table',
  ]);
  // One of the two walls for a new row, not both.
  assert.deepEqual(problems({ ownerWrites: ['rcm_owner_audit'] }), [
    'sample.step: rcm_owner_audit changes rows as an owner and adds them with that',
  ]);
  // Never of what is only added to, and never beside a login that reads the same rows.
  for (const kind of ['fact', 'derived', 'operated', 'key', 'versioned'] as const) {
    assert.deepEqual(
      problems({ kind }),
      [`sample.step: no owner changes rows of a table of the kind "${kind}"`],
      kind,
    );
  }
  for (const kind of ['editable', 'cache'] as const) assert.deepEqual(problems({ kind }), []);
  assert.deepEqual(problems({ shape: { by: 'practice' } }), [
    'sample.step: an owner changes rows only of a table that no role reads',
  ]);
  assert.deepEqual(problems({ owner: 'rcm_owner_scope' }), [
    'sample.step: a table with an owner of its own is read by no other owner',
  ]);
  assert.deepEqual(problems({ owner: 'rcm_owner_scope', ownerReads: [] }), [
    'sample.step: rcm_owner_audit changes rows as an owner and does not read the whole table',
    'sample.step: a table with an owner of its own is read by no other owner',
  ]);
});

test('catalogue: a change to what an owner may change is reported [ADR-014]', async () => {
  const name = database();
  const step: Table = {
    ...sample('signing_key'),
    name: 'sample.step',
    ownerReads: [{ owner: 'rcm_owner_audit', columns: 'all' }],
    ownerChanges: ['rcm_owner_audit'],
  };
  asOwner(name, `CREATE TABLE sample.step (${sampleColumns});\n${render(step)}`);
  assert.deepEqual(await differences(name, [...all, step]), []);
  asOwner(
    name,
    `REVOKE DELETE ON sample.step FROM rcm_owner_audit;
     GRANT UPDATE ON sample.step TO rcm_owner_scope;
     DROP POLICY rcm_owner_audit_delete ON sample.step;
     ALTER POLICY rcm_owner_audit_update ON sample.step USING (note IS NULL);`,
  );
  assert.deepEqual(
    await differences(name, [...all, step]),
    sorted([
      'sample.step: rcm_owner_audit DELETE is declared and not held',
      'sample.step: rcm_owner_scope UPDATE is held and not declared',
      'sample.step: the policy rcm_owner_audit_delete is missing',
      'sample.step: the policy rcm_owner_audit_update differs from the generated one',
    ]),
  );
});

test('kinds: a role reads the named columns alone where a table names them, and every other table is read whole as before [SR-P1-008, LD-228]', () => {
  const selects = (table: Table): string[] =>
    render(table)
      .split('\n')
      .filter((line) => line.startsWith('GRANT SELECT'));
  const on = 'ON sample.claim_event TO rcm_application;';
  assert.deepEqual(selects(partly({ readableColumns: ['id', 'note'] })), [
    `GRANT SELECT (id, note) ${on}`,
  ]);
  // It says nothing of what is written, nor of the policies.
  const others = (table: Table): string[] =>
    render(table)
      .split('\n')
      .filter((line) => !line.startsWith('GRANT SELECT'));
  assert.deepEqual(others(partly({ readableColumns: ['note'] })), others(partly({})));

  // One table of the product has it, and leaves out what is a secret in it.
  const [invitation, ...more] = tables.filter((table) => 'readableColumns' in table);
  assert.deepEqual([invitation?.name, more], ['identity.invitation', []]);
  assert.deepEqual(
    Object.entries(invitation?.text ?? {})
      .filter(([, holds]) => holds === 'secret')
      .map(([column]) => [column, invitation?.readableColumns?.includes(column)]),
    [
      ['token_hash', false],
      ['code_hash', false],
    ],
  );
  for (const table of tables.filter(({ name }) => name !== 'identity.invitation')) {
    for (const [role, rights] of Object.entries(table.rights)) {
      if (!rights.includes('SELECT')) continue;
      assert.ok(selects(table).includes(`GRANT SELECT ON ${table.name} TO ${role};`), table.name);
    }
  }

  const cases: [Partial<Table>, string][] = [
    [{ readableColumns: [] }, 'the list of columns a role may read is empty'],
    [{ readableColumns: ['note', 'note'] }, 'a column a role may read is listed twice'],
    [{ readableColumns: ['no te'] }, '"no te" is not a plain name'],
    [
      { rights: { rcm_application: ['INSERT'] }, readableColumns: ['note'] },
      'names columns that may be read and gives nobody SELECT',
    ],
  ];
  for (const [declared, told] of cases) {
    assert.deepEqual(declarationProblems([partly(declared)]), [`sample.claim_event: ${told}`]);
  }
});

test('policies: an owner that updates gets the named columns alone and a wall at the firm of the scope [ADR-004, FR-P2-001]', () => {
  const visit = (more: Partial<Table>): Table => ({
    ...sample('signing_key'),
    name: 'sample.visit',
    ownerReads: [{ owner: 'rcm_owner_audit', columns: ['id', 'firm_id', 'state'] }],
    ownerUpdates: [{ owner: 'rcm_owner_audit', columns: ['state', 'ended_at'] }],
    ...more,
  });
  const firm = 'firm_id = (select platform.scope_firm())';
  assert.equal(
    render(visit({})),
    [
      'ALTER TABLE sample.visit ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;',
      'CREATE POLICY rcm_owner_audit_select ON sample.visit FOR SELECT TO rcm_owner_audit USING (true);',
      `CREATE POLICY rcm_owner_audit_update ON sample.visit FOR UPDATE TO rcm_owner_audit USING (${firm}) WITH CHECK (${firm});`,
      'GRANT SELECT (id, firm_id, state) ON sample.visit TO rcm_owner_audit;',
      'GRANT UPDATE (state, ended_at) ON sample.visit TO rcm_owner_audit;',
    ].join('\n'),
  );

  const problems = (more: Partial<Table>): string[] => declarationProblems([visit(more)]);
  const updates = (owner: string, columns = ['state']): Partial<Table> => ({
    ownerReads: [{ owner, columns: ['id'] }],
    ownerUpdates: [{ owner, columns }],
  });
  assert.deepEqual(problems({}), []);
  assert.deepEqual(problems({ ...updates('rcm_application'), ownerReads: [] }), [
    'sample.visit: rcm_application updates as an owner and is not an owner of roles.ts',
    'sample.visit: rcm_application updates as an owner and reads no column to find its row by',
  ]);
  assert.deepEqual(problems(updates('rcm_owner_tables')), [
    'sample.visit: rcm_owner_tables owns the table and needs no reading of its own',
    'sample.visit: rcm_owner_tables owns the table and needs no updating of its own',
  ]);
  const one = { owner: 'rcm_owner_audit', columns: ['state'] };
  assert.deepEqual(problems({ ownerUpdates: [one, one] }), [
    'sample.visit: rcm_owner_audit updates as an owner twice',
  ]);
  assert.deepEqual(problems(updates('rcm_owner_audit', [])), [
    'sample.visit: rcm_owner_audit updates as an owner and no column is named',
  ]);
  assert.deepEqual(problems(updates('rcm_owner_audit', ['state', 'state'])), [
    'sample.visit: rcm_owner_audit updates a column twice',
  ]);
  assert.deepEqual(problems(updates('rcm_owner_audit', ['state; DROP'])), [
    'sample.visit: "state; DROP" is not a plain name',
  ]);
  // The firm is the wall: a row that could be given to another firm would have none.
  assert.deepEqual(problems(updates('rcm_owner_audit', ['firm_id'])), [
    'sample.visit: no owner updates the firm of a row',
  ]);
  assert.deepEqual(
    problems({
      ownerReads: [{ owner: 'rcm_owner_audit', columns: 'all' }],
      ownerChanges: ['rcm_owner_audit'],
    }),
    ['sample.visit: rcm_owner_audit updates as an owner and changes every row with that'],
  );
  for (const kind of ['fact', 'derived', 'operated', 'key'] as const) {
    assert.deepEqual(
      problems({ kind }),
      [`sample.visit: no owner updates a table of the kind "${kind}"`],
      kind,
    );
  }
  for (const kind of ['editable', 'versioned', 'cache'] as const) {
    assert.deepEqual(problems({ kind }), []);
  }
  assert.deepEqual(problems({ owner: 'rcm_owner_scope' }), [
    'sample.visit: a table with an owner of its own is read by no other owner',
  ]);
});

test('policies: an owner updates the table of the firms at the firm of the scope alone, and never which firm a row is [ADR-055, FR-P1-032, FR-P2-001]', () => {
  const firms = (more: Partial<Table>): Table => ({
    ...sample('signing_key'),
    name: 'sample.house',
    shape: { by: 'tenant' },
    ownerReads: [{ owner: 'rcm_owner_audit', columns: ['id', 'state'], within: 'firm' }],
    ownerUpdates: [{ owner: 'rcm_owner_audit', columns: ['version'] }],
    ...more,
  });
  const itself = 'id = (select platform.scope_firm())';
  assert.equal(
    render(firms({})),
    [
      'ALTER TABLE sample.house ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;',
      `CREATE POLICY rcm_owner_audit_select ON sample.house FOR SELECT TO rcm_owner_audit USING (${itself});`,
      `CREATE POLICY rcm_owner_audit_update ON sample.house FOR UPDATE TO rcm_owner_audit USING (${itself}) WITH CHECK (${itself});`,
      'GRANT SELECT (id, state) ON sample.house TO rcm_owner_audit;',
      'GRANT UPDATE (version) ON sample.house TO rcm_owner_audit;',
    ].join('\n'),
  );
  const problems = (more: Partial<Table>): string[] => declarationProblems([firms(more)]);
  assert.deepEqual(problems({}), []);
  // The wall of such a row is its key, as elsewhere the column of the firm.
  for (const column of ['id', 'firm_id']) {
    assert.deepEqual(
      problems({ ownerUpdates: [{ owner: 'rcm_owner_audit', columns: ['version', column] }] }),
      ['sample.house: no owner updates the firm of a row'],
      column,
    );
  }
  // No owner adds a firm, and a list of the operator has no firm to be held to.
  const writes = 'sample.house: an owner writes only a table that holds firm_id';
  assert.deepEqual(problems({ ownerWrites: ['rcm_owner_audit'] }), [writes]);
  assert.deepEqual(problems({ ownerUpdates: [], ownerWrites: ['rcm_owner_audit'] }), [writes]);
  assert.deepEqual(
    problems({
      ...{ shape: { by: 'platform', reason: 'a list' }, dataClass: 'C2' },
      ...{ erase: { kept: 'nothing of a customer' }, export: { not: 'nothing of a firm' } },
      ownerReads: [{ owner: 'rcm_owner_audit', columns: ['id'] }],
    }),
    [writes],
  );
  // In the product one owner does, for the lock of the row (FR-P1-032).
  assert.deepEqual(
    tables
      .filter(({ shape }) => shape.by === 'tenant')
      .flatMap(({ name, ownerUpdates = [] }) =>
        ownerUpdates.map(({ owner, columns }) => `${name} ${owner} ${columns.join()}`),
      ),
    ['identity.firm rcm_owner_access version'],
  );
  // Of any other table the key is a column as each other.
  const ofKey = { ownerUpdates: [{ owner: 'rcm_owner_audit', columns: ['id'] }] };
  assert.deepEqual(problems({ ...ofKey, shape: { by: 'none' } }), []);
});

test('policies: an owner that reads for the firm of the scope alone sees no row of another [ADR-004, FR-P2-001]', () => {
  const visit = (more: Partial<Table>): Table => ({
    ...sample('signing_key'),
    name: 'sample.visit',
    ownerReads: [
      { owner: 'rcm_owner_audit', columns: ['id', 'firm_id'], within: 'firm' },
      { owner: 'rcm_owner_scope', columns: ['id'] },
    ],
    ...more,
  });
  assert.deepEqual(render(visit({})).split('\n').slice(1), [
    'CREATE POLICY rcm_owner_audit_select ON sample.visit FOR SELECT TO rcm_owner_audit USING (firm_id = (select platform.scope_firm()));',
    'CREATE POLICY rcm_owner_scope_select ON sample.visit FOR SELECT TO rcm_owner_scope USING (true);',
    'GRANT SELECT (id, firm_id) ON sample.visit TO rcm_owner_audit;',
    'GRANT SELECT (id) ON sample.visit TO rcm_owner_scope;',
  ]);
  assert.deepEqual(declarationProblems([visit({})]), []);
  // The table of the firms holds the firm itself, and no column of it.
  const ofFirms = visit({ shape: { by: 'tenant' } });
  assert.deepEqual(render(ofFirms).split('\n').slice(1, 3), [
    'CREATE POLICY rcm_owner_audit_select ON sample.visit FOR SELECT TO rcm_owner_audit USING (id = (select platform.scope_firm()));',
    'CREATE POLICY rcm_owner_scope_select ON sample.visit FOR SELECT TO rcm_owner_scope USING (true);',
  ]);
  assert.deepEqual(declarationProblems([ofFirms]), []);
  const ofNobody = visit({ dataClass: 'C1', shape: { by: 'platform', reason: 'invented' } });
  assert.deepEqual(declarationProblems([ofNobody]), [
    'sample.visit: an owner reads for a firm only of a table that holds a firm',
  ]);
});

test('catalogue: a change to what an owner may update is reported [ADR-004]', async () => {
  const name = database();
  asOwner(
    name,
    `REVOKE UPDATE (end_cause) ON identity.session FROM rcm_owner_session;
     GRANT UPDATE (account_id) ON identity.session TO rcm_owner_session;
     GRANT SELECT (identifier_hash) ON identity.session TO rcm_owner_session;
     ALTER POLICY rcm_owner_session_update ON identity.session USING (true);`,
  );
  assert.deepEqual(
    await differences(name),
    sorted([
      'identity.session: rcm_owner_session SELECT(identifier_hash) is held and not declared',
      'identity.session: rcm_owner_session UPDATE(account_id) is held and not declared',
      'identity.session: rcm_owner_session UPDATE(end_cause) is declared and not held',
      'identity.session: the policy rcm_owner_session_update differs from the generated one',
    ]),
  );
});

test('kinds: a drafted migration holds the generated statements and passes the rules of a migration', () => {
  const at = new Date('2027-03-04T05:06:07.890Z');
  const names = ['sample.work_item', 'sample.signing_key'];
  const { name, text } = draftMigration('work_items', names, at, samples);
  assert.equal(name, '20270304050607_work_items.sql');
  assert.match(
    text,
    /^-- owner: rcm_owner_tables\n-- migrate:up\n-- CREATE TABLE sample\.work_item \( \.\.\. \);\n/,
  );
  assert.ok(text.endsWith('\n-- migrate:down\n'));
  assert.ok(
    text.includes(
      'GRANT UPDATE (firm_id, practice_id, note) ON sample.work_item TO rcm_application;',
    ),
  );
  assert.ok(
    text.includes(
      'ALTER TABLE sample.signing_key ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;',
    ),
  );

  const written = text.replaceAll(
    /^-- (CREATE TABLE \S+) .*$/gm,
    '$1 (id uuid PRIMARY KEY DEFAULT uuidv7());',
  );
  assert.deepEqual(checkMigration(parseMigration(name, written)), []);
  assert.notDeepEqual(
    checkMigration(parseMigration(name, text)),
    [],
    'without its table the file is refused',
  );

  assert.throws(
    () => draftMigration('x', ['sample.unknown'], at, samples),
    /not declared in tables\.ts/,
  );
  assert.throws(() => draftMigration('../x', [], at, samples), /is not a name/);
  const unsound: Table = { ...sample('claim_event'), rights: { rcm_application: ['UPDATE'] } };
  assert.throws(
    () => draftMigration('x', [unsound.name], at, [unsound]),
    /a table of the kind "fact" gives nobody UPDATE/,
    'an unsound declaration is never rendered',
  );
});

test('kinds: each kind gives exactly its rights to its roles [ADR-046]', async () => {
  const name = database();
  assert.deepEqual(await differences(name), []);

  const rights = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'];
  const held = await as('postgres', name, async (client) => {
    const { rows } = await client.query<{ held: string }>(
      `SELECT t || ' ' || r || ' ' || p AS held
         FROM unnest($1::text[]) t, unnest($2::text[]) r, unnest($3::text[]) p
        WHERE has_table_privilege(r, t, p)
           OR (p IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES') AND has_any_column_privilege(r, t, p))
        ORDER BY 1`,
      [samples.map((table) => table.name), logins.map((login) => login.name), rights],
    );
    return rows.map((row) => row.held);
  });
  const declared = samples.flatMap((table) =>
    Object.entries(table.rights).flatMap(([role, list]) =>
      list.map((right) => `${table.name} ${role} ${right}`),
    ),
  );
  assert.deepEqual(held, sorted(declared));
});

test('kinds: a fact refuses UPDATE, DELETE and TRUNCATE to every runtime role [ADR-041]', async () => {
  const name = database();
  for (const role of ['rcm_application', 'rcm_emergency']) {
    await as(role, name, async (client) => {
      await client.query('SET default_transaction_read_only = off');
      await scoped(client, { firm: firmA, all: true }, async () => {
        for (const statement of [
          "UPDATE sample.claim_event SET note = 'changed'",
          'DELETE FROM sample.claim_event',
          'TRUNCATE sample.claim_event',
          `INSERT INTO sample.claim_event (firm_id, made_by) VALUES ('${firmA}', 'somebody else')`,
          `INSERT INTO sample.claim_state (firm_id) VALUES ('${firmA}')`,
          'SELECT FROM sample.signing_key',
        ]) {
          assert.equal(await attempt(client, statement), notPermitted, `${role}: ${statement}`);
        }
      });
    });
  }
});

test('policies: on the test tables a role sees and writes only the rows of its scope [ADR-002]', async () => {
  const name = database();
  const rows = [
    [firmA, first, me],
    [firmA, second, other],
    [firmB, third, me],
  ]
    .map((row) => `(${row.map((value) => `'${value}'`).join(', ')}, 'kept')`)
    .join(', ');
  for (const table of ['claim_event', 'work_item', 'firm_setting', 'preference']) {
    server.sql(
      name,
      `INSERT INTO sample.${table} (firm_id, practice_id, account_id, note) VALUES ${rows}`,
    );
  }
  const count = async (client: Client, table: string): Promise<number> =>
    (await client.query<{ n: number }>(`SELECT count(*)::integer AS n FROM sample.${table}`))
      .rows[0]?.n ?? -1;

  await as('rcm_application', name, async (client) => {
    assert.equal(await count(client, 'work_item'), 0, 'without a scope nothing is seen');

    await scoped(client, { firm: firmA, practices: [first] }, async () => {
      assert.equal(await count(client, 'work_item'), 1, 'one practice of the firm');
      assert.equal(await count(client, 'firm_setting'), 0, 'the permission is not held');
      const insert = (firm: string, practice: string): string =>
        `INSERT INTO sample.work_item (firm_id, practice_id, note) VALUES ('${firm}', '${practice}', 'new')`;
      assert.equal(await attempt(client, insert(firmA, first)), 1);
      assert.equal(
        await attempt(client, insert(firmA, second)),
        notPermitted,
        'a practice not held',
      );
      assert.equal(await attempt(client, insert(firmB, third)), notPermitted, 'another firm');
      assert.equal(
        await attempt(
          client,
          `INSERT INTO sample.work_item (firm_id, practice_id, made_by) VALUES ('${firmA}', '${first}', 'somebody')`,
        ),
        notPermitted,
        'a column the database writes',
      );
      assert.equal(
        await attempt(client, "UPDATE sample.work_item SET note = 'mine'"),
        2,
        'its own rows only',
      );
      assert.equal(
        await attempt(client, `UPDATE sample.work_item SET firm_id = '${firmB}'`),
        notPermitted,
        'a row may not leave the scope',
      );
      assert.equal(
        await attempt(client, `UPDATE sample.work_item SET practice_id = '${second}'`),
        notPermitted,
      );
      assert.equal(await attempt(client, 'DELETE FROM sample.work_item'), 2);
    });

    const everything = ['reports.read', 'settings.manage'];
    await scoped(client, { firm: firmA, all: true, permissions: everything }, async () => {
      assert.equal(
        await count(client, 'claim_event'),
        2,
        'every practice of the firm, and no other firm',
      );
      assert.equal(await count(client, 'firm_setting'), 2);
      assert.equal(await count(client, 'preference'), 0, 'no account in the scope');
    });

    await scoped(client, { firm: firmA, account: me }, async () => {
      assert.equal(await count(client, 'preference'), 1, 'the row of the account, in its firm');
      assert.equal(await attempt(client, "UPDATE sample.preference SET note = 'mine'"), 1);
      assert.equal(
        await attempt(client, `UPDATE sample.preference SET account_id = '${other}'`),
        notPermitted,
      );
    });

    await scoped(client, { firm: firmB, practices: [first, second] }, async () => {
      assert.equal(await count(client, 'claim_event'), 0, 'practices of another firm open nothing');
    });
  });
  assert.equal(
    server.sql(name, "SELECT string_agg(note, ',' ORDER BY note) FROM sample.work_item"),
    'kept,kept',
    'the rows outside the scope were never touched',
  );
});

test('catalogue: a table that is not declared, or not forced, is reported [SR-P2-021]', async () => {
  const name = database();
  asOwner(
    name,
    `CREATE TABLE sample.stray (firm_id uuid);
     CREATE SCHEMA pgx;
     CREATE TABLE pgx.thing (id uuid PRIMARY KEY DEFAULT uuidv7());
     CREATE TABLE sample.parted (id uuid NOT NULL DEFAULT uuidv7()) PARTITION BY RANGE (id);
     CREATE TABLE sample.parted_rest PARTITION OF sample.parted DEFAULT;
     ALTER TABLE sample.parted_rest ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
     ALTER TABLE sample.claim_event NO FORCE ROW LEVEL SECURITY;
     ALTER TABLE sample.claim_state DISABLE ROW LEVEL SECURITY;
     ALTER TABLE platform.schema_migration ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;`,
  );
  const nowhere = { ...sample('work_item'), name: 'sample.nowhere' };
  assert.deepEqual(
    await differences(name, [...all, nowhere]),
    sorted([
      'pgx.thing: not declared in tables.ts',
      'platform.schema_migration: has row security and is declared a platform table',
      'sample.claim_event: row security is not enabled and forced',
      'sample.claim_state: row security is not enabled and forced',
      'sample.nowhere: declared in tables.ts and not in the database',
      'sample.parted: not declared in tables.ts',
      'sample.stray: firm_id is not part of a foreign key to a firm',
      'sample.stray: not declared in tables.ts',
    ]),
  );
});

test('catalogue: a declaration that is not sound is reported before the database is asked', async () => {
  const name = database();
  asOwner(name, 'GRANT UPDATE ON sample.claim_event TO rcm_application;');
  const event: Table = {
    ...sample('claim_event'),
    rights: { rcm_application: ['SELECT', 'INSERT', 'UPDATE'] },
  };
  assert.deepEqual(await differences(name, [event]), [
    'sample.claim_event: a table of the kind "fact" gives nobody UPDATE',
  ]);
});

test('catalogue: a declaration is judged by the roles it is given, the owners as well as the logins', async () => {
  const table: Table = {
    ...partly({ rights: { sample_login: ['SELECT'] } }),
    owner: 'sample_owner',
  };
  const [login] = logins;
  assert.ok(login);
  const own = { owners: [{ name: 'sample_owner' }], logins: [{ ...login, name: 'sample_login' }] };
  const judged = (roles?: typeof own): Promise<string[]> =>
    catalogueDifferences(server.url('postgres'), [table], null, [], undefined, roles);
  assert.deepEqual(await judged(), [
    'sample.claim_event: sample_owner is not an owner of roles.ts',
    'sample.claim_event: sample_login is not a login of roles.ts',
  ]);
  const found = await judged({
    ...own,
    logins: [{ ...login, name: 'sample_login', actsAsOwners: false }],
  });
  assert.ok(found.includes('sample.claim_event: declared in tables.ts and not in the database'));
});

test('catalogue: a right that the declaration does not give, or one it gives and the table lacks, is reported', async () => {
  const name = database();
  asOwner(
    name,
    `GRANT UPDATE, TRUNCATE ON sample.claim_event TO rcm_application;
     GRANT SELECT ON sample.signing_key TO PUBLIC;
     GRANT UPDATE (made_by) ON sample.work_item TO rcm_application;
     GRANT SELECT (note) ON sample.claim_state TO PUBLIC;
     REVOKE SELECT ON sample.claim_state FROM rcm_application;
     GRANT SELECT ON sample.firm_setting TO rcm_application WITH GRANT OPTION;`,
  );
  assert.deepEqual(
    await differences(name),
    sorted([
      'sample.claim_event: rcm_application TRUNCATE is held and not declared',
      'sample.claim_event: rcm_application UPDATE is held and not declared',
      'sample.claim_state: PUBLIC SELECT(note) is held and not declared',
      'sample.claim_state: rcm_application SELECT is declared and not held',
      'sample.firm_setting: rcm_application SELECT WITH GRANT OPTION is held and not declared',
      'sample.firm_setting: rcm_application SELECT is declared and not held',
      'sample.signing_key: PUBLIC SELECT is held and not declared',
      'sample.work_item: rcm_application UPDATE(made_by) is held and not declared',
    ]),
  );
});

test('catalogue: a right to change one column more or less than declared is reported [LD-178]', async () => {
  const name = database();
  const table = partly({ kind: 'editable', updatableColumns: ['note', 'made_by'] });
  const declared = all.map((one) => (one.name === table.name ? table : one));
  asOwner(
    name,
    `REVOKE ALL ON sample.claim_event FROM rcm_application, rcm_emergency;
     REVOKE INSERT (note) ON sample.claim_event FROM rcm_application;
     GRANT SELECT, INSERT, UPDATE (note, id) ON sample.claim_event TO rcm_application`,
  );
  const ofRights = async (tablesOf: Table[]): Promise<string[]> =>
    (await differences(name, tablesOf)).filter((line) => !line.includes('policy'));
  assert.deepEqual(await ofRights(declared), [
    'sample.claim_event: rcm_application UPDATE(id) is held and not declared',
    'sample.claim_event: rcm_application UPDATE(made_by) is declared and not held',
  ]);
  const gone = declared.map((one) =>
    one === table ? { ...table, updatableColumns: ['note', 'id', 'pet_name'] } : one,
  );
  assert.deepEqual(await ofRights(gone), [
    'sample.claim_event: rcm_application UPDATE(pet_name) is declared and not held',
    'sample.claim_event: tables.ts names the column pet_name, which is not there',
  ]);
});

test('catalogue: a right on a schema, a sequence, a view or on what is made later is reported; so is a table of another server', async () => {
  const name = database();
  asOwner(
    name,
    `GRANT CREATE ON SCHEMA sample TO rcm_application;
     GRANT USAGE ON SCHEMA platform TO PUBLIC;
     ALTER DEFAULT PRIVILEGES IN SCHEMA sample GRANT SELECT ON TABLES TO rcm_application;
     CREATE SEQUENCE sample.counter;
     GRANT USAGE ON SEQUENCE sample.counter TO rcm_application;
     CREATE VIEW sample.events WITH (security_invoker = true) AS SELECT id FROM sample.claim_event;
     GRANT SELECT ON sample.events TO rcm_application;
     GRANT INSERT ON sample.events TO rcm_emergency;
     GRANT SELECT ON sample.events TO PUBLIC;
     GRANT UPDATE (id) ON sample.events TO rcm_application;
     ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO PUBLIC;`,
  );
  server.sql(
    name,
    `GRANT USAGE ON LANGUAGE plpgsql TO rcm_application;
     GRANT USAGE ON LANGUAGE plpgsql TO rcm_owner_scope WITH GRANT OPTION;
     GRANT CREATE ON SCHEMA platform TO rcm_application;
     GRANT CREATE ON SCHEMA sample TO rcm_owner_scope;
     GRANT USAGE ON SCHEMA sample TO rcm_owner_scope WITH GRANT OPTION;
     CREATE FOREIGN DATA WRAPPER nowhere;
     CREATE SERVER far FOREIGN DATA WRAPPER nowhere;
     CREATE FOREIGN TABLE sample.far_rows (id uuid) SERVER far;`,
  );
  assert.deepEqual(
    await differences(name),
    sorted([
      'sample.counter: rcm_application USAGE is held on it',
      'sample.events: PUBLIC SELECT is held on it',
      'sample.events: rcm_emergency INSERT is held on it',
      'sample.events: rcm_application UPDATE(id) is held on it',
      'what rcm_owner_tables makes later: every role may run its functions',
      'sample.far_rows: a table of another server is not allowed',
      `sample.far_rows: owned by postgres, ${notAnOwner}`,
      'schema platform: PUBLIC USAGE is held on it',
      'language plpgsql: rcm_application USAGE is held on it',
      'language plpgsql: rcm_owner_scope USAGE WITH GRANT OPTION is held on it',
      'schema platform: rcm_application CREATE is held on it',
      'schema sample: rcm_application CREATE is held on it',
      'schema sample: rcm_owner_scope CREATE is held on it',
      'schema sample: rcm_owner_scope USAGE WITH GRANT OPTION is held on it',
      'what rcm_owner_tables makes later in sample: rcm_application SELECT comes with it',
    ]),
  );
});

test('policies: a policy that differs from the generated text is reported', async () => {
  const name = database();
  const usingOf = (table: string, command: string): string => {
    const policy = generate(sample(table)).policies.find(
      (candidate) => candidate.command === command && candidate.role === 'rcm_application',
    );
    assert.ok(policy?.using, `${table} ${command}`);
    return policy.using;
  };
  asOwner(
    name,
    `DROP POLICY rcm_application_select ON sample.work_item;
     CREATE POLICY rcm_application_select ON sample.work_item FOR SELECT TO rcm_application
       USING (firm_id = (select platform.scope_firm()));
     ALTER POLICY rcm_application_update ON sample.work_item WITH CHECK (firm_id = (select platform.scope_firm()));
     DROP POLICY rcm_application_delete ON sample.work_item;
     CREATE POLICY rcm_application_delete ON sample.work_item AS RESTRICTIVE FOR DELETE TO rcm_application
       USING (${usingOf('work_item', 'DELETE')});
     DROP POLICY rcm_application_select ON sample.firm_setting;
     CREATE POLICY rcm_application_select ON sample.firm_setting FOR ALL TO rcm_application
       USING (${usingOf('firm_setting', 'SELECT')});
     ALTER POLICY rcm_emergency_select ON sample.claim_event TO rcm_emergency, rcm_application;
     DROP POLICY rcm_application_insert ON sample.claim_event;
     CREATE POLICY helpful ON sample.claim_state FOR SELECT TO rcm_application USING (true);
     CREATE POLICY own ON sample.signing_key FOR SELECT TO rcm_application USING (firm_id IS NOT NULL);`,
  );
  assert.deepEqual(
    await differences(name),
    sorted([
      'sample.claim_event: the policy rcm_application_insert is missing',
      'sample.claim_event: the policy rcm_emergency_select differs from the generated one',
      'sample.claim_state: the policy helpful is not a generated one',
      'sample.firm_setting: the policy rcm_application_select differs from the generated one',
      'sample.signing_key: the policy own is not a generated one',
      'sample.work_item: the policy rcm_application_delete differs from the generated one',
      'sample.work_item: the policy rcm_application_select differs from the generated one',
      'sample.work_item: the policy rcm_application_update differs from the generated one',
    ]),
  );
  assert.equal(
    server.sql(name, "SELECT count(*) FROM pg_namespace WHERE nspname = 'rcm_compare'"),
    '0',
    'the comparison leaves nothing behind',
  );
});

test('catalogue: a key without the firm, or an id without its default, is reported [ADR-041]', async () => {
  const name = database();
  const inFirm = 'FOREIGN KEY (firm_id, item) REFERENCES sample.work_item (firm_id, id)';
  asOwner(
    name,
    `ALTER TABLE sample.work_item
       ADD CONSTRAINT work_item_firm_id UNIQUE (firm_id, id),
       ADD CONSTRAINT work_item_wide UNIQUE (id, account_id, firm_id),
       ADD CONSTRAINT work_item_note UNIQUE (note);
     CREATE TABLE sample.line (
       id uuid PRIMARY KEY DEFAULT uuidv7(), firm_id uuid NOT NULL, practice_id uuid, note text,
       item uuid, item_firm uuid,
       applied text CONSTRAINT line_applied REFERENCES platform.schema_migration (name),
       CONSTRAINT line_item FOREIGN KEY (item) REFERENCES sample.work_item (id),
       CONSTRAINT line_in_firm ${inFirm},
       CONSTRAINT line_swapped FOREIGN KEY (item, firm_id) REFERENCES sample.work_item (firm_id, id),
       CONSTRAINT line_crossed FOREIGN KEY (item, firm_id, item_firm)
         REFERENCES sample.work_item (id, account_id, firm_id),
       CONSTRAINT line_cascade ${inFirm} ON DELETE CASCADE,
       CONSTRAINT line_follow ${inFirm} ON UPDATE SET NULL,
       CONSTRAINT line_loose ${inFirm} NOT ENFORCED);
     CREATE TABLE sample.bare (id uuid PRIMARY KEY, firm_id uuid NOT NULL, practice_id uuid);
     ALTER TABLE sample.line ADD CONSTRAINT line_later ${inFirm} NOT VALID;
     CREATE UNIQUE INDEX work_item_cover ON sample.work_item (note) INCLUDE (firm_id);
     CREATE UNIQUE INDEX work_item_id_wide ON sample.work_item (id) INCLUDE (note);
     ALTER TABLE sample.work_item ADD CONSTRAINT work_item_apart EXCLUDE USING btree (firm_id WITH =, note WITH =);
     ALTER TABLE sample.work_item ADD CONSTRAINT work_item_bare EXCLUDE USING btree (note WITH =);
     CREATE TABLE sample.odd (firm_id inet, CONSTRAINT odd_near EXCLUDE USING gist (firm_id inet_ops WITH &&));
     ALTER TABLE sample.line ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
     ALTER TABLE sample.bare ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;`,
  );
  const quiet = { ...sample('claim_state'), rights: {} };
  const line: Table = { ...quiet, name: 'sample.line', text: { note: 'firm', applied: 'code' } };
  const bare: Table = { ...quiet, name: 'sample.bare', text: {} };
  assert.deepEqual(
    await differences(name, [...all, line, bare]),
    sorted([
      'sample.bare: firm_id is not part of a foreign key to a firm',
      'sample.bare: id does not default to uuidv7()',
      'sample.line: firm_id is not part of a foreign key to a firm',
      'sample.line: the foreign key line_cascade changes or removes rows by itself',
      'sample.line: the foreign key line_crossed does not pair firm_id with firm_id',
      'sample.line: the foreign key line_follow changes or removes rows by itself',
      'sample.line: the foreign key line_item does not pair firm_id with firm_id',
      'sample.line: the foreign key line_later is not validated',
      'sample.work_item: the unique index work_item_cover does not hold firm_id',
      'sample.work_item: the exclusion constraint work_item_bare does not hold firm_id with =',
      'sample.odd: not declared in tables.ts',
      'sample.odd: firm_id is not part of a foreign key to a firm',
      'sample.odd: the exclusion constraint odd_near does not hold firm_id with =',
      'sample.line: the foreign key line_loose is not enforced',
      'sample.line: the foreign key line_swapped does not pair firm_id with firm_id',
      'sample.work_item: the unique index work_item_note does not hold firm_id',
    ]),
  );
});

test('catalogue: a table below another is closed by its own name; plain inheritance is reported [ADR-030]', async () => {
  const name = database();
  const monthly: Table = { ...sample('claim_event'), name: 'sample.monthly' };
  const middle = '80000000-0000-7000-8000-000000000000';
  asOwner(
    name,
    `CREATE TABLE sample.monthly (${sampleColumns}) PARTITION BY RANGE (id);
     ${render(monthly)}
     CREATE TABLE sample.monthly_a PARTITION OF sample.monthly FOR VALUES FROM (MINVALUE) TO ('${middle}');
     CREATE TABLE sample.monthly_b PARTITION OF sample.monthly FOR VALUES FROM ('${middle}') TO (MAXVALUE);
     CREATE TABLE sample.monthly_c (LIKE sample.monthly);
     ALTER TABLE sample.monthly_a ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
     ALTER TABLE sample.monthly_b ENABLE ROW LEVEL SECURITY;
     GRANT SELECT ON sample.monthly_a TO rcm_application;
     GRANT UPDATE (note) ON sample.monthly_a TO rcm_application;
     CREATE TABLE sample.parent_of (LIKE sample.claim_state);
     ALTER TABLE sample.claim_state INHERIT sample.parent_of;`,
  );
  assert.deepEqual(
    await differences(name, [...all, monthly]),
    sorted([
      'sample.claim_state: inherits from sample.parent_of',
      'sample.monthly: is divided into parts and is not declared monthly',
      'sample.monthly_a: rcm_application SELECT is held on it',
      'sample.monthly_a: rcm_application UPDATE(note) is held on it',
      'sample.monthly_b: row security is not enabled and forced',
      'sample.monthly_c: firm_id is not part of a foreign key to a firm',
      'sample.monthly_c: not declared in tables.ts',
      'sample.parent_of: firm_id is not part of a foreign key to a firm',
      'sample.parent_of: not declared in tables.ts',
    ]),
  );
});

test('catalogue: a right to set a server parameter is reported', async () => {
  const name = database();
  // The right belongs to the whole server, so it is taken back whatever the test finds.
  server.sql(name, 'GRANT SET ON PARAMETER session_replication_role TO rcm_application;');
  try {
    assert.deepEqual(await differences(name), [
      'parameter session_replication_role: rcm_application SET is held on it',
    ]);
  } finally {
    server.sql(name, 'REVOKE SET ON PARAMETER session_replication_role FROM rcm_application;');
  }
});

test('catalogue: whatever belongs to a role that is not an owner is reported', async () => {
  const name = database();
  server.sql(
    name,
    `ALTER TABLE sample.signing_key OWNER TO rcm_application;
     ALTER TABLE sample.claim_state OWNER TO postgres;
     CREATE SCHEMA elsewhere;
     CREATE FUNCTION elsewhere.helper() RETURNS integer LANGUAGE sql AS 'SELECT 1';`,
  );
  assert.deepEqual(
    await differences(name),
    sorted([
      'elsewhere.helper(): every role may run this function',
      'elsewhere.helper(): not declared in functions.ts',
      `elsewhere.helper(): owned by postgres, ${notAnOwner}`,
      'sample.claim_state: belongs to postgres, and tables.ts says rcm_owner_tables',
      `sample.claim_state: owned by postgres, ${notAnOwner}`,
      'sample.signing_key: belongs to rcm_application, and tables.ts says rcm_owner_tables',
      `sample.signing_key: owned by rcm_application, ${notAnOwner}`,
      `schema elsewhere: owned by postgres, ${notAnOwner}`,
    ]),
  );
});

test('catalogue: a table that belongs to another owner than its declaration says is reported [ADR-003]', async () => {
  const name = database();
  server.sql(name, 'ALTER TABLE platform.scope_key OWNER TO rcm_owner_tables');
  assert.deepEqual(await differences(name), [
    'platform.scope_key: belongs to rcm_owner_tables, and tables.ts says rcm_owner_scope',
  ]);
  assert.deepEqual(
    declarationProblems([
      { ...samples[0], name: 'sample.other', owner: 'rcm_application' } as Table,
    ]),
    ['sample.other: rcm_application is not an owner of roles.ts'],
  );
});

test('catalogue: an owner-rights view, a materialised view, a public function and an open policy are each reported [ADR-041]', async () => {
  const name = database();
  asOwner(
    name,
    `CREATE VIEW sample.events AS SELECT id FROM sample.claim_event;
     CREATE VIEW sample.events_checked WITH (security_invoker = true) AS SELECT id FROM sample.claim_event;
     CREATE MATERIALIZED VIEW sample.events_kept AS SELECT id FROM sample.claim_event;
     CREATE FUNCTION sample.for_nobody() RETURNS integer LANGUAGE sql AS 'SELECT 1';
     CREATE FUNCTION sample.as_owner() RETURNS integer LANGUAGE sql SECURITY DEFINER
       SET search_path = pg_catalog AS 'SELECT 1';
     CREATE FUNCTION sample.for_all() RETURNS integer LANGUAGE sql AS 'SELECT 1';
     GRANT EXECUTE ON FUNCTION sample.for_all() TO PUBLIC;
     CREATE POLICY open_door ON sample.work_item FOR INSERT TO rcm_application WITH CHECK (true);
     CREATE RULE swallow AS ON INSERT TO sample.claim_state DO INSTEAD NOTHING;
     GRANT EXECUTE ON FUNCTION sample.for_nobody() TO rcm_application WITH GRANT OPTION;`,
  );
  // An event trigger is the superuser's to make; its functions are handed to the owner.
  server.sql(
    name,
    `CREATE FUNCTION sample.on_write() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
     REVOKE EXECUTE ON FUNCTION sample.on_write() FROM PUBLIC;
     ALTER FUNCTION sample.on_write() OWNER TO rcm_owner_tables;
     CREATE TRIGGER watch AFTER INSERT ON sample.work_item FOR EACH ROW EXECUTE FUNCTION sample.on_write();
     CREATE TRIGGER asleep AFTER INSERT ON sample.claim_event FOR EACH ROW EXECUTE FUNCTION sample.on_write();
     ALTER TABLE sample.claim_event DISABLE TRIGGER asleep;
     CREATE FUNCTION sample.on_change() RETURNS event_trigger LANGUAGE plpgsql AS 'BEGIN END';
     REVOKE EXECUTE ON FUNCTION sample.on_change() FROM PUBLIC;
     ALTER FUNCTION sample.on_change() OWNER TO rcm_owner_tables;
     CREATE EVENT TRIGGER watcher ON ddl_command_end EXECUTE FUNCTION sample.on_change();`,
  );
  assert.deepEqual(
    await differences(name),
    sorted([
      "sample.as_owner(): runs with its owner's rights and is not declared in functions.ts",
      'sample.claim_event: has the trigger asleep',
      'sample.claim_event: the trigger asleep is switched off',
      'sample.claim_state: has the rule swallow',
      "sample.events: the view does not read with its reader's rights: write security_invoker = true",
      'sample.events_kept: a materialised view is not allowed',
      'sample.for_all(): every role may run this function',
      'sample.for_all(): not declared in functions.ts',
      'sample.for_nobody(): not declared in functions.ts',
      'sample.for_nobody(): rcm_application EXECUTE WITH GRANT OPTION is held on it',
      'sample.on_change(): not declared in functions.ts',
      'sample.on_write(): not declared in functions.ts',
      'the event trigger watcher is not allowed',
      'sample.work_item: has the trigger watch',
      'sample.work_item: the policy open_door is not a generated one',
    ]),
  );
});

test('catalogue: a declared trigger that is gone, changed or switched off is reported [ADR-005]', async () => {
  const name = database();
  assert.deepEqual(await differences(name), []);
  const [guard, whole] = ['action_only_grows', 'action_never_emptied'];
  const after = async (statements: string): Promise<string[]> => {
    asOwner(name, statements);
    return await differences(name);
  };
  const off = (trigger: string): string => `audit.action: the trigger ${trigger} is switched off`;
  // Each of these the owner of the table may do.
  assert.deepEqual(await after(`ALTER TABLE audit.action DISABLE TRIGGER ${guard}`), [off(guard)]);
  assert.deepEqual(await after(`ALTER TABLE audit.action ENABLE REPLICA TRIGGER ${guard}`), [
    off(guard),
  ]);
  assert.deepEqual(await after('ALTER TABLE audit.action DISABLE TRIGGER USER'), [
    off(whole),
    off(guard),
  ]);
  assert.deepEqual(await after('ALTER TABLE audit.action ENABLE TRIGGER USER'), []);

  const made = (when = '', trigger = guard): string =>
    `CREATE OR REPLACE TRIGGER ${trigger} BEFORE DELETE OR UPDATE ON audit.action
       FOR EACH ROW ${when} EXECUTE FUNCTION platform.audit_action_kept()`;
  assert.deepEqual(await after(made('WHEN (false)')), [
    `audit.action: the trigger ${guard} is not the one that tables.ts declares`,
  ]);
  assert.deepEqual(await after(made()), []);
  const missing = `audit.action: the trigger ${guard} is declared in tables.ts and not in the database`;
  assert.deepEqual(await after(`DROP TRIGGER ${guard} ON audit.action`), [missing]);
  // Under another name it is another one.
  assert.deepEqual(await after(made('', 'watch')), [
    'audit.action: has the trigger watch',
    missing,
  ]);
  assert.deepEqual(await after(`DROP TRIGGER watch ON audit.action; ${made()}`), []);
});

test('kinds: a text column that is classified nowhere fails; so does a column the declaration names and the table lacks [ADR-050]', async () => {
  const name = database();
  asOwner(
    name,
    `CREATE TYPE sample.mood AS ENUM ('calm');
     CREATE DOMAIN sample.label AS text;
     ALTER TABLE sample.firm_setting
       ADD COLUMN body jsonb, ADD COLUMN tags text[], ADD COLUMN words tsvector, ADD COLUMN host inet,
       ADD COLUMN label sample.label, ADD COLUMN "constructor" text, ADD COLUMN gone text,
       ADD COLUMN amount integer, ADD COLUMN stamps timestamptz[], ADD COLUMN mood sample.mood;
     ALTER TABLE sample.firm_setting DROP COLUMN gone;
     ALTER TABLE sample.claim_event ADD COLUMN scan bytea;
     ALTER TABLE sample.claim_state ALTER COLUMN firm_id DROP NOT NULL;
     ALTER TABLE platform.schema_migration ADD COLUMN firm_id uuid;
     CREATE TABLE sample.thin (${sampleColumns});
     ALTER TABLE sample.thin ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
     CREATE TABLE sample.lone (state text NOT NULL);
     ALTER TABLE sample.lone ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;`,
  );
  const state: Table = {
    ...sample('claim_state'),
    text: { note: 'firm', made_by: 'code', nickname: 'person' },
  };
  const preference: Table = {
    ...sample('preference'),
    writableColumns: ['account_id', 'note', 'pet_name'],
  };
  const thin: Table = {
    ...sample('preference'),
    name: 'sample.thin',
    shape: { by: 'account', column: 'holder_id' },
  };
  // The firm's own table is read by its id.
  const lone: Table = {
    ...sample('claim_state'),
    name: 'sample.lone',
    shape: { by: 'tenant' },
    rights: {},
    text: { state: 'code' },
  };
  const declared = [...all, thin, lone].map(
    (table) => [state, preference].find((changed) => changed.name === table.name) ?? table,
  );
  assert.deepEqual(
    await differences(name, declared),
    sorted([
      'platform.schema_migration: firm_id is not part of a foreign key to a firm',
      'platform.schema_migration: holds firm_id and is declared a platform table',
      'platform.schema_migration: the unique index schema_migration_pkey does not hold firm_id',
      'sample.claim_event: the column scan is not classified in tables.ts',
      'sample.claim_state: firm_id may be empty',
      'sample.claim_state: tables.ts names the column nickname, which is not there',
      'sample.firm_setting: the column body is not classified in tables.ts',
      'sample.firm_setting: the column constructor is not classified in tables.ts',
      'sample.firm_setting: the column host is not classified in tables.ts',
      'sample.firm_setting: the column label is not classified in tables.ts',
      'sample.firm_setting: the column tags is not classified in tables.ts',
      'sample.firm_setting: the column words is not classified in tables.ts',
      'sample.lone: its shape needs the column id, which is not there',
      'sample.preference: rcm_application UPDATE(pet_name) is declared and not held',
      'sample.preference: tables.ts names the column pet_name, which is not there',
      'sample.thin: its shape needs the column holder_id, which is not there',
      'sample.thin: rcm_application SELECT is declared and not held',
      'sample.thin: rcm_application UPDATE(account_id) is declared and not held',
      'sample.thin: rcm_application UPDATE(note) is declared and not held',
    ]),
  );
});

test('catalogue: a firm_id that references no firm is reported [ADR-002]', async () => {
  const name = database();
  const toFirm = 'firm_id uuid NOT NULL REFERENCES identity.firm (id)';
  const bare = 'id uuid PRIMARY KEY DEFAULT uuidv7(), firm_id uuid NOT NULL';
  const middle = '80000000-0000-7000-8000-000000000000';
  asOwner(
    name,
    `ALTER TABLE sample.work_item
       ADD CONSTRAINT work_item_firm_id UNIQUE (firm_id, id),
       ADD CONSTRAINT work_item_turned UNIQUE (id, firm_id),
       ADD CONSTRAINT work_item_account UNIQUE (account_id);
     CREATE TABLE sample.house (id uuid PRIMARY KEY DEFAULT uuidv7());
     CREATE TABLE sample.shed (id uuid PRIMARY KEY DEFAULT uuidv7());
     -- These refer to a firm: straight, through a parent, and to a firm that is declared.
     CREATE TABLE sample.child (${bare}, item uuid NOT NULL,
       FOREIGN KEY (firm_id, item) REFERENCES sample.work_item (firm_id, id));
     CREATE TABLE sample.whole (${bare}, item uuid,
       FOREIGN KEY (firm_id, item) REFERENCES sample.work_item (firm_id, id) MATCH FULL);
     ALTER TABLE sample.child ADD UNIQUE (firm_id, id);
     CREATE TABLE sample.grandchild (${bare}, up uuid NOT NULL,
       FOREIGN KEY (firm_id, up) REFERENCES sample.child (firm_id, id));
     CREATE TABLE sample.second (${bare}, item uuid NOT NULL,
       FOREIGN KEY (item, firm_id) REFERENCES sample.work_item (id, firm_id));
     CREATE TABLE sample.room (id uuid PRIMARY KEY, firm_id uuid NOT NULL REFERENCES sample.house (id));
     CREATE TABLE sample.split (id uuid NOT NULL, ${toFirm}) PARTITION BY RANGE (id);
     CREATE TABLE sample.split_a PARTITION OF sample.split FOR VALUES FROM (MINVALUE) TO ('${middle}');
     -- These do not.
     CREATE TABLE sample.loose (${bare}, UNIQUE (firm_id, id));
     -- With an empty column beside it the whole key is not asked, whatever firm_id holds.
     CREATE TABLE sample.maybe (${bare}, item uuid,
       FOREIGN KEY (firm_id, item) REFERENCES sample.work_item (firm_id, id));
     CREATE TABLE sample.later (${bare});
     ALTER TABLE sample.later ADD FOREIGN KEY (firm_id) REFERENCES identity.firm (id) NOT VALID;
     CREATE TABLE sample.unheld (${bare}, FOREIGN KEY (firm_id) REFERENCES identity.firm (id) NOT ENFORCED);
     CREATE TABLE sample.astray (${bare}, FOREIGN KEY (firm_id) REFERENCES sample.work_item (id));
     CREATE TABLE sample.aside (${bare}, FOREIGN KEY (firm_id) REFERENCES sample.work_item (account_id));
     CREATE TABLE sample.yard (${bare}, FOREIGN KEY (firm_id) REFERENCES sample.shed (id));
     CREATE TABLE sample.turned (${bare}, item uuid NOT NULL,
       FOREIGN KEY (firm_id, item) REFERENCES sample.work_item (id, firm_id));
     CREATE TABLE sample.ring (${bare}, UNIQUE (firm_id, id), up uuid NOT NULL,
       FOREIGN KEY (firm_id, up) REFERENCES sample.ring (firm_id, id));
     CREATE TABLE sample.hung (${bare}, up uuid NOT NULL,
       FOREIGN KEY (firm_id, up) REFERENCES sample.loose (firm_id, id));
     CREATE TABLE sample.cut (id uuid NOT NULL, firm_id uuid NOT NULL) PARTITION BY RANGE (id);
     CREATE TABLE sample.cut_a PARTITION OF sample.cut FOR VALUES FROM (MINVALUE) TO ('${middle}');
     ALTER TABLE sample.signing_key DROP CONSTRAINT signing_key_firm_id_fkey;`,
  );
  // Only what is declared as the table of the firms counts as one.
  const house: Table = { ...sample('claim_state'), name: 'sample.house', shape: { by: 'tenant' } };
  const told = (await differences(name, [...all, house])).filter((line) =>
    line.endsWith(': firm_id is not part of a foreign key to a firm'),
  );
  assert.deepEqual(
    told.map((line) => line.split(':')[0]),
    [
      'sample.aside',
      'sample.astray',
      'sample.cut',
      'sample.hung',
      'sample.later',
      'sample.loose',
      'sample.maybe',
      'sample.ring',
      'sample.signing_key',
      'sample.turned',
      'sample.unheld',
      'sample.yard',
    ],
  );
});

test('catalogue: a unique index of the tenant table other than its key is reported [ADR-002]', async () => {
  const name = database();
  assert.deepEqual(await differences(name), []);
  asOwner(
    name,
    `CREATE UNIQUE INDEX firm_state ON identity.firm (state, id);
     ALTER TABLE identity.firm ADD CONSTRAINT firm_twice UNIQUE (id);
     CREATE INDEX firm_made ON identity.firm (created_at);
     CREATE TABLE sample.house (id uuid PRIMARY KEY DEFAULT uuidv7(), label text);
     CREATE UNIQUE INDEX house_label ON sample.house (label);
     CREATE TABLE sample.hut (id uuid NOT NULL DEFAULT uuidv7(), label text PRIMARY KEY);
     CREATE TABLE sample.shed (id uuid PRIMARY KEY DEFAULT uuidv7(), label text UNIQUE);`,
  );
  const house: Table = { ...sample('claim_state'), name: 'sample.house', shape: { by: 'tenant' } };
  // A key on anything but the id tells as much as any other unique index.
  const hut: Table = { ...house, name: 'sample.hut' };
  const told = (await differences(name, [...all, house, hut])).filter((line) =>
    line.includes('the unique index'),
  );
  assert.deepEqual(told, [
    'identity.firm: the unique index firm_state would tell one firm what another holds',
    'identity.firm: the unique index firm_twice would tell one firm what another holds',
    'sample.house: the unique index house_label would tell one firm what another holds',
    'sample.hut: the unique index hut_pkey would tell one firm what another holds',
  ]);
});
