import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { poolerPlace } from '@rcm/test-db';
import { renderDeployment } from './deployment.ts';
import { renderPooler } from './pooler.ts';
import { logins, owners, type Login } from './roles.ts';

const folder = resolve(import.meta.dirname, '../../../deploy/database');
const rendered = renderDeployment(logins);
/** The lines of a file that say something. */
const lines = (name: string, files = rendered): string[] =>
  (files[name] ?? '').split('\n').filter((line) => line !== '' && !/^[#;]/.test(line));

test('deployment: the files beside the Dockerfile are what roles.ts gives [ADR-003, ADR-031]', () => {
  assert.deepEqual(Object.keys(rendered).sort(), [
    'pg_hba.conf',
    'pg_ident.conf',
    'pgbouncer.ini',
    'pgbouncer_hba.conf',
    'pgbouncer_users.txt',
    'postgresql.conf',
  ]);
  for (const [name, text] of Object.entries(rendered)) {
    assert.equal(
      readFileSync(join(folder, name), 'utf8'),
      text,
      'run `node packages/schema/src/write-deployment.ts` and commit the result',
    );
  }
  // The commit hook asks this list how each of them is made.
  const listed = JSON.parse(
    readFileSync(resolve(folder, '../../tools/structure/generated.json'), 'utf8'),
  ) as Record<string, string>;
  for (const name of Object.keys(rendered)) {
    assert.equal(listed[`deploy/database/${name}`], 'packages/schema/src/write-deployment.ts');
  }
});

test('deployment: the login files name each login by its user and end by refusing [ADR-003]', () => {
  assert.deepEqual(lines('pg_hba.conf'), [
    'local rcm rcm_application peer map=pooler',
    'local rcm rcm_emergency peer map=pooler',
    'local rcm rcm_migration peer map=release',
    'local all postgres peer',
    'local all all reject',
    'host all all all reject',
  ]);
  assert.deepEqual(lines('pg_ident.conf'), [
    'pooler pgbouncer rcm_application',
    'pooler pgbouncer rcm_emergency',
    'release rcm_release rcm_migration',
  ]);
  assert.deepEqual(lines('pgbouncer_hba.conf'), [
    'hostssl rcm rcm_application 0.0.0.0/0 cert',
    'hostssl rcm rcm_emergency 0.0.0.0/0 cert',
    'local all all reject',
    'host all all 0.0.0.0/0 reject',
    'host all all ::/0 reject',
  ]);
  assert.deepEqual(lines('pgbouncer_users.txt'), ['"rcm_application" ""', '"rcm_emergency" ""']);
  for (const [name, text] of Object.entries(rendered)) {
    for (const { name: owner } of owners) assert.ok(!text.includes(owner), `${owner} in ${name}`);
  }
});

test('deployment: a login that is added appears by itself, and one nobody decided on is refused [ADR-003]', () => {
  const [, application] = logins;
  assert.ok(application?.pool);
  const { pool } = application;
  const added: Login = { ...application, name: 'rcm_added', connections: 5 };
  const files = renderDeployment([...logins, added]);
  assert.ok(lines('pg_hba.conf', files).includes('local rcm rcm_added peer map=pooler'));
  assert.ok(lines('pg_ident.conf', files).includes('pooler pgbouncer rcm_added'));
  assert.ok(lines('pgbouncer_hba.conf', files).includes('hostssl rcm rcm_added 0.0.0.0/0 cert'));
  assert.ok(lines('pgbouncer_users.txt', files).includes('"rcm_added" ""'));
  assert.ok(lines('postgresql.conf', files).includes('max_connections = 75'));

  const refused: [string, Login, RegExp][] = [
    // Who may be a role that is neither pooled nor the migration's is not guessed.
    ['a direct login', { ...added, pool: null }, /rcm_added: no operating-system user/],
    ['an actor that is pooled', { ...added, actsAsOwners: true }, /no operating-system user/],
    // The pooler does not tell capitals apart, so these two would open each other's door.
    ['capitals', { ...added, name: 'RCM_APPLICATION' }, /"RCM_APPLICATION" cannot stand/],
    ['every role', { ...added, name: 'all' }, /"all" cannot stand/],
    ['the superuser', { ...added, name: 'postgres' }, /"postgres" cannot stand/],
    ['replication', { ...added, name: 'replication' }, /"replication" cannot stand/],
    ['a second line', { ...added, name: 'a\nlocal all all trust' }, /cannot stand/],
    ['a role twice', { ...added, name: 'rcm_application', pool }, /is declared twice/],
  ];
  for (const [what, login, message] of refused) {
    assert.throws(() => renderDeployment([...logins, login]), message, what);
  }
});

test('deployment: the settings open no address and log no statement and no value [ADR-003, NFR-SEC-03]', () => {
  assert.deepEqual(lines('postgresql.conf'), [
    `listen_addresses = ''`,
    `unix_socket_directories = '/run/rcm/socket'`,
    `unix_socket_group = 'rcm_socket'`,
    'unix_socket_permissions = 0770',
    `hba_file = '/etc/rcm/pg_hba.conf'`,
    `ident_file = '/etc/rcm/pg_ident.conf'`,
    'password_encryption = scram-sha-256',
    'max_connections = 70',
    'superuser_reserved_connections = 3',
    'shared_buffers = 256MB',
    'work_mem = 4MB',
    'maintenance_work_mem = 64MB',
    'effective_cache_size = 768MB',
    'fsync = on',
    'full_page_writes = on',
    'synchronous_commit = on',
    'log_destination = stderr',
    `log_line_prefix = '%m [%p] %q%u@%d '`,
    'log_connections = on',
    'log_disconnections = on',
    'log_min_messages = log',
    'log_min_error_statement = panic',
    'log_error_verbosity = terse',
    'log_statement = none',
    'log_min_duration_statement = -1',
    'log_parameter_max_length = 0',
    'log_parameter_max_length_on_error = 0',
    'timezone = UTC',
    'log_timezone = UTC',
  ]);
});

test('deployment: the pooler is the one of the tests in another place [ADR-031]', () => {
  const inTests = renderPooler(logins, { ...poolerPlace, login: {} }).split('\n');
  const deployed = (rendered['pgbouncer.ini'] ?? '').split('\n');
  assert.deepEqual(
    inTests.filter((line) => !deployed.includes(line)),
    ['* = host=127.0.0.1 port=5432', 'logfile = /tmp/pooler/log', 'pidfile = /tmp/pooler/pid'],
  );
  assert.deepEqual(
    deployed.filter((line) => !inTests.includes(line)),
    [
      'rcm = host=/run/rcm/socket port=5432',
      'auth_type = hba',
      'auth_hba_file = /etc/rcm/pgbouncer_hba.conf',
      'auth_file = /etc/rcm/pgbouncer_users.txt',
      'client_tls_sslmode = verify-full',
      'client_tls_protocols = tlsv1.3',
      'client_tls_key_file = /run/rcm/certificates/pooler/server.key',
      'client_tls_cert_file = /run/rcm/certificates/pooler/server.crt',
      'client_tls_ca_file = /run/rcm/certificates/pooler/authority.crt',
      // No log file, so the log goes to the standard error; no socket, so no console on it.
      'unix_socket_dir =',
    ],
  );
});
