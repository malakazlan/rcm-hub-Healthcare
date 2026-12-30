import assert from 'node:assert/strict';
import { test } from 'node:test';
import { poolerPlace } from '@rcm/test-db';
import { renderDeployment, type DeployedDatabase } from './deployment.ts';
import { renderPooler } from './pooler.ts';
import { logins, owners, type Login } from './roles.ts';

const product: DeployedDatabase = {
  name: 'rcm',
  logins,
  release: { map: 'release', user: 'rcm_release' },
};
/** A database that a package beside this one adds, whose logins have no name of the product. */
const beside: DeployedDatabase = {
  name: 'rcm_other',
  logins: logins.map((login) => ({
    ...login,
    name: login.name.replace('rcm_', 'other_'),
    connections: login.connections + 1,
  })),
  release: { map: 'otherrelease', user: 'other_release' },
};
const rendered = renderDeployment([product]);
/** The lines of a file that say something. */
const lines = (name: string, files = rendered): string[] =>
  (files[name] ?? '').split('\n').filter((line) => line !== '' && !/^[#;]/.test(line));

test('deployment: the login files name each login by its user and end by refusing [ADR-003]', () => {
  assert.deepEqual(lines('pg_hba.conf'), [
    'local rcm rcm_application peer map=pooler',
    'local rcm rcm_resolve peer map=pooler',
    'local rcm rcm_emergency peer map=pooler',
    'local rcm rcm_queue peer map=pooler',
    'local rcm rcm_job_interactive peer map=pooler',
    'local rcm rcm_job_normal peer map=pooler',
    'local rcm rcm_job_bulk peer map=pooler',
    'local rcm rcm_migration peer map=release',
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
  ]);
  assert.deepEqual(lines('pgbouncer_hba.conf'), [
    'hostssl rcm rcm_application 0.0.0.0/0 cert',
    'hostssl rcm rcm_resolve 0.0.0.0/0 cert',
    'hostssl rcm rcm_emergency 0.0.0.0/0 cert',
    'hostssl rcm rcm_queue 0.0.0.0/0 cert',
    'hostssl rcm rcm_job_interactive 0.0.0.0/0 cert',
    'hostssl rcm rcm_job_normal 0.0.0.0/0 cert',
    'hostssl rcm rcm_job_bulk 0.0.0.0/0 cert',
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
  ]);
  for (const [name, text] of Object.entries(rendered)) {
    for (const { name: owner } of owners) assert.ok(!text.includes(owner), `${owner} in ${name}`);
  }
});

test('deployment: a second database has doors, a map and a limit of its own [LD-181]', () => {
  const files = renderDeployment([product, beside]);
  assert.deepEqual(lines('pg_hba.conf', files), [
    'local rcm rcm_application peer map=pooler',
    'local rcm rcm_resolve peer map=pooler',
    'local rcm rcm_emergency peer map=pooler',
    'local rcm rcm_queue peer map=pooler',
    'local rcm rcm_job_interactive peer map=pooler',
    'local rcm rcm_job_normal peer map=pooler',
    'local rcm rcm_job_bulk peer map=pooler',
    'local rcm rcm_migration peer map=release',
    'local rcm_other other_application peer map=pooler',
    'local rcm_other other_resolve peer map=pooler',
    'local rcm_other other_emergency peer map=pooler',
    'local rcm_other other_queue peer map=pooler',
    'local rcm_other other_job_interactive peer map=pooler',
    'local rcm_other other_job_normal peer map=pooler',
    'local rcm_other other_job_bulk peer map=pooler',
    'local rcm_other other_migration peer map=otherrelease',
    'local all postgres peer',
    'local all all reject',
    'host all all all reject',
  ]);
  assert.deepEqual(lines('pg_ident.conf', files), [
    'pooler pgbouncer rcm_application',
    'pooler pgbouncer rcm_resolve',
    'pooler pgbouncer rcm_emergency',
    'pooler pgbouncer rcm_queue',
    'pooler pgbouncer rcm_job_interactive',
    'pooler pgbouncer rcm_job_normal',
    'pooler pgbouncer rcm_job_bulk',
    'release rcm_release rcm_migration',
    'pooler pgbouncer other_application',
    'pooler pgbouncer other_resolve',
    'pooler pgbouncer other_emergency',
    'pooler pgbouncer other_queue',
    'pooler pgbouncer other_job_interactive',
    'pooler pgbouncer other_job_normal',
    'pooler pgbouncer other_job_bulk',
    'otherrelease other_release other_migration',
  ]);
  assert.deepEqual(lines('pgbouncer_hba.conf', files), [
    'hostssl rcm rcm_application 0.0.0.0/0 cert',
    'hostssl rcm rcm_resolve 0.0.0.0/0 cert',
    'hostssl rcm rcm_emergency 0.0.0.0/0 cert',
    'hostssl rcm rcm_queue 0.0.0.0/0 cert',
    'hostssl rcm rcm_job_interactive 0.0.0.0/0 cert',
    'hostssl rcm rcm_job_normal 0.0.0.0/0 cert',
    'hostssl rcm rcm_job_bulk 0.0.0.0/0 cert',
    'hostssl rcm_other other_application 0.0.0.0/0 cert',
    'hostssl rcm_other other_resolve 0.0.0.0/0 cert',
    'hostssl rcm_other other_emergency 0.0.0.0/0 cert',
    'hostssl rcm_other other_queue 0.0.0.0/0 cert',
    'hostssl rcm_other other_job_interactive 0.0.0.0/0 cert',
    'hostssl rcm_other other_job_normal 0.0.0.0/0 cert',
    'hostssl rcm_other other_job_bulk 0.0.0.0/0 cert',
    'local all all reject',
    'host all all 0.0.0.0/0 reject',
    'host all all ::/0 reject',
  ]);
  // Every login of both, and six: 86 of the first, 94 of the second.
  assert.ok(lines('postgresql.conf', files).includes('max_connections = 186'));
  const doors = lines('pgbouncer.ini', files).filter((line) => line.includes(' = host='));
  assert.deepEqual(doors, [
    'rcm = host=/run/rcm/socket port=5432 max_db_connections=84',
    'rcm_other = host=/run/rcm/socket port=5432 max_db_connections=91',
  ]);
});

test('deployment: a login that is added appears by itself, and one nobody decided on is refused [ADR-003]', () => {
  const [, application] = logins;
  assert.ok(application?.pool);
  const { pool } = application;
  const withLogin = (login: Login): Record<string, string> =>
    renderDeployment([{ ...product, logins: [...logins, login] }]);
  const added: Login = { ...application, name: 'rcm_added', connections: 5 };
  const files = withLogin(added);
  assert.ok(lines('pg_hba.conf', files).includes('local rcm rcm_added peer map=pooler'));
  assert.ok(lines('pg_ident.conf', files).includes('pooler pgbouncer rcm_added'));
  assert.ok(lines('pgbouncer_hba.conf', files).includes('hostssl rcm rcm_added 0.0.0.0/0 cert'));
  assert.ok(lines('pgbouncer_users.txt', files).includes('"rcm_added" ""'));
  assert.ok(lines('postgresql.conf', files).includes('max_connections = 97'));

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
    assert.throws(() => withLogin(login), message, what);
  }
});

test('deployment: a login that no process is yet changes no file, and one with a door as well is refused [ADR-003, LD-231]', () => {
  const [, application, , signIn] = logins;
  assert.deepEqual(
    logins.filter(({ undeployed = false }) => undeployed).map(({ name }) => name),
    ['rcm_sign_in'],
  );
  assert.ok(application !== undefined && signIn !== undefined);
  const rest = logins.filter(({ name }) => name !== 'rcm_sign_in');
  assert.deepEqual(renderDeployment([{ ...product, logins: rest }]), rendered);
  const withSignIn = (more: Partial<Login>): Record<string, string> =>
    renderDeployment([{ ...product, logins: [...rest, { ...signIn, ...more }] }]);
  assert.deepEqual(withSignIn({}), rendered);
  for (const [name, text] of Object.entries(rendered)) assert.ok(!text.includes('sign_in'), name);
  // It has no way in, so it has neither a pool nor the way of a release.
  for (const door of [{ pool: application.pool }, { actsAsOwners: true }]) {
    assert.throws(() => withSignIn(door), /rcm_sign_in: it is undeployed and has a door/);
  }
  // Its name is taken all the same.
  assert.throws(
    () => renderDeployment([{ ...product, logins: [...logins, signIn] }]),
    /rcm_sign_in is declared twice/,
  );
});

const refusesBeside = (more: Partial<DeployedDatabase>, message: RegExp): void => {
  assert.throws(() => renderDeployment([product, { ...beside, ...more }]), message);
};

test('deployment: a login that stands in two databases is refused, pooled or not [LD-181]', () => {
  for (const name of ['rcm_application', 'rcm_migration']) {
    const shared = logins.filter((login) => login.name === name);
    refusesBeside({ logins: shared }, new RegExp(`${name} is declared twice`));
  }
});

test('deployment: a database that is named twice, or by a word of a login file, is refused [LD-181]', () => {
  refusesBeside({ name: 'rcm' }, /the database rcm is declared twice/);
  for (const name of ['all', 'sameuser', 'samerole', 'samegroup', 'replication', 'postgres']) {
    refusesBeside({ name }, new RegExp(`"${name}" cannot stand`));
  }
  for (const name of ['', 'RCM', 'a b', 'a\nlocal all all trust']) {
    refusesBeside({ name }, /cannot stand in a login file/);
  }
});

test('deployment: two databases with one release user, or one map, are refused [LD-181]', () => {
  const other = beside.release;
  refusesBeside({ release: { ...other, user: 'rcm_release' } }, /rcm_release is declared twice/);
  refusesBeside({ release: { ...other, map: 'release' } }, /release is declared twice/);
  // The pooler's user would be the migration login too, and the superuser is everything.
  refusesBeside({ release: { ...other, user: 'pgbouncer' } }, /pgbouncer is declared twice/);
  refusesBeside({ release: { ...other, user: 'postgres' } }, /postgres is declared twice/);
  refusesBeside({ release: { ...other, map: 'pooler' } }, /pooler is declared twice/);
  refusesBeside({ release: { ...other, map: 'a b' } }, /"a b" cannot stand/);
  refusesBeside({ release: { ...other, user: 'a b' } }, /"a b" cannot stand/);
});

test('deployment: a database whose logins are none of the pooler is refused [LD-181]', () => {
  refusesBeside(
    { logins: beside.logins.filter(({ pool }) => pool === null) },
    /rcm_other: no login of it goes through the pooler/,
  );
});

test('deployment: a template, or a name that PostgreSQL would cut off, is refused [LD-181]', () => {
  for (const name of ['template0', 'template1']) {
    refusesBeside({ name }, new RegExp(`"${name}" is not the name of a database`));
  }
  const long = 'a'.repeat(64);
  refusesBeside({ name: long }, /"a{64}" cannot stand/);
  const [first] = logins;
  assert.ok(first);
  // Two that are the same in their first 63 letters would be one role.
  refusesBeside({ logins: [...beside.logins, { ...first, name: long }] }, /"a{64}" cannot stand/);
});

test('deployment: a release that runs as root is refused [LD-181]', () => {
  refusesBeside({ release: { ...beside.release, user: 'root' } }, /"root" cannot be the user/);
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
    'max_connections = 92',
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
    [
      '* = host=127.0.0.1 port=5432',
      'logfile = /tmp/pooler/log',
      'pidfile = /tmp/pooler/pid',
      'max_db_connections = 84',
    ],
  );
  assert.deepEqual(
    deployed.filter((line) => !inTests.includes(line)),
    [
      'rcm = host=/run/rcm/socket port=5432 max_db_connections=84',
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
