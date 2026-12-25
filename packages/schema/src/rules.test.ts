import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseMigration } from './files.ts';
import { checkMigration, onlineIndexOf, withoutExcepted, type Finding } from './rules.ts';
import { readStatements } from './statements.ts';

const name = '20270101000000_example.sql';

function file(
  up: string,
  { marker = '-- migrate:up', down = '', owner = 'rcm_owner_tables' } = {},
) {
  return `-- owner: ${owner}\n${marker}\n${up}\n-- migrate:down\n${down}`;
}

const rulesOf = (text: string, fileName = name): string[] =>
  checkMigration(parseMigration(fileName, text)).map(({ rule }) => rule);

/** One line of the rules: a statement that is refused, and the nearest one that passes. */
const cases: { rule: string; refused: string; passes: string; lone?: boolean }[] = [
  {
    rule: 'removal',
    refused: 'DROP TABLE platform.old;',
    passes: "COMMENT ON TABLE platform.old IS 'drop this table; later';",
  },
  {
    rule: 'removal',
    refused: 'ALTER TABLE platform.old DROP COLUMN note;',
    passes: 'ALTER TABLE platform.old ADD COLUMN "drop" text;',
  },
  {
    rule: 'rows',
    refused: "UPDATE platform.old SET note = 'x';",
    passes: 'CREATE TABLE platform.fresh (update_count integer NOT NULL);',
  },
  { rule: 'rows', refused: 'DELETE FROM platform.old;', passes: 'CREATE SCHEMA billing;' },
  {
    rule: 'rows',
    refused: 'CREATE TABLE platform.copy AS SELECT * FROM platform.old;',
    passes:
      'CREATE TABLE platform.fresh (a integer, b integer GENERATED ALWAYS AS (a * 2) STORED);',
  },
  { rule: 'rows', refused: 'TRUNCATE platform.old;', passes: 'CREATE SCHEMA billing;' },
  {
    rule: 'rows',
    refused: "INSERT INTO platform.old VALUES ('x');",
    passes: 'CREATE SCHEMA billing;',
  },
  {
    rule: 'type-change',
    refused: 'ALTER TABLE platform.old ALTER COLUMN note TYPE varchar(10);',
    passes: 'ALTER TABLE platform.old ADD COLUMN type text;',
  },
  {
    rule: 'index-not-online',
    refused: 'CREATE INDEX old_note ON platform.old (note);',
    passes:
      'CREATE TABLE platform.fresh (note text); CREATE INDEX fresh_note ON platform.fresh (note);',
  },
  {
    rule: 'constraint-not-valid',
    refused: 'ALTER TABLE platform.old ADD CONSTRAINT note_set CHECK (note IS NOT NULL);',
    passes: 'ALTER TABLE platform.old ADD CONSTRAINT note_set CHECK (note IS NOT NULL) NOT VALID;',
  },
  {
    rule: 'column-default',
    refused: 'ALTER TABLE platform.old ADD COLUMN made timestamptz NOT NULL DEFAULT now();',
    passes: "ALTER TABLE platform.old ADD COLUMN state text NOT NULL DEFAULT 'open';",
  },
  {
    rule: 'column-default',
    refused: 'ALTER TABLE platform.old ADD COLUMN count integer NOT NULL;',
    passes: 'ALTER TABLE platform.old ADD COLUMN count integer DEFAULT -1;',
  },
  {
    rule: 'second-lock',
    refused:
      'ALTER TABLE platform.old ADD COLUMN a text; ALTER TABLE platform.other ADD COLUMN b text;',
    passes:
      'CREATE TABLE platform.fresh (a text); ALTER TABLE platform.fresh ENABLE ROW LEVEL SECURITY; ALTER TABLE platform.fresh FORCE ROW LEVEL SECURITY; ALTER TABLE platform.old ADD COLUMN a text;',
  },
  {
    rule: 'row-security-off',
    refused: 'ALTER TABLE platform.old DISABLE ROW LEVEL SECURITY;',
    passes: 'ALTER TABLE platform.old ENABLE ROW LEVEL SECURITY;',
  },
  {
    rule: 'row-security-off',
    refused: 'ALTER TABLE platform.old NO FORCE ROW LEVEL SECURITY;',
    passes: 'ALTER TABLE platform.old FORCE ROW LEVEL SECURITY;',
  },
  {
    rule: 'definer',
    refused:
      'CREATE FUNCTION platform.f() RETURNS integer LANGUAGE sql SECURITY DEFINER AS $$ SELECT 1 $$;',
    passes:
      "CREATE FUNCTION platform.f() RETURNS text LANGUAGE sql AS $$ SELECT 'SECURITY DEFINER' $$;",
  },
  {
    rule: 'function-replaced',
    refused:
      'CREATE OR REPLACE FUNCTION platform.f() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$;',
    passes: 'CREATE FUNCTION platform.f_2() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$;',
  },
  {
    rule: 'role',
    refused: 'SET ROLE rcm_application;',
    passes: 'GRANT SELECT ON platform.old TO rcm_application;',
  },
  { rule: 'role', refused: 'CREATE ROLE helper;', passes: 'CREATE SCHEMA helper;' },
  {
    rule: 'role',
    refused: 'ALTER ROLE rcm_application BYPASSRLS;',
    passes: 'CREATE SCHEMA helper;',
  },
  {
    rule: 'role',
    refused: 'GRANT rcm_owner_tables TO rcm_application;',
    passes: 'REVOKE INSERT ON platform.old FROM rcm_application;',
  },
  {
    rule: 'role',
    refused: 'ALTER TABLE platform.old OWNER TO rcm_application;',
    passes: 'ALTER TABLE platform.old VALIDATE CONSTRAINT note_set;',
  },
  { rule: 'transaction', refused: 'COMMIT;', passes: "COMMENT ON SCHEMA platform IS 'commit';" },
  { rule: 'transaction', refused: 'ROLLBACK;', passes: 'CREATE SCHEMA billing;' },
  {
    rule: 'view-not-invoker',
    refused: 'CREATE VIEW platform.v AS SELECT 1;',
    passes: 'CREATE VIEW platform.v WITH (security_invoker = true) AS SELECT 1;',
  },
  {
    rule: 'view-not-invoker',
    refused: 'CREATE VIEW platform.v WITH (security_invoker = false) AS SELECT 1;',
    passes: 'CREATE OR REPLACE VIEW platform.v WITH (security_invoker = true) AS SELECT 1;',
  },
  {
    rule: 'not-listed',
    refused: "DO $$ BEGIN EXECUTE 'DROP TABLE platform.old'; END $$;",
    passes: 'CREATE POLICY own_firm ON platform.old USING (true);',
  },
  {
    rule: 'not-listed',
    refused: 'CREATE TEMP TABLE t (a text);',
    passes: 'CREATE TABLE platform.t (a text);',
  },
  {
    rule: 'not-listed',
    refused: 'CREATE MATERIALIZED VIEW platform.m AS SELECT 1;',
    passes: 'CREATE SCHEMA m;',
  },
  { rule: 'not-listed', refused: 'SET lock_timeout = 0;', passes: 'CREATE SCHEMA m;' },
  // A view must say it in the one place and the one form that cannot be mistaken.
  ...[
    'CREATE VIEW platform.v AS SELECT note AS security_invoker FROM platform.old;',
    'CREATE VIEW platform.v (security_invoker) AS SELECT note FROM platform.old;',
    "CREATE VIEW platform.v WITH (security_invoker = 'false') AS SELECT 1;",
    'CREATE VIEW platform.v WITH (security_invoker = f) AS SELECT 1;',
    'CREATE VIEW platform.v WITH (security_invoker) AS SELECT 1;',
  ].map((refused) => ({
    rule: 'view-not-invoker',
    refused,
    passes: 'CREATE VIEW platform.v WITH (security_invoker = true) AS SELECT 1;',
  })),
  {
    rule: 'not-listed',
    refused: 'CREATE SCHEMA s CREATE VIEW v AS SELECT * FROM platform.old;',
    passes: 'CREATE SCHEMA s;',
  },
  {
    rule: 'not-listed',
    refused: 'CREATE SCHEMA s AUTHORIZATION rcm_application;',
    passes: 'CREATE SCHEMA "s t";',
  },
  // "Created in this file" is true only of a table that this file certainly creates.
  {
    rule: 'not-listed',
    refused: 'CREATE TABLE IF NOT EXISTS platform.old (); CREATE SCHEMA a;',
    passes: 'CREATE TABLE platform.fresh (); CREATE SCHEMA a;',
  },
  {
    rule: 'index-not-online',
    refused: 'CREATE TABLE platform."OLD" (); CREATE INDEX ON platform.old (note);',
    passes: 'CREATE TABLE platform."old" (); CREATE INDEX ON platform.old (note);',
  },
  {
    rule: 'index-not-online',
    refused: 'CREATE INDEX old_note ON platform.old (concurrently);',
    passes:
      'CREATE TABLE platform.t (concurrently text); CREATE INDEX ON platform.t (concurrently);',
  },
  {
    rule: 'not-listed',
    refused: 'CREATE INDEX IF NOT EXISTS t_a ON platform.t (a); CREATE TABLE platform.t (a text);',
    passes: 'CREATE UNIQUE INDEX t_a ON platform.t (a); CREATE TABLE platform.t (a text);',
  },
  {
    rule: 'not-listed',
    refused: 'CREATE TABLE platform.part PARTITION OF platform.old FOR VALUES IN (1);',
    passes: 'CREATE TABLE platform.fresh (a integer) PARTITION BY LIST (a);',
  },
  {
    rule: 'not-listed',
    refused: 'CREATE TABLE platform.fresh (a integer) INHERITS (platform.old);',
    passes: 'CREATE TABLE platform.fresh (LIKE platform.old);',
  },
  // A constraint on a table in use reads no row and builds no index.
  ...[
    'ALTER TABLE platform.old ADD CONSTRAINT k CHECK (NOT valid);',
    'ALTER TABLE platform.old ADD CONSTRAINT k UNIQUE (note) USING INDEX TABLESPACE pg_default;',
    'ALTER TABLE platform.old ADD UNIQUE (note);',
  ].map((refused) => ({
    rule: 'constraint-not-valid',
    refused,
    passes: 'ALTER TABLE platform.old ADD CONSTRAINT k UNIQUE USING INDEX old_note;',
  })),
  // A new column of a table in use: every form that rewrites the table or reads its rows.
  ...[
    'z serial',
    'z bigserial',
    'z integer GENERATED ALWAYS AS IDENTITY',
    'z text GENERATED ALWAYS AS (note) STORED',
    'z float8 DEFAULT 1 OPERATOR(pg_catalog.+) random()',
    'z integer DEFAULT 1 + 1',
    'z integer UNIQUE',
    'z integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY',
    'z integer DEFAULT 1 CHECK (z > 0)',
    'z integer DEFAULT 1 REFERENCES platform.other',
    'z timestamptz NOT NULL DEFAULT clock_timestamp()',
    'IF NOT EXISTS z text',
    'z some_domain',
  ].map((column) => ({
    rule: 'column-default',
    refused: `ALTER TABLE platform.old ADD COLUMN ${column};`,
    passes: 'ALTER TABLE platform.old ADD z timestamp with time zone NULL, ADD COLUMN y text[];',
  })),
  // One statement of a file may shut an existing table; nothing else of it locks another.
  ...[
    'CREATE POLICY p ON platform.one USING (firm_id IS NOT NULL); CREATE POLICY p ON platform.two USING (firm_id IS NOT NULL);',
    'CREATE TABLE platform.fresh (a uuid REFERENCES platform.other); ALTER TABLE platform.old ADD COLUMN a text;',
    'ALTER TABLE platform.old ADD COLUMN a text; CREATE TABLE platform.fresh (a uuid REFERENCES platform.other);',
    'CREATE TABLE platform.fresh (a uuid); ALTER TABLE platform.fresh ADD CONSTRAINT k FOREIGN KEY (a) REFERENCES platform.one; ALTER TABLE platform.old ADD COLUMN a text;',
  ].map((refused) => ({
    rule: 'second-lock',
    refused,
    passes:
      'CREATE TABLE platform.a (a uuid REFERENCES platform.one, b uuid REFERENCES platform.two); CREATE TABLE platform.b (a uuid REFERENCES platform.one); CREATE POLICY p ON platform.a USING (a IS NOT NULL);',
  })),
  // A grant gives a named role a right to use, and nothing wider.
  ...[
    'GRANT SELECT ON platform.old TO PUBLIC;',
    'GRANT SELECT ON platform.old TO rcm_application WITH GRANT OPTION;',
    'GRANT CREATE ON SCHEMA platform TO rcm_application;',
    'GRANT TEMPORARY ON DATABASE app TO rcm_application;',
    'GRANT ALL ON platform.old TO rcm_application;',
    'GRANT TRUNCATE ON platform.old TO rcm_application;',
    'GRANT SELECT, REFERENCES ON platform.old TO rcm_application;',
    'GRANT USAGE ON LANGUAGE plpgsql TO rcm_application;',
    'GRANT SET ON PARAMETER row_security TO rcm_application;',
  ].map((refused) => ({
    rule: 'grant',
    refused,
    passes:
      'GRANT SELECT, INSERT (name, sha256) ON TABLE platform.old TO rcm_application; GRANT USAGE ON SCHEMA platform TO rcm_application; GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA platform TO rcm_application; REVOKE ALL ON platform.old FROM PUBLIC;',
  })),
  {
    rule: 'not-listed',
    refused: 'ALTER TABLE IF EXISTS platform.old ADD COLUMN a text;',
    passes: 'ALTER TABLE ONLY platform.old ADD COLUMN a text;',
  },
  {
    rule: 'not-listed',
    refused: 'ALTER TABLE platform.old ADD COLUMN a text, ALTER COLUMN b SET NOT NULL;',
    passes: 'ALTER TABLE platform.old ADD COLUMN a text, ADD COLUMN b numeric(12, 2);',
  },
];

test('migrations: each refused statement fails with its reason; its allowed twin passes [ADR-041]', () => {
  for (const { rule, refused, passes } of cases) {
    assert.deepEqual(rulesOf(file(refused)), [rule], refused);
    assert.deepEqual(rulesOf(file(passes)), [], passes);
  }
  // One statement may itself lock two tables, and a new table may point at the changed one.
  for (const passes of [
    'ALTER TABLE platform.one ADD CONSTRAINT k FOREIGN KEY (z) REFERENCES platform.two NOT VALID;',
    'ALTER TABLE platform.one ADD COLUMN a text; CREATE TABLE platform.b (a uuid REFERENCES platform.one);',
  ]) {
    assert.deepEqual(rulesOf(file(passes)), [], passes);
  }
  // A table that may have been there before is not "created in this file".
  assert.deepEqual(
    rulesOf(
      file(
        'CREATE TABLE IF NOT EXISTS platform.old (); ALTER TABLE platform.old ADD COLUMN z timestamptz NOT NULL DEFAULT clock_timestamp();',
      ),
    ),
    ['not-listed', 'column-default'],
  );
  const [finding] = checkMigration(
    parseMigration(name, file('CREATE SCHEMA a;\n\nDROP SCHEMA a;')),
  );
  assert.deepEqual(
    [finding?.file, finding?.line, finding?.rule],
    [name, 5, 'removal'],
    'a finding names the file and the line of its statement',
  );
  assert.match(finding?.reason ?? '', /a release only adds/);
});

test('migrations: an index built online stands alone in a file marked transaction:false', () => {
  const online = 'CREATE INDEX CONCURRENTLY old_note ON platform.old (note);';
  const outside = { marker: '-- migrate:up transaction:false' };
  assert.deepEqual(rulesOf(file(online, outside)), []);
  assert.deepEqual(rulesOf(file(online)), ['not-alone']);
  assert.deepEqual(rulesOf(file(`${online} CREATE SCHEMA a;`, outside)), ['not-alone']);
  assert.deepEqual(rulesOf(file('CREATE SCHEMA a;', outside)), ['not-alone']);
  // The runner looks for the index afterwards, so it must be able to name it.
  for (const unnamed of [
    'CREATE INDEX CONCURRENTLY ON platform.old (note);',
    'CREATE INDEX CONCURRENTLY IF NOT EXISTS old_note ON platform.old (note);',
    'CREATE INDEX CONCURRENTLY old_note ON old (note);',
    'CREATE INDEX CONCURRENTLY "Old note" ON platform.old (note);',
  ]) {
    assert.notDeepEqual(rulesOf(file(unnamed, outside)), [], unnamed);
  }
  assert.deepEqual(onlineIndexOf(parseMigration(name, file(online, outside))), {
    schema: 'platform',
    name: 'old_note',
  });
  assert.equal(onlineIndexOf(parseMigration(name, file('CREATE SCHEMA a;'))), null);
});

test('migrations: a statement hidden behind a quoted body is still read', () => {
  const body =
    "CREATE FUNCTION platform.f() RETURNS text LANGUAGE sql AS $fn$ SELECT 'a;' || $$b;$$ $fn$;";
  assert.deepEqual(rulesOf(file(`${body}\nDROP TABLE platform.old;`)), ['removal']);
  assert.deepEqual(rulesOf(file(`COMMENT ON SCHEMA platform IS 'it''s; here'; DROP SCHEMA a;`)), [
    'removal',
  ]);
  assert.deepEqual(rulesOf(file(`COMMENT ON SCHEMA platform IS E'a\\'; DROP SCHEMA a; --';`)), []);
  assert.deepEqual(
    rulesOf(file('/* a /* nested */ comment; */ DROP SCHEMA a; -- DROP SCHEMA b;')),
    ['removal'],
  );
  assert.equal(readStatements('CREATE SCHEMA a; -- only a comment\n').length, 1);
});

test('migrations: text that PostgreSQL could read another way than the check is refused', () => {
  // Each of these hid a DROP from an earlier form of the reader, and PostgreSQL ran it.
  for (const hidden of [
    'CREATE SCHEMA a; -- note\rDROP TABLE platform.old;',
    'CREATE SCHEMA a; -- note\rCOMMIT;',
    'CREATE SCHEMA \u00e9$$; DROP TABLE platform.old; CREATE TABLE \u00e9$$.t ();',
    'CREATE SCHEMA \u00a0$$; DROP TABLE platform.old; CREATE TABLE \u00a0$$.t ();',
    'CREATE SCHEMA a$$; DROP TABLE platform.old; CREATE TABLE a$$.t ();',
    "COMMENT ON SCHEMA platform IS E'a'\n'\\'' ; DROP TABLE platform.old; --';",
    "COMMENT ON SCHEMA platform IS 'a'\n'b';",
    'CREATE TABLE platform.U&"fresh" (); CREATE INDEX ON platform.U&"old" (note);',
    "COMMENT ON SCHEMA platform IS U&'a';",
    'CREATE SCHEMA "sch\u00e9ma";',
    'SELECT $1;',
  ]) {
    assert.deepEqual(rulesOf(file(hidden)), ['unreadable'], JSON.stringify(hidden));
  }
  // Windows line ends, and any letter inside a string or a comment, are read as they are.
  assert.deepEqual(
    rulesOf(file("COMMENT ON SCHEMA platform IS 'caf\u00e9'; -- caf\u00e9\r\nCREATE SCHEMA a;")),
    [],
  );
});

test('migrations: an unterminated string or dollar quote is refused, not passed', () => {
  for (const open of [
    "COMMENT ON SCHEMA a IS 'open",
    'CREATE FUNCTION f() AS $a$ SELECT 1 $b$;',
    '/* open',
    'CREATE SCHEMA "open;',
  ]) {
    assert.deepEqual(rulesOf(file(`${open}\n`)), ['unreadable'], open);
  }
});

test('migrations: a file needs its name, its header, its two markers and an empty way back', () => {
  assert.deepEqual(rulesOf(file('CREATE SCHEMA a;'), 'add_schema.sql'), ['name']);
  assert.deepEqual(rulesOf(file('CREATE SCHEMA a;', { owner: 'rcm_application' })), ['owner']);
  assert.deepEqual(rulesOf('-- migrate:up\nCREATE SCHEMA a;\n-- migrate:down\n'), ['owner']);
  assert.deepEqual(rulesOf('-- owner: rcm_owner_tables\nCREATE SCHEMA a;\n'), ['markers']);
  assert.deepEqual(rulesOf(file('CREATE SCHEMA a;', { down: 'DROP SCHEMA a;' })), ['way-back']);
  assert.deepEqual(rulesOf(file('')), ['empty']);
});

test('migrations: an exception takes one finding away and must be used', () => {
  const findings: Finding[] = checkMigration(
    parseMigration(name, file('DROP TABLE platform.old;')),
  );
  const exception = { file: name, rule: 'removal', reason: 'the table was never used' };
  assert.deepEqual(withoutExcepted(findings, [exception]), []);
  assert.deepEqual(
    withoutExcepted(findings, [{ ...exception, rule: 'rows' }]).map(({ rule }) => rule),
    ['removal', 'unused-exception'],
  );
  assert.deepEqual(
    withoutExcepted([], [{ ...exception, reason: '' }]).map(({ rule }) => rule),
    ['unused-exception'],
  );
});
