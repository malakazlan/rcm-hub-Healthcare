import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { startServer } from '@rcm/test-db';
import { renderBootstrap } from './bootstrap.ts';
import { AnotherRunIsActive, NotTheMigrationLogin } from './migrate.ts';
import { asTablesOwner } from './owner-step.ts';
import { logins, owners } from './roles.ts';

const server = startServer();
after(() => {
  server.stop();
});

function made(): string {
  const database = server.createDatabase();
  server.sql(database, renderBootstrap(owners, logins));
  server.sql(database, 'SET ROLE rcm_owner_tables; CREATE TABLE platform.note (word text)');
  return database;
}
const words = (database: string): string =>
  server.sql(database, "SELECT string_agg(word, ',' ORDER BY word) FROM platform.note");

test('owner step: the work is of the owner of tables, and is kept whole or not at all [ADR-049]', async () => {
  const database = made();
  const url = server.url(database, 'rcm_migration');
  const answer = await asTablesOwner(url, async (query) => {
    await query('INSERT INTO platform.note VALUES ($1)', ['kept']);
    return await query<{ role: string }>('SELECT current_user::text AS role');
  });
  assert.deepEqual(answer, [{ role: 'rcm_owner_tables' }]);
  assert.equal(words(database), 'kept');
  const own = new Error('of the work');
  await assert.rejects(
    asTablesOwner(url, async (query) => {
      await query("INSERT INTO platform.note VALUES ('lost')");
      throw own;
    }),
    (error) => error === own,
  );
  assert.equal(words(database), 'kept');
});

test('owner step: a statement that failed is told, though the work went on [ADR-049]', async () => {
  const database = made();
  await assert.rejects(
    asTablesOwner(server.url(database, 'rcm_migration'), async (query) => {
      await query("INSERT INTO platform.note VALUES ('lost')");
      // The transaction is lost with it, whatever the work makes of the error.
      await query('SELECT 1 / 0').catch(() => undefined);
      return 'done';
    }),
    /the step was undone/,
  );
  assert.equal(words(database), '');
});

test('owner step: one at a time, and of the migration login only [ADR-041]', async () => {
  const database = made();
  const url = server.url(database, 'rcm_migration');
  const nothing = (): Promise<void> => Promise.resolve();
  await asTablesOwner(url, () =>
    assert.rejects(asTablesOwner(url, nothing, { waitForRunMs: 0 }), AnotherRunIsActive),
  );
  await asTablesOwner(url, nothing, { waitForRunMs: 0 });
  for (const login of ['rcm_application', undefined]) {
    await assert.rejects(asTablesOwner(server.url(database, login), nothing), NotTheMigrationLogin);
  }
});
