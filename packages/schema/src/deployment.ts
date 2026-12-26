import { renderPooler, renderPoolerUsers, type PoolerPlace } from './pooler.ts';
import type { Login } from './roles.ts';

/** The one database of the product. */
const database = 'rcm';
/** Inside both containers of the image; `deploy/database` makes these places. */
const configuration = '/etc/rcm';
const socket = '/run/rcm/socket';
const certificates = '/run/rcm/certificates/pooler';
/** The operating-system users of the image, by the map that lets them in as a role. */
const users = { pooler: 'pgbouncer', release: 'rcm_release', superuser: 'postgres' };
const group = 'rcm_socket';

/** How the deployed pooler stands: one door, and a role is the name in its certificate. */
export const deployedPlace: PoolerPlace = {
  folder: null,
  database,
  listen: { address: '0.0.0.0', port: 6432 },
  server: { host: socket, port: 5432 },
  login: {
    auth_type: 'hba',
    auth_hba_file: `${configuration}/pgbouncer_hba.conf`,
    auth_file: `${configuration}/pgbouncer_users.txt`,
    client_tls_sslmode: 'verify-full',
    client_tls_protocols: 'tlsv1.3',
    client_tls_key_file: `${certificates}/server.key`,
    client_tls_cert_file: `${certificates}/server.crt`,
    client_tls_ca_file: `${certificates}/authority.crt`,
  },
};

const generated = (sign: string): string =>
  `${sign} Generated from packages/schema/src/roles.ts. Do not edit: change that file or
${sign} deployment.ts beside it, and run \`node packages/schema/src/write-deployment.ts\`.
`;

/** Names that a login file reads as something else than one role of ours. */
const reserved = ['all', 'replication', users.superuser];

/**
 * Sorts the logins by the user that knocks for them. A login that is neither pooled nor the
 * migration's has no user in the image yet: who may be that role is a decision, not a guess.
 */
function sorted(logins: Login[]): { pooled: Login[]; released: Login[] } {
  for (const { name, pool, actsAsOwners } of logins) {
    if (!/^[a-z][a-z0-9_]*$/.test(name) || reserved.includes(name)) {
      throw new Error(`"${name}" cannot stand in a login file`);
    }
    if ((pool !== null) === actsAsOwners) {
      throw new Error(`${name}: no operating-system user of the image is decided for it`);
    }
  }
  return {
    pooled: logins.filter(({ pool }) => pool !== null),
    released: logins.filter(({ pool }) => pool === null),
  };
}

/** Who may log in to PostgreSQL: on the socket only, by the user that knocks there. */
function renderLogins(logins: Login[]): string {
  const { pooled, released } = sorted(logins);
  const line = (role: string, map: string): string => `local ${database} ${role} peer map=${map}`;
  return [
    generated('#'),
    ...pooled.map(({ name }) => line(name, 'pooler')),
    ...released.map(({ name }) => line(name, 'release')),
    `local all ${users.superuser} peer`,
    'local all all reject',
    'host all all all reject',
    '',
  ].join('\n');
}

/** Which operating-system user may be which role. */
function renderMap(logins: Login[]): string {
  const { pooled, released } = sorted(logins);
  return [
    generated('#'),
    ...pooled.map(({ name }) => `pooler ${users.pooler} ${name}`),
    ...released.map(({ name }) => `release ${users.release} ${name}`),
    '',
  ].join('\n');
}

function renderSettings(logins: Login[]): string {
  // The roles' own connections, the three kept for the superuser, and three for the machine.
  const connections = logins.reduce((sum, login) => sum + login.connections, 0) + 6;
  return `${generated('#')}
# The socket is the only door.
listen_addresses = ''
unix_socket_directories = '${socket}'
unix_socket_group = '${group}'
unix_socket_permissions = 0770
hba_file = '${configuration}/pg_hba.conf'
ident_file = '${configuration}/pg_ident.conf'
password_encryption = scram-sha-256
max_connections = ${String(connections)}
superuser_reserved_connections = 3

# For a container of 1.2 GB.
shared_buffers = 256MB
work_mem = 4MB
maintenance_work_mem = 64MB
effective_cache_size = 768MB

fsync = on
full_page_writes = on
synchronous_commit = on

# The log says who came and went and what the server did. It holds no statement and no value:
# the message of an error can quote one, so an error is told to its caller and not logged.
log_destination = stderr
log_line_prefix = '%m [%p] %q%u@%d '
log_connections = on
log_disconnections = on
log_min_messages = log
log_min_error_statement = panic
log_error_verbosity = terse
log_statement = none
log_min_duration_statement = -1
log_parameter_max_length = 0
log_parameter_max_length_on_error = 0

timezone = UTC
log_timezone = UTC
`;
}

/** Who may log in to the pooler: by TLS, with the certificate that names the role. */
const renderPoolerLogins = (logins: Login[]): string =>
  [
    generated('#'),
    ...sorted(logins).pooled.map(({ name }) => `hostssl ${database} ${name} 0.0.0.0/0 cert`),
    'local all all reject',
    'host all all 0.0.0.0/0 reject',
    'host all all ::/0 reject',
    '',
  ].join('\n');

/** The files of the database image that follow from the roles, by name. */
export const renderDeployment = (logins: Login[]): Record<string, string> => ({
  'pg_hba.conf': renderLogins(logins),
  'pg_ident.conf': renderMap(logins),
  'postgresql.conf': renderSettings(logins),
  'pgbouncer.ini': renderPooler(logins, deployedPlace),
  'pgbouncer_hba.conf': renderPoolerLogins(logins),
  'pgbouncer_users.txt': renderPoolerUsers(logins),
});
