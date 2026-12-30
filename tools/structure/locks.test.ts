import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isLockScanned, lockClauses } from './locks.ts';
import { gitFiles, readText } from './repo-files.ts';

/**
 * The only files that may hold a lock clause, each with exactly the clauses it holds:
 * another clause in one of them is as much a lock outside the order as one elsewhere.
 */
const allowed: Record<string, string[]> = {
  // The lock helper.
  'packages/data/src/locks.ts': ['FOR NO KEY UPDATE', 'FOR SHARE'],
  // The lock that lets one migration run at a time.
  'packages/schema/src/migrate.ts': ['pg_advisory'],
  // Takes the advisory functions from every role but the migration login.
  'packages/schema/src/bootstrap.ts': ['pg_advisory'],
  'packages/schema/bootstrap.sql': ['pg_advisory'],
  // A release and a row of a draft lock the version (record 049 point 5): in the database,
  // where the helper cannot stand.
  'packages/schema/migrations/20261227040000_shipped_tables.sql': [
    'FOR NO KEY UPDATE',
    'FOR SHARE',
  ],
  // A practice that is added to a job locks the job, in the database too.
  'packages/schema/migrations/20261228010000_job_and_queue.sql': ['FOR SHARE'],
  // A step that is queued locks its job, which so cannot end before the step is there.
  'packages/schema/migrations/20261228031300_job_open_and_enqueue.sql': ['FOR SHARE'],
  // The take of the queue: one of a class at a time, and the rows of the steps it hands out,
  // which are the first of the lock order. An extension and a sweep hold such rows too.
  'packages/schema/migrations/20261228041100_take_extend_sweep.sql': [
    'FOR NO KEY UPDATE',
    'pg_advisory',
  ],
  // The one function that holds the envelope of a step for the opener of its scope.
  'packages/schema/migrations/20261228052100_step_hold.sql': ['FOR NO KEY UPDATE'],
  // And the one for the opener of a step of the platform.
  'packages/schema/migrations/20261228080200_platform_step_hold.sql': ['FOR NO KEY UPDATE'],
  // The ends of a step: its envelope first, whatever held it before, and then its job.
  'packages/schema/migrations/20261228060100_step_end.sql': ['FOR NO KEY UPDATE'],
  // The stop of a job, in the same order, and the job alone that is settled.
  'packages/schema/migrations/20261228071100_job_stop.sql': ['FOR NO KEY UPDATE'],
  // The ends of a step of the platform, and those of its run that no step can end.
  'packages/schema/migrations/20261228091100_platform_step_end.sql': ['FOR NO KEY UPDATE'],
  // The take, the sweep and the two settlings again, with the locks they had.
  'packages/schema/migrations/20261229030100_no_scope_at_the_queue.sql': [
    'FOR NO KEY UPDATE',
    'pg_advisory',
  ],
  // One begin of an upload of a firm at a time, while the room on the disk is counted.
  'packages/schema/migrations/20261229050450_upload_bytes_awaited.sql': ['pg_advisory'],
  // A step holds the key of a received file and then the file, before it changes its state.
  'packages/schema/migrations/20261229070800_file_check.sql': ['FOR NO KEY UPDATE'],
  // A document is held while its kind is proposed or decided, before the row of the kind.
  'packages/schema/migrations/20261229080400_document_gate.sql': ['FOR NO KEY UPDATE'],
  // The end of a session, or of those of a user by their key: rows of this table alone.
  'packages/schema/migrations/20261229110600_session_functions.sql': ['FOR NO KEY UPDATE'],
  // A hold, a split and an erasure of one practice, or of the firm, one at a time: no login may
  // lock the row of either. `files.hold_lock` says how the two keys come from the uuid.
  'packages/schema/migrations/20261229120300_retention_and_holds.sql': ['pg_advisory'],
  // A removal, a restore and a file that is given up hold the key of the receipt and then the
  // file, before the document.
  'packages/schema/migrations/20261229140300_removal_functions.sql': ['FOR NO KEY UPDATE'],
  // The end of one session again, with the lock it had.
  'packages/schema/migrations/20261230000700_session_functions_by_scope.sql': ['FOR NO KEY UPDATE'],
  // The hold of a file under its check again, with the locks it had.
  'packages/schema/migrations/20261230040100_check_object_functions.sql': ['FOR NO KEY UPDATE'],
  // The three ends of a session: the two of before again, and the one at a limit.
  'packages/schema/migrations/20261230070200_session_end_not_before_activity.sql': [
    'FOR NO KEY UPDATE',
  ],
  // The user whose practices are given or taken away, before the row of the assignment.
  'packages/schema/migrations/20261230080500_practice_assignment_functions.sql': [
    'FOR NO KEY UPDATE',
  ],
  // The user whose role is given or taken away, before the row of the grant; and before the user
  // the firm, where an administrator is taken away.
  'packages/schema/migrations/20261231000500_role_grant_functions.sql': ['FOR NO KEY UPDATE'],
  // A reading holds its file, then the document, then its pages; a person who lets a held one go
  // holds the document and then its pages.
  'packages/schema/migrations/20261231100400_reading_functions.sql': ['FOR NO KEY UPDATE'],
  // The firm that invites, so that two at once count each other.
  'packages/schema/migrations/20261231110300_invitation_functions.sql': ['FOR NO KEY UPDATE'],
  // A page is held while a mask of it is set, after its document.
  'packages/schema/migrations/20261231120400_mask_functions.sql': ['FOR NO KEY UPDATE'],
  // The same of a reading, and a decision on a flag: its page and then the flag.
  'packages/schema/migrations/20270101000100_text_flag_functions.sql': ['FOR NO KEY UPDATE'],
  // What is past its time in the short-lived store, on the way to its removal: it waits for nobody.
  'packages/schema/migrations/20270101010500_challenge_functions.sql': ['FOR NO KEY UPDATE'],
  // The account of a sign-in, whose state is not changed until it is over, before its passkey.
  'packages/schema/migrations/20270101010650_signer_hold.sql': ['FOR SHARE'],
  // The passkey of a sign-in, before the session that the sign-in ends.
  'packages/schema/migrations/20270101010600_session_add.sql': ['FOR NO KEY UPDATE'],
  'packages/schema/schema.sql': ['FOR NO KEY UPDATE', 'FOR SHARE', 'pg_advisory'],
  'packages/key-store/bootstrap.sql': ['pg_advisory'],
  // The scanner names what it looks for.
  'tools/structure/locks.ts': ['LOCK TABLE', 'pg_advisory'],
};

const outside = (paths: string[], read: (path: string) => string): string[] =>
  paths.flatMap((path) => {
    const found = [...new Set(lockClauses(read(path)))].sort();
    const may = Object.hasOwn(allowed, path) ? (allowed[path] ?? []) : [];
    const extra = found.filter((clause) => !may.includes(clause));
    const unused = may.filter((clause) => !found.includes(clause));
    return [
      ...(extra.length > 0
        ? [`${path}: ${extra.join(', ')}: rows are locked through takeLocks of @rcm/data only`]
        : []),
      // An allowance that is no longer used is a door left open.
      ...(unused.length > 0
        ? [`${path}: allowed and not there any more: ${unused.join(', ')}`]
        : []),
    ];
  });

test('structure: a lock clause outside the lock helper fails the build [ADR-055]', () => {
  const sources = gitFiles('--cached', '--others', '--exclude-standard').filter(isLockScanned);
  for (const path of [...Object.keys(allowed), 'apps/api/src/main.ts', 'tools/check/main.ts']) {
    assert.ok(sources.includes(path), `${path} is not read`);
  }
  assert.deepEqual(outside(sources, readText), []);

  const sql = 'SELECT id FROM billing.claim WHERE id = $1 FOR UPDATE';
  assert.deepEqual(
    outside(
      ['packages/billing/src/pay.ts', 'toString', 'packages/schema/src/migrate.ts'],
      () => sql,
    ),
    [
      'packages/billing/src/pay.ts: FOR UPDATE: rows are locked through takeLocks of @rcm/data only',
      'toString: FOR UPDATE: rows are locked through takeLocks of @rcm/data only',
      // Allowed for its advisory lock, and for nothing else.
      'packages/schema/src/migrate.ts: FOR UPDATE: rows are locked through takeLocks of @rcm/data only',
      'packages/schema/src/migrate.ts: allowed and not there any more: pg_advisory',
    ],
  );

  const read = [
    'apps/web/src/page.tsx',
    'packages/billing/src/pay.ts',
    'workers/reader/src/main.mts',
    'tools/check/run.cts',
    'packages/billing/src/old.js',
    'packages/billing/src/old.mjs',
    'packages/billing/src/old.cjs',
    'apps/web/src/old.jsx',
    'packages/schema/migrations/20270101000000_take.sql',
    'packages/schema/schema.sql',
  ];
  const notRead = [
    // Tests set up the locks they test against.
    'packages/billing/src/pay.test.ts',
    'apps/web/src/page.test.tsx',
    'packages/schema/src/test-support/samples.ts',
    'README.md',
    'docs/pay.ts',
    'packages/billing/package.json',
  ];
  assert.deepEqual(read.filter(isLockScanned), read);
  assert.deepEqual(notRead.filter(isLockScanned), []);

  const policy = 'CREATE POLICY clerk_update ON billing.claim FOR UPDATE TO clerk';
  const refused: [string, string[]][] = [
    ['SELECT id FROM claim WHERE id = $1 FOR UPDATE', ['FOR UPDATE']],
    ['select 1 from claim\n  for  no key\tupdate nowait', ['FOR NO KEY UPDATE']],
    ['SELECT 1 FROM claim FOR SHARE SKIP LOCKED', ['FOR SHARE']],
    ['SELECT 1 FROM claim FOR KEY SHARE', ['FOR KEY SHARE']],
    ['SELECT 1 FROM a, b FOR UPDATE OF a', ['FOR UPDATE']],
    ['LOCK TABLE billing.claim IN SHARE MODE', ['LOCK TABLE']],
    ['lock table claim', ['LOCK TABLE']],
    ['LOCK billing.claim', ['LOCK TABLE']],
    ['lock billing.claim in exclusive mode', ['LOCK TABLE']],
    ['LOCK ONLY "claim" NOWAIT', ['LOCK TABLE']],
    ['LOCK CLAIM', ['LOCK TABLE']],
    ['LOCK ${table} IN EXCLUSIVE MODE', ['LOCK TABLE']],
    ['SELECT pg_advisory_xact_lock($1)', ['pg_advisory']],
    ['SELECT pg_try_advisory_lock(1), PG_ADVISORY_UNLOCK_ALL()', ['pg_advisory', 'pg_advisory']],
    ['a FOR UPDATE and a FOR SHARE', ['FOR UPDATE', 'FOR SHARE']],
    // Only the command of a policy is none: a lock beside it, or in words like it, is one.
    [`${policy} USING (true);\nSELECT 1 FROM claim FOR UPDATE;`, ['FOR UPDATE']],
    [`${policy} USING (EXISTS (SELECT 1 FROM claim FOR UPDATE))`, ['FOR UPDATE']],
    [`${policy} USING (EXISTS (SELECT 1 FROM claim FOR SHARE))`, ['FOR SHARE']],
    [`SELECT 1 FROM claim FOR UPDATE; ${policy}`, ['FOR UPDATE']],
    ['CREATE POLICY p ON claim FOR UPDATE', ['FOR UPDATE']],
    ['CREATE POLICY p ON claim FOR UPDATE NOWAIT', ['FOR UPDATE']],
    ['CREATE POLICY p ON claim FOR NO KEY UPDATE TO clerk', ['FOR NO KEY UPDATE']],
    ['CREATE POLICY p ON claim USING (true); SELECT 1 FOR UPDATE TO clerk', ['FOR UPDATE']],
    ['SELECT 1 FROM claim FOR UPDATE TO clerk', ['FOR UPDATE']],
    ['CREATE INDEX p ON claim FOR UPDATE TO clerk', ['FOR UPDATE']],
  ];
  // Every form of a lock on rows, alone and with each word that may follow it.
  for (const clause of ['FOR UPDATE', 'FOR NO KEY UPDATE', 'FOR SHARE', 'FOR KEY SHARE']) {
    for (const more of ['', ' OF claim', ' NOWAIT', ' SKIP LOCKED', ' OF claim NOWAIT', ')', ';']) {
      const text = `SELECT 1 FROM claim ${clause}${more}`;
      for (const written of [text, text.toLowerCase(), text.replaceAll(' ', '\n\t')]) {
        refused.push([written, [clause]], [`${policy} USING (true); ${written}`, [clause]]);
      }
    }
  }
  for (const [text, clauses] of refused) assert.deepEqual(lockClauses(text), clauses, text);
  for (const text of [
    'ON CONFLICT (id) DO UPDATE SET note = $1',
    'UPDATE claim SET note = $1',
    'a lock is asked for through the helper',
    'Where it stands in the lock order. The lock helper.',
    'CREATE POLICY p ON claim FOR SELECT USING (true)',
    // The command of a policy says which statements it judges, and locks nothing.
    `${policy} USING (true) WITH CHECK (true);`,
    'create policy p\n  on claim\n  for update\n  using (true)',
    'CREATE POLICY p ON claim FOR UPDATE WITH CHECK (true)',
    'CREATE POLICY "a p" ON "billing"."claim" AS RESTRICTIVE FOR UPDATE TO clerk',
    `${policy};\n${policy};`,
    'SET LOCAL lock_timeout = 200',
    'for (const update of updates) share(update);',
    'const blockTable = 1; // a block table',
    'UNLOCK TABLES',
  ]) {
    assert.deepEqual(lockClauses(text), [], text);
  }
});
