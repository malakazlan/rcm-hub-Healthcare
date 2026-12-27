import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { catalogue, rows } from '@rcm/catalogue';
import { startServer } from '@rcm/test-db';
import { productDatabase } from '@rcm/test-product';
import { actions } from './actions.ts';
import { operations } from './operations.ts';

const server = startServer();
after(() => {
  server.stop();
});

test('catalogue: every action that a migration ships is declared, and the same [ADR-005]', async () => {
  const registry = catalogue(operations, actions);
  assert.ok(registry.ok);
  const declared = rows(registry).actions;
  assert.deepEqual(
    declared.find(({ code }) => code === 'setting.change'),
    {
      code: 'setting.change',
      class: 'change',
      detailKeys: ['key', 'version', 'replaced_version', 'weakens'],
      retired: false,
    },
  );

  const name = await productDatabase(server);
  const shipped = JSON.parse(
    server.sql(
      name,
      `SELECT json_agg(json_build_object('code', code, 'class', class, 'detailKeys', detail_keys))
         FROM audit.action`,
    ),
  ) as { code: string; class: string; detailKeys: string[] }[];
  assert.ok(shipped.some(({ code }) => code === 'setting.change'));
  for (const row of shipped) {
    assert.deepEqual(
      declared.find(({ code }) => code === row.code),
      { ...row, retired: false },
      row.code,
    );
  }
});
