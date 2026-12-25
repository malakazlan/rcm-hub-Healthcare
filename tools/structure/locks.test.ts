import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lockClauses } from './locks.ts';
import { gitFiles, readText } from './repo-files.ts';

/** The only source files that may hold a lock clause, each with what it holds it for. */
const allowed: Record<string, string> = {
  'packages/data/src/locks.ts': 'the lock helper',
  'packages/schema/src/migrate.ts': 'the lock that lets one migration run at a time',
  'packages/schema/src/bootstrap.ts':
    'takes the advisory functions from every role but the migration',
};

test('structure: a lock clause outside the lock helper fails the build [ADR-055]', () => {
  const sources = gitFiles('--cached', '--others', '--exclude-standard').filter(
    (path) =>
      /^(apps|packages|workers|tools)\/.*\.tsx?$/.test(path) &&
      !/\.test\.tsx?$/.test(path) &&
      !path.includes('/test-support/'),
  );
  assert.ok(sources.includes('packages/data/src/locks.ts'));
  const outside = (paths: string[], read: (path: string) => string): string[] =>
    paths.flatMap((path) => {
      const clauses = lockClauses(read(path));
      return clauses.length > 0 && !Object.hasOwn(allowed, path)
        ? [`${path}: ${clauses.join(', ')}: rows are locked through takeLocks of @rcm/data only`]
        : [];
    });
  assert.deepEqual(outside(sources, readText), []);
  // An allowance that is no longer used is a door left open.
  for (const path of Object.keys(allowed)) {
    assert.notDeepEqual(lockClauses(readText(path)), [], `${path} holds no lock clause any more`);
  }
  const sql = 'SELECT id FROM billing.claim WHERE id = $1 FOR UPDATE';
  assert.deepEqual(
    outside(['packages/data/src/locks.ts', 'packages/billing/src/pay.ts', 'toString'], () => sql),
    [
      'packages/billing/src/pay.ts: FOR UPDATE: rows are locked through takeLocks of @rcm/data only',
      'toString: FOR UPDATE: rows are locked through takeLocks of @rcm/data only',
    ],
  );

  const refused: [string, string[]][] = [
    ['SELECT id FROM claim WHERE id = $1 FOR UPDATE', ['FOR UPDATE']],
    ['select 1 from claim\n  for  no key\tupdate nowait', ['for no key update']],
    ['SELECT 1 FROM claim FOR SHARE SKIP LOCKED', ['FOR SHARE']],
    ['SELECT 1 FROM claim FOR KEY SHARE', ['FOR KEY SHARE']],
    ['LOCK TABLE billing.claim IN SHARE MODE', ['LOCK TABLE']],
    ['LOCK billing.claim', ['LOCK billing']],
    ['LOCK ONLY "claim" NOWAIT', ['LOCK ONLY "claim"']],
    ['SELECT pg_advisory_xact_lock($1)', ['pg_advisory']],
    [
      'SELECT pg_try_advisory_lock(1), pg_advisory_unlock_all()',
      ['pg_try_advisory', 'pg_advisory'],
    ],
    ['a FOR UPDATE and a FOR SHARE', ['FOR UPDATE', 'FOR SHARE']],
  ];
  for (const [text, clauses] of refused) assert.deepEqual(lockClauses(text), clauses, text);
  for (const text of [
    'ON CONFLICT (id) DO UPDATE SET note = $1',
    'UPDATE claim SET note = $1',
    'a lock is asked for through the helper',
    'Where it stands in the lock order. The lock helper.',
    'CREATE POLICY p ON claim FOR SELECT USING (true)',
    'SET LOCAL lock_timeout = 200',
    'for (const update of updates) share(update);',
    'const blockTable = 1;',
  ]) {
    assert.deepEqual(lockClauses(text), [], text);
  }
});
