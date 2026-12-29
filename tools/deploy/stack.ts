import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** A volume of the stack in a container: all of it, or one folder. */
export interface Mount {
  type: 'volume';
  source: 'data' | 'socket' | 'certificates' | 'root' | 'workfast' | 'work' | 'workbulk';
  target: string;
  read_only?: true;
  volume?: { subpath: string };
}

/** The lines of a service, by the names that the Compose file gives them. */
export interface Service {
  image: string;
  /** What runs, when the line that runs it gives the words. */
  entrypoint?: string[];
  command?: string[];
  stdin_open?: true;
  user: string;
  profiles?: ['release'];
  restart: 'unless-stopped' | 'no';
  depends_on?: Record<string, { condition: 'service_healthy' }>;
  network_mode?: 'none';
  networks?: Record<string, Record<string, never>>;
  environment?: Record<string, string>;
  volumes?: Mount[];
  tmpfs?: string[];
  shm_size?: string;
  read_only: boolean;
  mem_limit: string;
  /** Memory and swap together: as large as the memory, there is no swap. */
  memswap_limit?: string;
  ulimits?: { core: 0 };
  cpus: number;
  pids_limit: number;
  cap_drop: ['ALL'];
  cap_add?: string[];
  security_opt: ['no-new-privileges:true'];
  ipc: 'private';
  stop_grace_period?: string;
  /** In place of the one of the image. What it leaves out is still that of the image. */
  healthcheck?: {
    test: [how: 'CMD-SHELL', command: string];
    interval: string;
    timeout: string;
    retries: number;
    start_period: string;
  };
  logging: { options: Record<string, string> };
}

/** What the Compose file says, as data: `stack-file.ts` writes it and `stack-rules.ts` holds it. */
export interface Stack {
  services: Record<string, Service>;
  volumes: Record<string, Record<string, never>>;
  networks: Record<string, { internal: true } | { external: true; name: string }>;
}

const root = resolve(import.meta.dirname, '../..');
const { users, groups } = JSON.parse(
  readFileSync(join(root, 'deploy/database/pins.json'), 'utf8'),
) as {
  users: { postgres: number; rcm_release: number; rcm_keys_release: number };
  groups: { rcm_socket: number };
};

/** A value that has no default: without it, Compose starts nothing and says these words. */
const given = (name: string, words: string): string => `\${${name}:?${words}}`;
export const databaseImage = given(
  'RCM_DATABASE_IMAGE',
  'the database image, as <registry>/<name>@sha256:<digest>',
);
export const applicationImage = given(
  'RCM_APPLICATION_IMAGE',
  'the application image, as <registry>/<name>@sha256:<digest>',
);
export const build = given('RCM_BUILD', 'the commit that the images are built from');
export const proxyNetwork = given(
  'RCM_PROXY_NETWORK',
  'the name of the network that the proxy is on',
);

/**
 * The pooler on the door's network, and in its certificate: the name of its service. The
 * server is on the proxy's network too, where others live. Whoever has the name of a service
 * there is found before it, and is asked in its place: so every name begins with `rcm-`.
 */
const poolerName = 'rcm-pooler';
/** The key service in the certificate of its door, by the name of its service again. */
const keyDoorName = 'rcm-keys';
const doorAddress = `https://${keyDoorName}:4200`;
/**
 * The number of the process that holds the certificate of each role. The first two are the
 * server's, which is `node` of the application image. Nothing runs as the third yet. The four
 * after it hand out and run the steps of the queue. The last is the key service.
 */
const owners = {
  rcm_application: 1000,
  rcm_resolve: 1000,
  rcm_emergency: 1103,
  rcm_queue: 1106,
  rcm_job_interactive: 1107,
  rcm_job_normal: 1108,
  rcm_job_bulk: 1109,
  rcm_key_service: 1105,
};
/** The roles that one process holds: they alone may have one number. */
const together = ['rcm_application', 'rcm_resolve'] as const;
/** Who may ask the key service, by the name in its certificate, and the number that holds it. */
const identities = { api: owners.rcm_application };

const place = {
  data: '/var/lib/postgresql',
  socket: '/run/rcm/socket',
  certificates: '/run/rcm/certificates',
  resolver: '/run/rcm/resolver',
  identity: '/run/rcm/identity',
  keys: '/run/rcm/keys',
  root: '/run/rcm/root',
};
/** For who knocks at the socket: only the database writes there. */
const socket = (): Mount => ({
  type: 'volume',
  source: 'socket',
  target: place.socket,
  read_only: true,
});

/** One folder of the certificates, for the one process that it belongs to. */
const certificatesOf = (subpath: string, target: string = place.certificates): Mount => ({
  type: 'volume',
  source: 'certificates',
  target,
  read_only: true,
  volume: { subpath },
});
/** The way through the pooler, as the role whose folder of certificates is mounted there. */
const throughPooler = (role: string, database: string, at: string = place.certificates): string =>
  `postgres://${role}@${poolerName}:6432/${database}?sslmode=verify-full` +
  `&sslrootcert=${at}/authority.crt` +
  `&sslcert=${at}/client.crt` +
  `&sslkey=${at}/client.key`;

/** What holds every container. */
const held = {
  cap_drop: ['ALL'],
  security_opt: ['no-new-privileges:true'],
  ipc: 'private',
  logging: { options: { 'max-size': '10m', 'max-file': '3' } },
} satisfies Partial<Service>;

/**
 * The database image declares a volume where its data is. A container that holds no data
 * would get one of its own there, on the disk and open to write: this is empty and closed.
 */
const noData = [`${place.data}:size=4k,ro`];

/**
 * Every container has memory at /dev/shm where anybody in it may write: 64 MB, if nothing is
 * said. The pooler and the server do not use it. The database does, between its processes.
 */
const smallShared = '1m';

/** A command that is run once, by its name, and never by a plain `up`. */
const atDoorOnce = {
  profiles: ['release'],
  restart: 'no',
  read_only: true,
  cpus: 0.5,
  pids_limit: 100,
  ...held,
} satisfies Partial<Service>;
/** Most of them reach nothing but what is mounted. */
const once = { network_mode: 'none', ...atDoorOnce } satisfies Partial<Service>;

/** A program run over the socket, as the user that its role knocks as. */
const overSocket = (
  program: Pick<Service, 'entrypoint' | 'command' | 'stdin_open'>,
  [user, variable, role, database = 'rcm']: readonly [number, string, string, string?],
  environment: Record<string, string> = {},
): Service => ({
  image: applicationImage,
  ...program,
  user: `${String(user)}:${String(groups.rcm_socket)}`,
  environment: {
    ...environment,
    [variable]: `postgres://${role}@localhost/${database}?host=${place.socket}`,
  },
  volumes: [socket()],
  mem_limit: '256m',
  ...once,
});
const databaseCommand = (word: string): Pick<Service, 'command'> => ({
  command: ['node', 'packages/schema/src/command.ts', word],
});
const asSuperuser = [users.postgres, 'RCM_DATABASE_SUPERUSER_URL', 'postgres'] as const;
const asRelease = [users.rcm_release, 'RCM_DATABASE_MIGRATION_URL', 'rcm_migration'] as const;
const keysCommand = (word: string): Pick<Service, 'command'> => ({
  command: ['node', 'packages/key-store/src/command.ts', word],
});
/** The database of the keys is made from the one that every server has, then named itself. */
const asSuperuserOf = (database: string) =>
  [users.postgres, 'RCM_KEYS_DATABASE_SUPERUSER_URL', 'postgres', database] as const;
const asKeysRelease = [
  users.rcm_keys_release,
  'RCM_KEYS_DATABASE_MIGRATION_URL',
  'rcm_keys_migration',
  'rcm_keys',
] as const;

/** What both programs of the key service have: their user, their way to the database, the root. */
const asKeyService = {
  image: applicationImage,
  user: `${String(owners.rcm_key_service)}:${String(owners.rcm_key_service)}`,
} satisfies Partial<Service>;
/**
 * A program that holds the root in memory, or what a step works on: nothing of that reaches a
 * disk, as it could by swap or by a file of the memory when it breaks off.
 */
const heldInMemory = (limit: string) =>
  ({ mem_limit: limit, memswap_limit: limit, ulimits: { core: 0 } }) satisfies Partial<Service>;
const settingsOfKeys = {
  RCM_KEYS_DATABASE_URL: throughPooler('rcm_key_service', 'rcm_keys'),
  RCM_KEYS_ROOT_FILE: `${place.root}/root.key`,
};
const rootFile = (): Mount => ({
  type: 'volume',
  source: 'root',
  target: place.root,
  read_only: true,
});

/**
 * The three runners, by the word whose steps each runs. The folder of its socket is a volume of
 * its own: it writes there, and the taker sees it at another place, closed. The image has both
 * places with the owner and the rights that a new volume takes from them.
 */
const runners = {
  job_interactive: { source: 'workfast', own: '/run/rcm/work-fast', seen: '/run/rcm/work/fast' },
  job_normal: { source: 'work', own: '/run/rcm/work-normal', seen: '/run/rcm/work/normal' },
  job_bulk: { source: 'workbulk', own: '/run/rcm/work-bulk', seen: '/run/rcm/work/bulk' },
} as const;
const socketFile = 's';
const stateFile = '/tmp/state';
/**
 * What the taker and the runners have alike. Each says in a file every few seconds whether it
 * works, and its health is that word, not older than 15 seconds. The shell of the image reads
 * it: another Node beside the program would take the memory that the program has left. `find`
 * says nothing of a file that is too old, that is of a time to come, or that says another word.
 */
const worker = {
  image: applicationImage,
  restart: 'unless-stopped',
  depends_on: { 'rcm-pooler': { condition: 'service_healthy' } },
  networks: { door: {} },
  tmpfs: ['/tmp:size=1m'],
  shm_size: smallShared,
  read_only: true,
  pids_limit: 100,
  ...held,
  healthcheck: {
    test: [
      'CMD-SHELL',
      `find ${stateFile} -newermt "15 seconds ago" ! -newermt "1 second"` +
        ' -exec grep -qxE "ready [0-9]{1,20}" {} ";" -print | grep -q .',
    ],
    interval: '10s',
    timeout: '5s',
    retries: 3,
    start_period: '30s',
  },
} satisfies Partial<Service>;
const runner = (word: keyof typeof runners, limit: string): Service => {
  const login = `rcm_${word}` as const;
  const { source, own } = runners[word];
  return {
    ...worker,
    command: ['node', 'apps/runner/src/main.ts'],
    user: `${String(owners[login])}:${String(owners[login])}`,
    environment: {
      RCM_RUNNER_WORD: word,
      RCM_RUNNER_DATABASE_URL: throughPooler(login, 'rcm'),
      RCM_RUNNER_SOCKET: `${own}/${socketFile}`,
      RCM_RUNNER_STATE_FILE: stateFile,
    },
    volumes: [certificatesOf(login), { type: 'volume', source, target: own }],
    ...heldInMemory(limit),
    cpus: 0.5,
    stop_grace_period: '30s',
  };
};

export const stack: Stack = {
  services: {
    'rcm-database': {
      image: databaseImage,
      command: ['rcm-database'],
      user: 'postgres',
      restart: 'unless-stopped',
      network_mode: 'none',
      volumes: [
        { type: 'volume', source: 'data', target: place.data },
        { type: 'volume', source: 'socket', target: place.socket },
      ],
      read_only: false,
      mem_limit: '1200m',
      cpus: 1,
      pids_limit: 200,
      ...held,
      stop_grace_period: '60s',
    },
    'rcm-pooler': {
      image: databaseImage,
      command: ['rcm-pooler'],
      user: 'pgbouncer',
      restart: 'unless-stopped',
      depends_on: { 'rcm-database': { condition: 'service_healthy' } },
      networks: { door: {} },
      volumes: [socket(), certificatesOf('pooler', `${place.certificates}/pooler`)],
      tmpfs: noData,
      shm_size: smallShared,
      read_only: true,
      mem_limit: '128m',
      cpus: 0.25,
      pids_limit: 100,
      ...held,
      stop_grace_period: '15s',
    },
    'rcm-api': {
      image: applicationImage,
      user: 'node',
      restart: 'unless-stopped',
      depends_on: { 'rcm-pooler': { condition: 'service_healthy' } },
      networks: { door: {}, proxy: {} },
      environment: {
        BUILD: build,
        RCM_DATABASE_CONNECTIONS: '10',
        RCM_DATABASE_URL: throughPooler('rcm_application', 'rcm'),
        RCM_RESOLVE_DATABASE_URL: throughPooler('rcm_resolve', 'rcm', place.resolver),
        RCM_KEYS_URL: doorAddress,
        RCM_KEYS_CERTIFICATE: `${place.identity}/client.crt`,
        RCM_KEYS_KEY: `${place.identity}/client.key`,
        RCM_KEYS_AUTHORITY: `${place.identity}/authority.crt`,
        // Without our origin there are no sessions, and so no secret: every call is signed out.
        RCM_ORIGIN: '${RCM_ORIGIN:-}',
        RCM_PROOF_SECRET_FILE: `\${RCM_ORIGIN:+${place.identity}/proof.secret}`,
        RCM_PROXY_HOPS: '${RCM_PROXY_HOPS:-0}',
      },
      volumes: [
        certificatesOf('rcm_application'),
        certificatesOf('rcm_resolve', place.resolver),
        certificatesOf('id_api', place.identity),
      ],
      tmpfs: ['/tmp:size=16m'],
      shm_size: smallShared,
      read_only: true,
      mem_limit: '256m',
      cpus: 0.5,
      pids_limit: 100,
      ...held,
      stop_grace_period: '30s',
    },
    // The product serves without it: nothing waits for it.
    'rcm-keys': {
      ...asKeyService,
      command: ['node', 'apps/keys/src/main.ts'],
      restart: 'unless-stopped',
      depends_on: { 'rcm-pooler': { condition: 'service_healthy' } },
      networks: { door: {} },
      environment: {
        BUILD: build,
        PORT: '4100',
        RCM_KEYS_PORT: '4200',
        ...settingsOfKeys,
        RCM_KEYS_SERVER_CERTIFICATE: `${place.keys}/server.crt`,
        RCM_KEYS_SERVER_KEY: `${place.keys}/server.key`,
        RCM_KEYS_AUTHORITY: `${place.keys}/authority.crt`,
      },
      volumes: [certificatesOf('rcm_key_service'), certificatesOf('keys', place.keys), rootFile()],
      shm_size: smallShared,
      read_only: true,
      ...heldInMemory('192m'),
      cpus: 0.25,
      pids_limit: 100,
      ...held,
      stop_grace_period: '10s',
    },
    // It takes the steps of the queue and hands each to the runner of its word.
    'rcm-taker': {
      ...worker,
      command: ['node', 'apps/taker/src/main.ts'],
      user: `${String(owners.rcm_queue)}:${String(owners.rcm_queue)}`,
      environment: {
        RCM_TAKER_DATABASE_URL: throughPooler('rcm_queue', 'rcm'),
        RCM_TAKER_RUNNERS: Object.entries(runners)
          .map(([word, { seen }]) => `${word}=${seen}/${socketFile}`)
          .join(','),
        RCM_TAKER_STATE_FILE: stateFile,
      },
      volumes: [
        certificatesOf('rcm_queue'),
        ...Object.values(runners).map(({ source, seen }): Mount => ({
          type: 'volume',
          source,
          target: seen,
          read_only: true,
        })),
      ],
      ...heldInMemory('96m'),
      cpus: 0.25,
      stop_grace_period: '10s',
    },
    'rcm-jobsfast': runner('job_interactive', '128m'),
    'rcm-jobs': runner('job_normal', '160m'),
    'rcm-jobsbulk': runner('job_bulk', '128m'),
    'rcm-certificates': {
      image: databaseImage,
      command: [
        ...['rcm-certificates', place.certificates, '--pooler-names', poolerName],
        ...Object.entries(owners).flatMap(([role, number]) => [
          '--owner',
          `${role}=${String(number)}`,
        ]),
        ...['--together', together.join(',')],
        ...['--proof-secret', 'api'],
        ...['--key-door-names', keyDoorName],
        ...Object.entries(identities).flatMap(([name, number]) => [
          '--identity',
          `${name}=${String(number)}`,
        ]),
      ],
      // It gives each folder to its process, and at a renewal removes those of the old set.
      user: 'root',
      cap_add: ['CHOWN', 'DAC_OVERRIDE'],
      volumes: [{ type: 'volume', source: 'certificates', target: place.certificates }],
      tmpfs: noData,
      mem_limit: '128m',
      ...once,
    },
    // Once in the life of a database, before the key service is started: it refuses when there
    // is a root, because no key would open under a second one.
    'rcm-keyroot': {
      image: applicationImage,
      command: ['node', 'apps/keys/src/root.ts', 'make'],
      // It gives the file to the key service.
      user: 'root',
      cap_add: ['CHOWN'],
      volumes: [{ type: 'volume', source: 'root', target: place.root }],
      ...heldInMemory('128m'),
      ...once,
    },
    // A release runs them in this order.
    'rcm-roles': overSocket(databaseCommand('roles'), asSuperuser),
    'rcm-migrate': overSocket(databaseCommand('migrate'), asRelease),
    'rcm-operations': overSocket(
      { command: ['node', 'apps/api/src/release.ts', 'apply'] },
      asRelease,
      { BUILD: build },
    ),
    'rcm-check': overSocket(databaseCommand('check'), asSuperuser),
    // `docker compose run --rm -T rcm-tables load --by <uuid> < bundle.json`, then `show` and
    // `release`: no part of a release of the product. The file comes in on standard input, so
    // that nothing of the server is mounted.
    'rcm-tables': overSocket(
      { entrypoint: ['node', 'packages/shipped-tables/src/command.ts'], stdin_open: true },
      asRelease,
    ),
    // Those of the database of the keys: each after the one of the same word above, and never
    // side by side with it, because both change the roles of the whole server.
    'rcm-keyroles': overSocket(keysCommand('roles'), asSuperuserOf('postgres')),
    'rcm-keymigrate': overSocket(keysCommand('migrate'), asKeysRelease),
    'rcm-keycheck': overSocket(keysCommand('check'), asSuperuserOf('rcm_keys')),
    // The first key of that database, under the root. After `rcm-keymigrate`.
    'rcm-keyinit': {
      ...asKeyService,
      command: ['node', 'apps/keys/src/init.ts'],
      networks: { door: {} },
      environment: settingsOfKeys,
      volumes: [certificatesOf('rcm_key_service'), rootFile()],
      ...heldInMemory('256m'),
      ...atDoorOnce,
    },
  },
  volumes: {
    data: {},
    socket: {},
    certificates: {},
    root: {},
    workfast: {},
    work: {},
    workbulk: {},
  },
  networks: { door: { internal: true }, proxy: { external: true, name: proxyNetwork } },
};
