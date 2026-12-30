import { plainName, renderPooler, renderPoolerUsers, type PoolerPlace } from './pooler.ts';
import type { Login } from './roles.ts';

/** Inside both containers of the image; `deploy/database` makes these places. */
const configuration = '/etc/rcm';
const socket = '/run/rcm/socket';
const certificates = '/run/rcm/certificates/pooler';
/** The operating-system users of the image that belong to no database alone. */
const users = { pooler: 'pgbouncer', superuser: 'postgres' };
/** The map that lets the pooler's user in as a role. */
const poolerMap = 'pooler';
const group = 'rcm_socket';

/** A database of the one server, and who may log in to it. */
export interface DeployedDatabase {
  name: string;
  logins: Login[];
  /** The map and the operating-system user that may be the login that is not pooled. */
  release: { map: string; user: string };
}

/** How the deployed pooler stands: one door, and a role is the name in its certificate. */
const deployedPlace: PoolerPlace = {
  folder: null,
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
  `${sign} Generated from the roles.ts of packages/schema and of packages/key-store. Do not edit:
${sign} change those or packages/schema/src/deployment.ts, and run
${sign} \`node packages/key-store/src/write-deployment.ts\`.
`;

/** Names that a login file reads as something else than one role or one database of ours. */
const reserved = ['all', 'sameuser', 'samerole', 'samegroup', 'replication', users.superuser];

/**
 * Refuses what would open a door that nobody decided on. A role belongs to the whole server,
 * so one that stood in two databases would have a door into both. The same holds for the
 * user that may be a migration login: each database has one of its own.
 */
function refuseUnsound(databases: DeployedDatabase[]): void {
  const logins = databases.flatMap((database) => database.logins);
  for (const name of [...databases, ...logins].map((one) => one.name)) {
    if (!plainName.test(name) || reserved.includes(name)) {
      throw new Error(`"${name}" cannot stand in a login file`);
    }
  }
  for (const { name, pool, actsAsOwners, undeployed = false } of logins) {
    if (undeployed && (pool !== null || actsAsOwners)) {
      throw new Error(`${name}: it is undeployed and has a door`);
    }
    if (!undeployed && (pool !== null) === actsAsOwners) {
      throw new Error(`${name}: no operating-system user of the image is decided for it`);
    }
  }
  const releases = databases.map(({ release }) => release);
  for (const word of releases.flatMap(({ map, user }) => [map, user])) {
    if (!plainName.test(word)) throw new Error(`"${word}" cannot stand in a login file`);
  }
  // It passes every file mode of the container it runs in.
  if (releases.some(({ user }) => user === 'root')) {
    throw new Error('"root" cannot be the user of a release');
  }
  refuseTwice(databases.map(({ name }) => `the database ${name}`));
  refuseTwice(logins.map(({ name }) => name));
  refuseTwice([poolerMap, ...releases.map(({ map }) => map)]);
  refuseTwice([...Object.values(users), ...releases.map(({ user }) => user)]);
}

function refuseTwice(names: string[]): void {
  const second = names.find((name, index) => names.indexOf(name) !== index);
  if (second !== undefined) throw new Error(`${second} is declared twice`);
}

/** A login with its database, and the map and the user by which it is let in on the socket. */
interface Door {
  database: string;
  name: string;
  map: string;
  user: string;
}

/** The doors of a database: those that the pooler knocks at, then that of its release. */
const doorsOf = ({ name: database, logins, release }: DeployedDatabase): Door[] => [
  ...logins
    .filter(({ pool }) => pool !== null)
    .map(({ name }) => ({ database, name, map: poolerMap, user: users.pooler })),
  ...logins.filter(({ pool }) => pool === null).map(({ name }) => ({ database, name, ...release })),
];

/** Who may log in to PostgreSQL: on the socket only, by the user that knocks there. */
const renderLogins = (databases: DeployedDatabase[]): string =>
  [
    generated('#'),
    ...databases
      .flatMap(doorsOf)
      .map(({ database, name, map }) => `local ${database} ${name} peer map=${map}`),
    `local all ${users.superuser} peer`,
    'local all all reject',
    'host all all all reject',
    '',
  ].join('\n');

/** Which operating-system user may be which role. */
const renderMap = (databases: DeployedDatabase[]): string =>
  [
    generated('#'),
    ...databases.flatMap(doorsOf).map(({ map, user, name }) => `${map} ${user} ${name}`),
    '',
  ].join('\n');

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
const renderPoolerLogins = (databases: DeployedDatabase[]): string =>
  [
    generated('#'),
    ...databases
      .flatMap(doorsOf)
      .filter(({ map }) => map === poolerMap)
      .map(({ database, name }) => `hostssl ${database} ${name} 0.0.0.0/0 cert`),
    'local all all reject',
    'host all all 0.0.0.0/0 reject',
    'host all all ::/0 reject',
    '',
  ].join('\n');

/** The files of the database image that follow from the roles of its databases, by name. */
export function renderDeployment(declared: DeployedDatabase[]): Record<string, string> {
  refuseUnsound(declared);
  const databases = declared.map((database) => ({
    ...database,
    logins: database.logins.filter(({ undeployed = false }) => !undeployed),
  }));
  const logins = databases.flatMap((database) => database.logins);
  const served = Object.fromEntries(databases.map((database) => [database.name, database.logins]));
  return {
    'pg_hba.conf': renderLogins(databases),
    'pg_ident.conf': renderMap(databases),
    'postgresql.conf': renderSettings(logins),
    'pgbouncer.ini': renderPooler(served, deployedPlace),
    'pgbouncer_hba.conf': renderPoolerLogins(databases),
    'pgbouncer_users.txt': renderPoolerUsers(logins),
  };
}
