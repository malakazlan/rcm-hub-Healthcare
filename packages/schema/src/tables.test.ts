import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { startServer } from '@rcm/test-db';
import { Client, type DatabaseError } from 'pg';
import { renderBootstrap } from './bootstrap.ts';
import { catalogueDifferences } from './check-catalogue.ts';
import { parseMigration } from './files.ts';
import { declarationProblems, draftMigration, generate, render } from './generate.ts';
import { logins, owners } from './roles.ts';
import { checkMigration } from './rules.ts';
import { tables, type Table } from './tables.ts';
import { samples, sampleSql } from './test-support/samples.ts';

const server = startServer();
after(() => {
  server.stop();
});

const loginNames = logins.map(({ name }) => name);
const all = [...tables, ...samples];
const sample = (name: string): Table => {
  const found = samples.find((table) => table.name === `sample.${name}`);
  assert.ok(found, name);
  return found;
};

/** A bootstrapped database with the sample tables as the generator makes them. */
function database(): string {
  const name = server.createDatabase();
  server.sql(name, renderBootstrap(owners, logins));
  server.sql(name, sampleSql);
  return name;
}

async function as<T>(role: string, name: string, work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: server.url(name, role) });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

const differences = (name: string, declared = all): Promise<string[]> =>
  as('postgres', name, (client) => catalogueDifferences(client, declared));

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

/** The scope a session of the test states: the stand-ins read these settings. */
const scope = (settings: {
  firm?: string;
  practices?: string[];
  all?: boolean;
  permissions?: string;
  account?: string;
}): string =>
  [
    `SET test.firm = '${settings.firm ?? ''}'`,
    `SET test.practices = '${(settings.practices ?? []).join(',')}'`,
    `SET test.whole_firm = '${settings.all ? 'on' : 'off'}'`,
    `SET test.permissions = '${settings.permissions ?? ''}'`,
    `SET test.account = '${settings.account ?? ''}'`,
  ].join('; ');

test('kinds: the declarations are sound; a right outside the kind, an unknown role and an empty reason are refused', () => {
  assert.deepEqual(declarationProblems(all, loginNames), []);

  const event = sample('claim_event');
  const wrong: [Partial<Table>, RegExp][] = [
    [
      { rights: { rcm_application: ['SELECT', 'UPDATE'] } },
      /a table of the kind "fact" gives nobody UPDATE/,
    ],
    [{ kind: 'derived' }, /a table of the kind "derived" gives nobody INSERT/],
    [
      { kind: 'versioned', rights: { rcm_application: ['DELETE'] } },
      /"versioned" gives nobody DELETE/,
    ],
    [
      { rights: { rcm_migration_two: ['SELECT'] } },
      /rcm_migration_two is not a login of roles\.ts/,
    ],
    [{ rights: { rcm_owner_tables: ['SELECT'] } }, /rcm_owner_tables is not a login/],
    [{ shape: { by: 'none' } }, /a table no role reads gives no role a right/],
    [{ shape: { by: 'platform', reason: ' ' } }, /say why it is not a customer table/],
    [
      { shape: { by: 'firm', permission: "x') or true --" } },
      /name the permission as area\.action/,
    ],
    [{ shape: { by: 'account', column: 'id) or (true' } }, /is not a plain name/],
    [{ name: 'claim_event' }, /name it with its schema/],
    [{ erase: { kept: '' } }, /say why its rows are kept/],
    [{ export: { not: '' } }, /say why it is not exported/],
    [{ writableColumns: ['note; DROP'] }, /is not a plain name/],
  ];
  for (const [change, problem] of wrong) {
    const problems = declarationProblems([{ ...event, ...change }], loginNames);
    assert.match(problems.join('\n'), problem, JSON.stringify(change));
  }
  assert.match(declarationProblems([event, event], loginNames).join('\n'), /declared twice/);
});

test('policies: each shape gives its generated text; a reader stands only inside a sub-select [ADR-002]', () => {
  const firm = 'firm_id = (select platform.scope_firm())';
  const practice = `${firm} and ((select platform.scope_all()) or practice_id = any((select platform.scope_practices())::uuid[]))`;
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
  const byPermission = `${firm} and (select platform.scope_has('settings.manage'))`;
  assert.deepEqual([update?.using, update?.check], [byPermission, byPermission]);
  assert.equal(
    generate(sample('preference')).policies[0]?.using,
    `${firm} and account_id = (select platform.scope_account())`,
  );
  assert.deepEqual(generate(sample('signing_key')), { isForced: true, grants: [], policies: [] });

  // The statements themselves, word for word: the catalogue check trusts them on both sides.
  const own = `${firm} and account_id = (select platform.scope_account())`;
  assert.equal(
    render(sample('preference')),
    [
      'ALTER TABLE sample.preference ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;',
      `CREATE POLICY rcm_application_select ON sample.preference FOR SELECT TO rcm_application USING (${own});`,
      `CREATE POLICY rcm_application_update ON sample.preference FOR UPDATE TO rcm_application USING (${own}) WITH CHECK (${own});`,
      'GRANT SELECT ON sample.preference TO rcm_application;',
      'GRANT UPDATE ON sample.preference TO rcm_application;',
    ].join('\n'),
  );
  assert.equal(
    render(sample('signing_key')),
    'ALTER TABLE sample.signing_key ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;',
  );
  const [migrationRecord] = tables;
  assert.ok(migrationRecord);
  assert.equal(
    render(migrationRecord),
    'GRANT SELECT ON platform.schema_migration TO rcm_migration;\nGRANT INSERT ON platform.schema_migration TO rcm_migration;',
  );

  for (const table of samples) {
    for (const { using, check } of generate(table).policies) {
      const text = `${using ?? ''} ${check ?? ''}`;
      const readers = text.match(/platform\.scope_/g)?.length ?? 0;
      const inSubSelect = text.match(/\(select platform\.scope_[a-z]+\([^()]*\)\)/g)?.length ?? 0;
      assert.ok(readers > 0 && readers === inSubSelect, `${table.name}: ${text}`);
    }
  }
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
      [samples.map((table) => table.name), loginNames, rights],
    );
    return rows.map((row) => row.held);
  });
  const declared = samples
    .flatMap((table) =>
      Object.entries(table.rights).flatMap(([role, list]) =>
        list.map((right) => `${table.name} ${role} ${right}`),
      ),
    )
    .sort();
  assert.deepEqual(held, declared);
});

test('kinds: a fact refuses UPDATE, DELETE and TRUNCATE to every runtime role [ADR-041]', async () => {
  const name = database();
  for (const role of ['rcm_application', 'rcm_emergency']) {
    await as(role, name, async (client) => {
      await client.query(
        `SET default_transaction_read_only = off; ${scope({ firm: firmA, all: true })}`,
      );
      for (const statement of [
        "UPDATE sample.claim_event SET note = 'changed'",
        'DELETE FROM sample.claim_event',
        'TRUNCATE sample.claim_event',
        "INSERT INTO sample.claim_state (firm_id) VALUES ('" + firmA + "')",
        'SELECT FROM sample.signing_key',
      ]) {
        assert.equal(await outcome(client, statement), notPermitted, `${role}: ${statement}`);
      }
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
    .map(
      ([firm, practice, account]) =>
        `('${firm ?? ''}', '${practice ?? ''}', '${account ?? ''}', 'kept')`,
    )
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

    await client.query(scope({ firm: firmA, practices: [first] }));
    assert.equal(await count(client, 'work_item'), 1, 'one practice of the firm');
    assert.equal(await count(client, 'firm_setting'), 0, 'the permission is not held');
    const insert = (firm: string, practice: string): string =>
      `INSERT INTO sample.work_item (firm_id, practice_id, note) VALUES ('${firm}', '${practice}', 'new')`;
    assert.equal(await outcome(client, insert(firmA, first)), 1);
    assert.equal(await outcome(client, insert(firmA, second)), notPermitted, 'a practice not held');
    assert.equal(await outcome(client, insert(firmB, third)), notPermitted, 'another firm');
    assert.equal(
      await outcome(
        client,
        `INSERT INTO sample.work_item (firm_id, practice_id, made_by) VALUES ('${firmA}', '${first}', 'somebody')`,
      ),
      notPermitted,
      'a column the database writes',
    );
    assert.equal(
      await outcome(client, "UPDATE sample.work_item SET note = 'mine'"),
      2,
      'its own rows only',
    );
    assert.equal(
      await outcome(client, `UPDATE sample.work_item SET firm_id = '${firmB}'`),
      notPermitted,
      'a row may not leave the scope',
    );
    assert.equal(
      await outcome(client, `UPDATE sample.work_item SET practice_id = '${second}'`),
      notPermitted,
    );
    assert.equal(await outcome(client, 'DELETE FROM sample.work_item'), 2);

    await client.query(
      scope({ firm: firmA, all: true, permissions: 'reports.read,settings.manage' }),
    );
    assert.equal(
      await count(client, 'claim_event'),
      2,
      'every practice of the firm, and no other firm',
    );
    assert.equal(await count(client, 'firm_setting'), 2);
    assert.equal(await count(client, 'preference'), 0, 'no account in the scope');

    await client.query(scope({ firm: firmA, account: me }));
    assert.equal(await count(client, 'preference'), 1, 'the row of the account, in its firm');
    assert.equal(await outcome(client, "UPDATE sample.preference SET note = 'mine'"), 1);
    assert.equal(
      await outcome(client, `UPDATE sample.preference SET account_id = '${other}'`),
      notPermitted,
    );

    await client.query(scope({ firm: firmB, practices: [first, second] }));
    assert.equal(await count(client, 'claim_event'), 0, 'practices of another firm open nothing');
  });
  assert.equal(
    server.sql(name, "SELECT string_agg(note, ',' ORDER BY note) FROM sample.work_item"),
    'kept,kept',
    'the rows outside the scope were never touched',
  );
});

test('catalogue: a table that is not declared, or not forced, is reported [SR-P2-021]', async () => {
  const name = database();
  server.sql(
    name,
    `CREATE TABLE sample.stray (firm_id uuid);
     ALTER TABLE sample.claim_event NO FORCE ROW LEVEL SECURITY;
     ALTER TABLE sample.claim_state DISABLE ROW LEVEL SECURITY;
     ALTER TABLE platform.schema_migration ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;`,
  );
  const nowhere = { ...sample('work_item'), name: 'sample.nowhere' };
  assert.deepEqual(await differences(name, [...all, nowhere]), [
    'platform.schema_migration: has row security and is declared a platform table',
    'sample.claim_event: row security is not enabled and forced',
    'sample.claim_state: row security is not enabled and forced',
    'sample.stray: not declared in tables.ts',
    'sample.nowhere: declared in tables.ts and not in the database',
  ]);
});

test('catalogue: a right that the declaration does not give, or one it gives and the table lacks, is reported', async () => {
  const name = database();
  server.sql(
    name,
    `GRANT UPDATE, TRUNCATE ON sample.claim_event TO rcm_application;
     GRANT SELECT ON sample.signing_key TO PUBLIC;
     GRANT UPDATE (made_by) ON sample.work_item TO rcm_application;
     REVOKE SELECT ON sample.claim_state FROM rcm_application;`,
  );
  assert.deepEqual(await differences(name), [
    'sample.claim_event: rcm_application TRUNCATE is held and not declared',
    'sample.claim_event: rcm_application UPDATE is held and not declared',
    'sample.claim_state: rcm_application SELECT is declared and not held',
    'sample.signing_key: PUBLIC SELECT is held and not declared',
    'sample.work_item: rcm_application UPDATE(made_by) is held and not declared',
  ]);
});

test('policies: a policy that differs from the generated text is reported', async () => {
  const name = database();
  server.sql(
    name,
    `DROP POLICY rcm_application_select ON sample.work_item;
     CREATE POLICY rcm_application_select ON sample.work_item FOR SELECT TO rcm_application
       USING (firm_id = (select platform.scope_firm()));
     ALTER POLICY rcm_application_update ON sample.work_item WITH CHECK (firm_id = (select platform.scope_firm()));
     ALTER POLICY rcm_emergency_select ON sample.claim_event TO rcm_emergency, rcm_application;
     DROP POLICY rcm_application_insert ON sample.claim_event;
     CREATE POLICY helpful ON sample.claim_state FOR SELECT TO rcm_application USING (true);
     CREATE POLICY own ON sample.signing_key FOR SELECT TO rcm_application USING (firm_id IS NOT NULL);`,
  );
  assert.deepEqual(await differences(name), [
    'sample.claim_event: the policy rcm_application_insert is missing',
    'sample.claim_event: the policy rcm_emergency_select differs from the generated one',
    'sample.claim_state: a policy lets every row through',
    'sample.claim_state: the policy helpful is not a generated one',
    'sample.signing_key: the policy own is not a generated one',
    'sample.work_item: the policy rcm_application_select differs from the generated one',
    'sample.work_item: the policy rcm_application_update differs from the generated one',
  ]);
  assert.equal(
    server.sql(name, "SELECT count(*) FROM pg_namespace WHERE nspname = 'rcm_compare'"),
    '0',
    'the comparison leaves nothing behind',
  );
});

test('catalogue: a key without the firm, or an id without its default, is reported [ADR-041]', async () => {
  const name = database();
  server.sql(
    name,
    `CREATE TABLE sample.line (
       id uuid PRIMARY KEY, firm_id uuid NOT NULL, practice_id uuid, note text,
       item uuid CONSTRAINT line_item REFERENCES sample.work_item (id),
       applied text CONSTRAINT line_applied REFERENCES platform.schema_migration (name));
     ALTER TABLE sample.work_item ADD CONSTRAINT work_item_firm_id UNIQUE (firm_id, id);
     ALTER TABLE sample.line ADD CONSTRAINT line_item_in_firm
       FOREIGN KEY (firm_id, item) REFERENCES sample.work_item (firm_id, id);`,
  );
  const line: Table = {
    ...sample('claim_state'),
    name: 'sample.line',
    rights: {},
    text: { note: 'firm', applied: 'code' },
  };
  assert.deepEqual(await differences(name, [...all, line]), [
    'sample.line: row security is not enabled and forced',
    'sample.line: id does not default to uuidv7()',
    'sample.line: the foreign key line_item does not hold firm_id on both sides',
  ]);
});

test('catalogue: an owner-rights view, a materialised view, a public function and an open policy are each reported [ADR-041]', async () => {
  const name = database();
  server.sql(
    name,
    `CREATE VIEW sample.events AS SELECT id FROM sample.claim_event;
     CREATE VIEW sample.events_checked WITH (security_invoker = true) AS SELECT id FROM sample.claim_event;
     CREATE MATERIALIZED VIEW sample.events_kept AS SELECT id FROM sample.claim_event;
     CREATE FUNCTION sample.for_all() RETURNS integer LANGUAGE sql AS 'SELECT 1';
     SET ROLE rcm_owner_tables;
     CREATE FUNCTION sample.for_nobody() RETURNS integer LANGUAGE sql AS 'SELECT 1';
     RESET ROLE;
     CREATE POLICY open_door ON sample.work_item FOR INSERT TO rcm_application WITH CHECK (true);`,
  );
  assert.deepEqual(await differences(name), [
    'sample.work_item: a policy lets every row through',
    'sample.work_item: the policy open_door is not a generated one',
    "sample.events: the view does not read with its reader's rights (security_invoker)",
    'sample.events_kept: a materialised view is not allowed',
    'sample.for_all(): every role may run this function',
  ]);
});

test('kinds: a text column that is classified nowhere fails; so does a column the declaration names and the table lacks [ADR-050]', async () => {
  const name = database();
  server.sql(
    name,
    `ALTER TABLE sample.firm_setting ADD COLUMN body jsonb, ADD COLUMN tags text[], ADD COLUMN amount integer;
     ALTER TABLE sample.claim_event ADD COLUMN scan bytea;`,
  );
  const renamed = {
    ...sample('preference'),
    text: { note: 'firm', made_by: 'code', nickname: 'person' },
  } as Table;
  const declared = all.map((table) => (table.name === renamed.name ? renamed : table));
  assert.deepEqual(await differences(name, declared), [
    'sample.claim_event: the text column scan is not classified in tables.ts',
    'sample.firm_setting: the text column body is not classified in tables.ts',
    'sample.firm_setting: the text column tags is not classified in tables.ts',
    'sample.preference: tables.ts names the column nickname, which is not there',
  ]);
});
