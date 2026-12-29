import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { startServer } from '@rcm/test-db';
import type { DatabaseError } from 'pg';
import { renderBootstrap } from './bootstrap.ts';
import { migrationsFolder, readExceptions } from './files.ts';
import { migrate } from './migrate.ts';
import { logins, owners } from './roles.ts';
import { connected, inTransaction } from './test-support/client.ts';
import { beforeTimeZones } from './test-support/samples.ts';
import { opens, openerSql } from './test-support/scope.ts';

const server = startServer();
after(() => {
  server.stop();
});

const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;
const [firm, person, job, subject] = [uuid('0a'), uuid('c1'), uuid('d1'), uuid('51')];
/** The first file that narrows, and so the first that the release before does not hold. */
const first = '20261228050000';

const widest = `${'a'.repeat(32)}.${'b'.repeat(20)}.${'c'.repeat(9)}`;
const tooWide = `${widest}c`;

const people = `
INSERT INTO identity.firm (id, state, restricted_administration, time_zone) VALUES ('${firm}', 'active', false, 'America/New_York');
INSERT INTO identity.account (id, firm_id, kind, state) VALUES ('${person}', '${firm}', 'firm_user', 'active');
INSERT INTO identity.job
  (id, firm_id, started_by, purpose, all_practices, practice_count, practices_resolved, state)
VALUES ('${job}', '${firm}', '${person}', 'sample.run', true, 0, true, 'queued');
INSERT INTO queue.step_kind (code, of, class, runtime, role, max_crashes, max_failures,
                             purpose_from, owner_table, owner_key, release)
VALUES ('sample.own_kind', 'firm', 'normal', 'none', 'job_normal', 5, 3, 'step', 'sample.page', 'page_key', 'a1b2c3d');`;

/** A row of each of the three tables with the name of an operation in it. */
const rowsWith = (name: string): Record<string, string> => ({
  job_purpose: `
    INSERT INTO identity.job
      (firm_id, started_by, purpose, all_practices, practice_count, practices_resolved, state)
    VALUES ('${firm}', '${person}', '${name}', true, 0, true, 'queued')`,
  step_purpose: `
    INSERT INTO queue.step
      (firm_id, job_id, class, runtime, step_kind, purpose, subject_kind, subject_id, step_key,
       priority, due_at, crashes, failures, max_crashes, max_failures, state)
    VALUES ('${firm}', '${job}', 'normal', 'none', 'sample.own_kind', '${name}', 'sample',
            '${subject}', sha256('one'), 5, now(), 0, 0, 5, 3, 'ready')`,
  operation_name: `
    INSERT INTO platform.operation (name, permissions, release) VALUES ('${name}', '{}', 'a1b2c3d')`,
});

test('purpose: 63 characters are taken by the three tables and signed whole, and 64 by none [LD-192, ADR-002]', async () => {
  assert.deepEqual([widest.length, tooWide.length], [63, 64]);
  const database = server.createDatabase();
  server.sql(database, renderBootstrap(owners, logins));
  await migrate({ url: server.url(database, 'rcm_migration'), folder: migrationsFolder });
  server.sql(database, `${people}\n${openerSql}`);
  await connected(server.url(database), async (client) => {
    const told = async (statement: string): Promise<string> => {
      try {
        await inTransaction(client, () => client.query(statement));
        return 'taken';
      } catch (error) {
        const { code = 'no code', constraint = '' } = error as DatabaseError;
        return `${code} ${constraint}`;
      }
    };
    for (const [check, statement] of Object.entries(rowsWith(widest))) {
      assert.equal(await told(statement), 'taken', check);
    }
    for (const name of [tooWide, `${'a'.repeat(32)}.${'b'.repeat(32)}.${'c'.repeat(14)}`]) {
      for (const [check, statement] of Object.entries(rowsWith(name))) {
        assert.equal(await told(statement), `23514 ${check}`);
      }
    }
    // Every row that was there was read too.
    const { rows } = await client.query<{ conname: string; convalidated: boolean }>(
      `SELECT conname, convalidated FROM pg_constraint
        WHERE conname IN ('job_purpose', 'step_purpose', 'operation_name') ORDER BY conname`,
    );
    assert.deepEqual(rows, [
      { conname: 'job_purpose', convalidated: true },
      { conname: 'operation_name', convalidated: true },
      { conname: 'step_purpose', convalidated: true },
    ]);
  });
  // The longest there is comes whole out of the head: nothing cuts it to that of another.
  await connected(server.url(database, 'rcm_application'), (client) =>
    inTransaction(client, async () => {
      await client.query(opens({ firm, kind: 'job', purpose: widest }));
      const { rows } = await client.query<{ purpose: string }>(
        'SELECT platform.scope_purpose() AS purpose',
      );
      assert.equal(rows[0]?.purpose, widest);
    }),
  );
});

test('purpose: a longer name that is there already ends the release before anything changes [LD-192, ADR-041]', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'purpose-'));
  try {
    for (const name of readdirSync(migrationsFolder)) {
      if (name.endsWith('.sql') && name < first) {
        copyFileSync(join(migrationsFolder, name), join(folder, name));
      }
    }
    writeFileSync(
      join(folder, 'exceptions.json'),
      JSON.stringify(readExceptions(migrationsFolder).filter(({ file }) => file < first)),
    );
    for (const table of ['job_purpose', 'step_purpose', 'operation_name']) {
      const database = server.createDatabase();
      server.sql(database, renderBootstrap(owners, logins));
      const url = server.url(database, 'rcm_migration');
      await migrate({ url, folder });
      server.sql(database, beforeTimeZones(people));
      const state = (): string =>
        server.sql(
          database,
          `SELECT max(name) FROM platform.schema_migration;
           SELECT string_agg(pg_get_constraintdef(oid), E'\\n' ORDER BY conname) FROM pg_constraint
            WHERE conname IN ('job_purpose', 'step_purpose', 'operation_name')`,
        );
      const before = state();
      server.sql(database, rowsWith(tooWide)[table] ?? '');
      await assert.rejects(migrate({ url, folder: migrationsFolder }), (error: unknown) => {
        assert.ok(error instanceof Error);
        // What it says, whoever says it: which rule, and nothing of the name.
        const told = `${error.message} ${error.cause instanceof Error ? error.cause.message : ''}`;
        assert.match(told, /longer than 63 characters/, table);
        assert.doesNotMatch(told, /bbbb/);
        return true;
      });
      assert.equal(state(), before, table);
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
