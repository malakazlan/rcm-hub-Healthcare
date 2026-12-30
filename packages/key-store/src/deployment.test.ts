import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { renderDeployment } from '@rcm/schema';
import { deployedDatabases } from './deployed-databases.ts';

const folder = resolve(import.meta.dirname, '../../../deploy/database');
const writer = 'packages/key-store/src/write-deployment.ts';
const rendered = renderDeployment(deployedDatabases);
/** The lines of a file that say something. */
const lines = (name: string): string[] =>
  (rendered[name] ?? '').split('\n').filter((line) => line !== '' && !/^[#;]/.test(line));

test('deployment: the files beside the Dockerfile are what the lists of both databases give [ADR-003, ADR-031, LD-181]', () => {
  assert.deepEqual(Object.keys(rendered).sort(), [
    'pg_hba.conf',
    'pg_ident.conf',
    'pgbouncer.ini',
    'pgbouncer_hba.conf',
    'pgbouncer_users.txt',
    'postgresql.conf',
  ]);
  // The commit hook asks this list how each of them is made.
  const listed = JSON.parse(
    readFileSync(resolve(folder, '../../tools/structure/generated.json'), 'utf8'),
  ) as Record<string, string>;
  for (const [name, text] of Object.entries(rendered)) {
    const committed = readFileSync(join(folder, name), 'utf8');
    assert.equal(committed, text, `run \`node ${writer}\` and commit the result`);
    assert.equal(listed[`deploy/database/${name}`], writer);
  }
});

test('deployment: each login has a door into its own database and no other [ADR-003, LD-181]', () => {
  assert.deepEqual(lines('pg_hba.conf'), [
    'local rcm rcm_application peer map=pooler',
    'local rcm rcm_resolve peer map=pooler',
    'local rcm rcm_emergency peer map=pooler',
    'local rcm rcm_queue peer map=pooler',
    'local rcm rcm_job_interactive peer map=pooler',
    'local rcm rcm_job_normal peer map=pooler',
    'local rcm rcm_job_bulk peer map=pooler',
    'local rcm rcm_migration peer map=release',
    'local rcm_keys rcm_key_service peer map=pooler',
    'local rcm_keys rcm_keys_migration peer map=keyrelease',
    'local all postgres peer',
    'local all all reject',
    'host all all all reject',
  ]);
  assert.deepEqual(lines('pg_ident.conf'), [
    'pooler pgbouncer rcm_application',
    'pooler pgbouncer rcm_resolve',
    'pooler pgbouncer rcm_emergency',
    'pooler pgbouncer rcm_queue',
    'pooler pgbouncer rcm_job_interactive',
    'pooler pgbouncer rcm_job_normal',
    'pooler pgbouncer rcm_job_bulk',
    'release rcm_release rcm_migration',
    'pooler pgbouncer rcm_key_service',
    'keyrelease rcm_keys_release rcm_keys_migration',
  ]);
  assert.deepEqual(lines('pgbouncer_hba.conf'), [
    'hostssl rcm rcm_application 0.0.0.0/0 cert',
    'hostssl rcm rcm_resolve 0.0.0.0/0 cert',
    'hostssl rcm rcm_emergency 0.0.0.0/0 cert',
    'hostssl rcm rcm_queue 0.0.0.0/0 cert',
    'hostssl rcm rcm_job_interactive 0.0.0.0/0 cert',
    'hostssl rcm rcm_job_normal 0.0.0.0/0 cert',
    'hostssl rcm rcm_job_bulk 0.0.0.0/0 cert',
    'hostssl rcm_keys rcm_key_service 0.0.0.0/0 cert',
    'local all all reject',
    'host all all 0.0.0.0/0 reject',
    'host all all ::/0 reject',
  ]);
  assert.deepEqual(lines('pgbouncer_users.txt'), [
    '"rcm_application" ""',
    '"rcm_resolve" ""',
    '"rcm_emergency" ""',
    '"rcm_queue" ""',
    '"rcm_job_interactive" ""',
    '"rcm_job_normal" ""',
    '"rcm_job_bulk" ""',
    '"rcm_key_service" ""',
  ]);
});

test('deployment: the limits leave room for every login of both databases [ADR-031, LD-181]', () => {
  assert.ok(lines('postgresql.conf').includes('max_connections = 114'));
  const pooler = lines('pgbouncer.ini');
  assert.deepEqual(pooler.slice(0, 4), [
    '[databases]',
    'rcm = host=/run/rcm/socket port=5432 max_db_connections=84',
    'rcm_keys = host=/run/rcm/socket port=5432 max_db_connections=20',
    '[pgbouncer]',
  ]);
  assert.ok(pooler.includes('max_client_conn = 408'));
  assert.ok(pooler.includes('pool_mode = transaction'));
  assert.deepEqual(
    pooler.filter((line) => line.startsWith('max_db_connections')),
    [],
    'one limit for all databases would let one take the places of the other',
  );
  // The limits of the role are 5, 5 and 10 seconds, and it waits 2: each here is 2 above.
  assert.equal(
    pooler.at(-1),
    'rcm_key_service = pool_size=20 max_user_client_connections=40 query_wait_timeout=2' +
      ' query_timeout=9 idle_transaction_timeout=7 transaction_timeout=12',
  );
});
