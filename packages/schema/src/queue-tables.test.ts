import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { startServer } from '@rcm/test-db';
import { renderBootstrap } from './bootstrap.ts';
import { catalogueDifferences } from './check-catalogue.ts';
import { migrationsFolder, readExceptions } from './files.ts';
import { migrate } from './migrate.ts';
import { logins, owners } from './roles.ts';
import { attempt, connected, inTransaction } from './test-support/client.ts';
import { asQueue, firm, madeQueue, put } from './test-support/queue.ts';

const server = startServer();
after(() => {
  server.stop();
});
let shared: string;
before(async () => {
  shared = await madeQueue(server);
});

test('queue: a step fails for one of four listed reasons and for no other [ADR-014, LD-191]', async () => {
  for (const table of ['step', 'platform_step']) {
    const [id] = put(server, shared, { of: 1, platform: table === 'platform_step' });
    const failing = (code: string): string =>
      `UPDATE queue.${table} SET state = 'failed', failed_code = '${code}', failed_at = now() WHERE id = '${String(id)}'`;
    await asQueue(server.url(shared), async (client) => {
      for (const code of ['crashes_used_up', 'failures_used_up', 'job_ended', 'cancelled']) {
        await inTransaction(client, async () => {
          assert.equal(await attempt(client, failing(code)), 1, code);
        });
      }
      for (const code of ['gave_up', 'crashes_used', 'job_ended2', 'failed']) {
        await assert.rejects(
          client.query(failing(code)),
          { code: '23514', constraint: `${table}_failed_code_listed` },
          code,
        );
      }
    });
    assert.equal(
      server.sql(
        shared,
        `SELECT convalidated FROM pg_constraint WHERE conname = '${table}_failed_code_listed'`,
      ),
      't',
    );
  }
});

test('queue: the steps that are of no firm have one turn in each class, beside those of the firms [ADR-014, LD-191]', async () => {
  await asQueue(server.url(shared), (client) =>
    inTransaction(client, async () => {
      const turn = (of: string, who: string | null) => ({
        text: 'INSERT INTO queue.turn (class, firm_id, served_at) VALUES ($1, $2, now())',
        values: [of, who],
      });
      for (const [of, who, told] of [
        ['bulk', null, 1],
        ['normal', null, 1],
        ['bulk', firm(1), 1],
        ['bulk', firm(2), 1],
        ['bulk', null, '23505'],
        ['bulk', firm(1), '23505'],
        ['normal', firm(1), 1],
        // Zeros are no firm.
        ['normal', '00000000-0000-0000-0000-000000000000', '23503'],
      ] as const) {
        assert.equal(await attempt(client, turn(of, who)), told, `${of} ${String(who)}`);
      }
    }),
  );
});

test('queue: the migration of the turns refuses a table that holds one [ADR-041, LD-191]', async () => {
  const from = '20261228040000_no_turn_yet.sql';
  const folder = mkdtempSync(join(tmpdir(), 'queue-tables-'));
  try {
    for (const name of readdirSync(migrationsFolder).filter((one) => one < from)) {
      if (name.endsWith('.sql')) copyFileSync(join(migrationsFolder, name), join(folder, name));
    }
    writeFileSync(
      join(folder, 'exceptions.json'),
      JSON.stringify(readExceptions(migrationsFolder).filter(({ file }) => file < from)),
    );
    const database = server.createDatabase();
    server.sql(database, renderBootstrap(owners, logins));
    const url = server.url(database, 'rcm_migration');
    await migrate({ url, folder });
    server.sql(
      database,
      `INSERT INTO identity.firm (id, state, restricted_administration) VALUES ('${firm(1)}', 'active', false);
       INSERT INTO queue.turn (class, firm_id, served_at) VALUES ('bulk', '${firm(1)}', now())`,
    );
    await assert.rejects(migrate({ url, folder: migrationsFolder }), { code: '55000' });
    assert.equal(
      server.sql(
        database,
        `SELECT count(*) FROM platform.schema_migration WHERE name >= '${from}'`,
      ),
      '0',
    );
    server.sql(database, 'DELETE FROM queue.turn');
    await migrate({ url, folder: migrationsFolder });
    assert.deepEqual(await catalogueDifferences(server.url(database)), []);
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test('queue: what a take and a sweep look for has an index on both tables of steps [ADR-014]', async () => {
  await connected(server.url(shared), async (client) => {
    const { rows } = await client.query<{ index: string }>(
      `SELECT pg_get_indexdef(i.indexrelid) AS index FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
        WHERE c.relname ~ '_(next|leased|used_up)$' AND i.indisvalid ORDER BY c.relname`,
    );
    assert.deepEqual(
      rows.map(({ index }) => index),
      [
        ['platform_step', 'concerns'],
        ['step', 'firm_id'],
      ].flatMap(([table = '', party = '']) => [
        `CREATE INDEX ${table}_leased ON queue.${table} USING btree (class, lease_until) WHERE (lease_until IS NOT NULL)`,
        `CREATE INDEX ${table}_next ON queue.${table} USING btree (class, runtime, ${party}, step_kind, priority, due_at) WHERE (state = 'ready'::text)`,
        `CREATE INDEX ${table}_used_up ON queue.${table} USING btree (lease_until) WHERE ((state = 'ready'::text) AND (crashes = max_crashes))`,
      ]),
    );
  });
});
