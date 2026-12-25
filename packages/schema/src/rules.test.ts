import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseMigration } from './files.ts';
import { checkMigration, withoutExcepted, type Finding } from './rules.ts';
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
    passes: 'CREATE OR REPLACE VIEW platform.v WITH (security_invoker) AS SELECT 1;',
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
