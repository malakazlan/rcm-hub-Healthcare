import { isDeepStrictEqual } from 'node:util';
import {
  applicationImage,
  build,
  databaseImage,
  proxyNetwork,
  type Mount,
  type Service,
  type Stack,
} from './stack.ts';

/** Every line that a service may have. One that opens a door, such as `ports`, is not here. */
const lines = new Set(
  [
    'image',
    'entrypoint',
    'command',
    'stdin_open',
    'user',
    'profiles',
    'restart',
    'depends_on',
    'network_mode',
    'networks',
  ]
    .concat([
      'environment',
      'volumes',
      'tmpfs',
      'shm_size',
      'read_only',
      'mem_limit',
      'memswap_limit',
      'ulimits',
      'cpus',
      'pids_limit',
    ])
    .concat(['cap_drop', 'cap_add', 'security_opt', 'ipc', 'stop_grace_period', 'logging'])
    .concat(['healthcheck']),
);
/** What is the same in every service. */
const held: Partial<Record<keyof Service, unknown>> = {
  cap_drop: ['ALL'],
  security_opt: ['no-new-privileges:true'],
  ipc: 'private',
  logging: { options: { 'max-size': '10m', 'max-file': '3' } },
};
/** The containers that are root, which set owners, and the one whose files are not closed. */
const setsOwners: Record<string, string[]> = {
  'rcm-certificates': ['CHOWN', 'DAC_OVERRIDE'],
  'rcm-keyroot': ['CHOWN'],
};
const writes = 'rcm-database';
/** The taker and the runners. A service is one by its name on this list, and by nothing else. */
const workers = ['rcm-taker', 'rcm-jobsfast', 'rcm-jobs', 'rcm-jobsbulk'];
/** The one user of each: a command runs with the right of its number, and with no other. */
const userOf: Record<string, string> = {
  'rcm-database': 'postgres',
  'rcm-pooler': 'pgbouncer',
  'rcm-api': 'node',
  'rcm-keys': '1105:1105',
  'rcm-taker': '1106:1106',
  'rcm-jobsfast': '1107:1107',
  'rcm-jobs': '1108:1108',
  'rcm-jobsbulk': '1109:1109',
  'rcm-certificates': 'root',
  'rcm-keyroot': 'root',
  'rcm-roles': '999:1100',
  'rcm-migrate': '1102:1100',
  'rcm-operations': '1102:1100',
  'rcm-tables': '1102:1100',
  'rcm-check': '999:1100',
  'rcm-keyroles': '999:1100',
  'rcm-keymigrate': '1104:1100',
  'rcm-keycheck': '999:1100',
  'rcm-keyinit': '1105:1105',
};
/** Where a volume may stand in a container. */
const targetsOf: Record<Mount['source'], string[]> = {
  data: ['/var/lib/postgresql'],
  socket: ['/run/rcm/socket'],
  certificates: [
    '/run/rcm/certificates',
    '/run/rcm/certificates/pooler',
    '/run/rcm/resolver',
    '/run/rcm/identity',
    '/run/rcm/keys',
  ],
  root: ['/run/rcm/root'],
  workfast: ['/run/rcm/work-fast', '/run/rcm/work/fast'],
  work: ['/run/rcm/work-normal', '/run/rcm/work/normal'],
  workbulk: ['/run/rcm/work-bulk', '/run/rcm/work/bulk'],
};
const wordsOfMount = ['type', 'source', 'target', 'read_only', 'volume'];
const waitsFor = ['service_healthy', 'service_completed_successfully'];
/** Who is on a network, by its name: nobody else is. */
const networksOf: Record<string, string[]> = {
  'rcm-pooler': ['door'],
  'rcm-api': ['door', 'proxy'],
  'rcm-keys': ['door'],
  'rcm-keyinit': ['door'],
  ...Object.fromEntries(workers.map((name) => [name, ['door']])),
};
/** The folders of certificates that a service sees, each at its one place. */
const certificatesOf: Record<string, Record<string, string>> = {
  'rcm-pooler': { '/run/rcm/certificates/pooler': 'pooler' },
  'rcm-api': {
    '/run/rcm/certificates': 'rcm_application',
    '/run/rcm/resolver': 'rcm_resolve',
    '/run/rcm/identity': 'id_api',
  },
  'rcm-keys': { '/run/rcm/certificates': 'rcm_key_service', '/run/rcm/keys': 'keys' },
  'rcm-keyinit': { '/run/rcm/certificates': 'rcm_key_service' },
  'rcm-taker': { '/run/rcm/certificates': 'rcm_queue' },
  'rcm-jobsfast': { '/run/rcm/certificates': 'rcm_job_interactive' },
  'rcm-jobs': { '/run/rcm/certificates': 'rcm_job_normal' },
  'rcm-jobsbulk': { '/run/rcm/certificates': 'rcm_job_bulk' },
};
/** The folder of each runner's socket: the runner writes there, and the taker connects. */
const writesWork: Record<string, string> = {
  'rcm-jobsfast': '/run/rcm/work-fast',
  'rcm-jobs': '/run/rcm/work-normal',
  'rcm-jobsbulk': '/run/rcm/work-bulk',
};
const readsWork = {
  name: 'rcm-taker',
  targets: ['/run/rcm/work/fast', '/run/rcm/work/normal', '/run/rcm/work/bulk'],
};
/** Who makes the root, and who reads it: nobody else sees it. */
const makesRoot = 'rcm-keyroot';
const readsRoot = ['rcm-keys', 'rcm-keyinit'];
const knocks = [
  'rcm-pooler',
  'rcm-roles',
  'rcm-migrate',
  'rcm-operations',
  'rcm-check',
  'rcm-tables',
  'rcm-keyroles',
  'rcm-keymigrate',
  'rcm-keycheck',
];
const throughPooler = (role: string, database: string, at = '/run/rcm/certificates'): string =>
  `postgres://${role}@rcm-pooler:6432/${database}?sslmode=verify-full` +
  `&sslrootcert=${at}/authority.crt&sslcert=${at}/client.crt&sslkey=${at}/client.key`;
const onSocket = (role: string, database: string): string =>
  `postgres://${role}@localhost/${database}?host=/run/rcm/socket`;
/**
 * The one address of a database that a service is given, with its variable; nobody else is
 * given one, and the server alone has a second, below. This holds what a service is told, not what it could reach: the superuser on the
 * socket is let into every database, so a service of it is also tied to its program below.
 */
const addressOf: Record<string, [variable: string, address: string]> = {
  'rcm-api': ['RCM_DATABASE_URL', throughPooler('rcm_application', 'rcm')],
  'rcm-keys': ['RCM_KEYS_DATABASE_URL', throughPooler('rcm_key_service', 'rcm_keys')],
  'rcm-roles': ['RCM_DATABASE_SUPERUSER_URL', onSocket('postgres', 'rcm')],
  'rcm-migrate': ['RCM_DATABASE_MIGRATION_URL', onSocket('rcm_migration', 'rcm')],
  'rcm-operations': ['RCM_DATABASE_MIGRATION_URL', onSocket('rcm_migration', 'rcm')],
  'rcm-check': ['RCM_DATABASE_SUPERUSER_URL', onSocket('postgres', 'rcm')],
  'rcm-tables': ['RCM_DATABASE_MIGRATION_URL', onSocket('rcm_migration', 'rcm')],
  'rcm-keyroles': ['RCM_KEYS_DATABASE_SUPERUSER_URL', onSocket('postgres', 'postgres')],
  'rcm-keymigrate': ['RCM_KEYS_DATABASE_MIGRATION_URL', onSocket('rcm_keys_migration', 'rcm_keys')],
  'rcm-keycheck': ['RCM_KEYS_DATABASE_SUPERUSER_URL', onSocket('postgres', 'rcm_keys')],
  'rcm-keyinit': ['RCM_KEYS_DATABASE_URL', throughPooler('rcm_key_service', 'rcm_keys')],
  'rcm-taker': ['RCM_TAKER_DATABASE_URL', throughPooler('rcm_queue', 'rcm')],
  'rcm-jobsfast': ['RCM_RUNNER_DATABASE_URL', throughPooler('rcm_job_interactive', 'rcm')],
  'rcm-jobs': ['RCM_RUNNER_DATABASE_URL', throughPooler('rcm_job_normal', 'rcm')],
  'rcm-jobsbulk': ['RCM_RUNNER_DATABASE_URL', throughPooler('rcm_job_bulk', 'rcm')],
};
/** Every setting of the programs of the keys. */
const settingsOfKeys = {
  RCM_KEYS_DATABASE_URL: throughPooler('rcm_key_service', 'rcm_keys'),
  RCM_KEYS_ROOT_FILE: '/run/rcm/root/root.key',
};
/** The second address of the server, as the login that asks whose session a token names. */
const resolver = {
  service: 'rcm-api',
  variable: 'RCM_RESOLVE_DATABASE_URL',
  address: throughPooler('rcm_resolve', 'rcm', '/run/rcm/resolver'),
};
/** The one address that is of no database: where the server asks for keys. */
const keyDoor = { service: 'rcm-api', variable: 'RCM_KEYS_URL', address: 'https://rcm-keys:4200' };
/** Every setting of a runner. */
const settingsOfRunner = (word: string, folder: string): Record<string, string> => ({
  RCM_RUNNER_WORD: word,
  RCM_RUNNER_DATABASE_URL: throughPooler(`rcm_${word}`, 'rcm'),
  RCM_RUNNER_SOCKET: `${folder}/s`,
  RCM_RUNNER_STATE_FILE: '/tmp/state',
});
/** Those of the sessions, of the server alone: each may be left out, and the path is no secret. */
const settingsOfSessions: Record<string, string> = {
  RCM_ORIGIN: '${RCM_ORIGIN:-}',
  RCM_PROOF_SECRET_FILE: '${RCM_ORIGIN:+/run/rcm/identity/proof.secret}',
  RCM_PROXY_HOPS: '${RCM_PROXY_HOPS:-0}',
};
const environmentOf: Record<string, Record<string, string>> = {
  'rcm-api': {
    BUILD: build,
    RCM_DATABASE_CONNECTIONS: '10',
    RCM_DATABASE_URL: throughPooler('rcm_application', 'rcm'),
    [resolver.variable]: resolver.address,
    [keyDoor.variable]: keyDoor.address,
    RCM_KEYS_CERTIFICATE: '/run/rcm/identity/client.crt',
    RCM_KEYS_KEY: '/run/rcm/identity/client.key',
    RCM_KEYS_AUTHORITY: '/run/rcm/identity/authority.crt',
    ...settingsOfSessions,
  },
  'rcm-keys': {
    ...settingsOfKeys,
    BUILD: build,
    PORT: '4100',
    RCM_KEYS_PORT: '4200',
    RCM_KEYS_SERVER_CERTIFICATE: '/run/rcm/keys/server.crt',
    RCM_KEYS_SERVER_KEY: '/run/rcm/keys/server.key',
    RCM_KEYS_AUTHORITY: '/run/rcm/keys/authority.crt',
  },
  'rcm-keyinit': settingsOfKeys,
  'rcm-taker': {
    RCM_TAKER_DATABASE_URL: throughPooler('rcm_queue', 'rcm'),
    RCM_TAKER_RUNNERS:
      'job_interactive=/run/rcm/work/fast/s,job_normal=/run/rcm/work/normal/s,' +
      'job_bulk=/run/rcm/work/bulk/s',
    RCM_TAKER_STATE_FILE: '/tmp/state',
  },
  'rcm-jobsfast': settingsOfRunner('job_interactive', '/run/rcm/work-fast'),
  'rcm-jobs': settingsOfRunner('job_normal', '/run/rcm/work-normal'),
  'rcm-jobsbulk': settingsOfRunner('job_bulk', '/run/rcm/work-bulk'),
};
const commandOf = (name: string, word: string): string[] => [
  'node',
  `packages/${name}/src/command.ts`,
  word,
];
/** The first words of the command of each service. One that is not here has no command. */
const programOf: Record<string, string[]> = {
  'rcm-database': ['rcm-database'],
  'rcm-pooler': ['rcm-pooler'],
  'rcm-keys': ['node', 'apps/keys/src/main.ts'],
  'rcm-taker': ['node', 'apps/taker/src/main.ts'],
  'rcm-jobsfast': ['node', 'apps/runner/src/main.ts'],
  'rcm-jobs': ['node', 'apps/runner/src/main.ts'],
  'rcm-jobsbulk': ['node', 'apps/runner/src/main.ts'],
  'rcm-certificates': [
    ...['rcm-certificates', '/run/rcm/certificates', '--pooler-names', 'rcm-pooler'],
    ...['--owner', 'rcm_application=1000', '--owner', 'rcm_resolve=1000'],
    ...['--owner', 'rcm_emergency=1103'],
    ...['--owner', 'rcm_queue=1106', '--owner', 'rcm_job_interactive=1107'],
    ...['--owner', 'rcm_job_normal=1108', '--owner', 'rcm_job_bulk=1109'],
    ...['--owner', 'rcm_key_service=1105'],
    ...['--together', 'rcm_application,rcm_resolve'],
    ...['--proof-secret', 'api'],
    ...['--key-door-names', 'rcm-keys', '--identity', 'api=1000'],
  ],
  'rcm-keyroot': ['node', 'apps/keys/src/root.ts', 'make'],
  'rcm-roles': commandOf('schema', 'roles'),
  'rcm-migrate': commandOf('schema', 'migrate'),
  'rcm-operations': ['node', 'apps/api/src/release.ts', 'apply'],
  'rcm-check': commandOf('schema', 'check'),
  'rcm-keyroles': commandOf('key-store', 'roles'),
  'rcm-keymigrate': commandOf('key-store', 'migrate'),
  'rcm-keycheck': commandOf('key-store', 'check'),
  'rcm-keyinit': ['node', 'apps/keys/src/init.ts'],
};
/** Those of which every word is written down: one more makes other certificates, or another root. */
const hasNoWordMore = ['rcm-certificates', 'rcm-keyroot'];
/** The one that is given its words and a file when it is run: they are read by this program. */
const takesWords = {
  name: 'rcm-tables',
  entrypoint: ['node', 'packages/shipped-tables/src/command.ts'],
};
/** The one place that is empty and closed over the volume that the database image declares. */
const noData = '/var/lib/postgresql:size=4k,ro';
/** The places in memory of a service: no other has one. */
const memoryOf: Record<string, string[]> = {
  'rcm-pooler': [noData],
  'rcm-api': ['/tmp:size=16m'],
  'rcm-certificates': [noData],
  ...Object.fromEntries(workers.map((name) => [name, ['/tmp:size=1m']])),
};
/** What a service has at /dev/shm; any other has what Docker gives. */
const sharedOf: Record<string, string> = {
  'rcm-pooler': '1m',
  'rcm-api': '1m',
  'rcm-keys': '1m',
  ...Object.fromEntries(workers.map((name) => [name, '1m'])),
};
/**
 * The services whose memory holds the root, or what a step works on: they have no swap, because
 * the second limit counts both and is no larger than the first, and leave no file of their memory.
 */
const keepsInMemory: Record<string, Partial<Service>> = {
  'rcm-keys': { mem_limit: '192m', memswap_limit: '192m', ulimits: { core: 0 } },
  'rcm-keyroot': { mem_limit: '128m', memswap_limit: '128m', ulimits: { core: 0 } },
  'rcm-keyinit': { mem_limit: '256m', memswap_limit: '256m', ulimits: { core: 0 } },
  'rcm-taker': { mem_limit: '96m', memswap_limit: '96m', ulimits: { core: 0 } },
  'rcm-jobsfast': { mem_limit: '128m', memswap_limit: '128m', ulimits: { core: 0 } },
  'rcm-jobs': { mem_limit: '160m', memswap_limit: '160m', ulimits: { core: 0 } },
  'rcm-jobsbulk': { mem_limit: '128m', memswap_limit: '128m', ulimits: { core: 0 } },
};
/**
 * How the health of a worker is asked: by the word in its file, and how old that is. Any other
 * service has the question that its image asks.
 */
const healthOfWorker = {
  test: [
    'CMD-SHELL',
    'find /tmp/state -newermt "15 seconds ago" ! -newermt "1 second"' +
      ' -exec grep -qxE "ready [0-9]{1,20}" {} ";" -print | grep -q .',
  ],
  interval: '10s',
  timeout: '5s',
  retries: 3,
  start_period: '30s',
};
/** The settings whose names end as that of a key does, and which hold a path. */
const pathsOfKeys = [
  { service: 'rcm-keys', variable: 'RCM_KEYS_SERVER_KEY', path: '/run/rcm/keys/server.key' },
  { service: 'rcm-api', variable: 'RCM_KEYS_KEY', path: '/run/rcm/identity/client.key' },
];
/** The longest that each program takes to stop by itself, in seconds. */
const stopsIn: Record<string, number> = {
  'rcm-database': 30,
  'rcm-pooler': 10,
  'rcm-api': 23,
  'rcm-keys': 6,
  'rcm-taker': 7,
  'rcm-jobsfast': 27,
  'rcm-jobs': 27,
  'rcm-jobsbulk': 27,
};
/** In megabytes, for the containers that stay: the server has a neighbour. */
const memoryInAll = 2300;
/**
 * Of the two processors of the server, for all but the workers. A worker has a limit of its own,
 * which is a cap and sets nothing aside.
 */
const processorsInAll = 2;
const processorsOfWorker = 0.5;

const number = (form: RegExp, value: unknown): number | null => {
  const found = typeof value === 'string' ? form.exec(value)?.[1] : undefined;
  return found === undefined ? null : Number(found);
};
const megabytes = ({ mem_limit: limit }: Service): number | null => number(/^([1-9]\d*)m$/, limit);

/** Every rule that a stack breaks, by the service that breaks it. None is waived by a comment. */
export function faultsOf(stack: Stack): string[] {
  const services = Object.entries(stack.services);
  const faults = services.flatMap(([name, service]) =>
    [...faultsOfService(name, service)].map((fault) => `${name}: ${fault}`),
  );
  for (const part of Object.keys(stack)) {
    if (!['services', 'volumes', 'networks'].includes(part)) {
      faults.push(`"${part}" is not a part of the file`);
    }
  }
  const volumes = Object.fromEntries(Object.keys(targetsOf).map((name) => [name, {}]));
  if (!isDeepStrictEqual(stack.volumes, volumes)) {
    faults.push('the volumes are not the seven that are named, each without a word more');
  }
  const networks = { door: { internal: true }, proxy: { external: true, name: proxyNetwork } };
  if (!isDeepStrictEqual(stack.networks, networks)) {
    faults.push('the networks are not the closed door and the one of the proxy');
  }
  const stays = services.filter(([, { profiles }]) => profiles === undefined);
  const inAll = (used: (service: Service, name: string) => number): number =>
    stays.reduce((sum, [name, service]) => sum + used(service, name), 0);
  if (inAll((service) => megabytes(service) ?? 0) > memoryInAll) {
    faults.push(`the containers that stay may use more than ${String(memoryInAll)} MB together`);
  }
  if (inAll(({ cpus }, name) => (workers.includes(name) ? 0 : cpus)) > processorsInAll) {
    faults.push(
      `the containers that stay may use more than ${String(processorsInAll)} processors together, without the workers`,
    );
  }
  return faults;
}

function* faultsOfService(name: string, service: Service): Generator<string> {
  // Its name is also its name on the network that is shared with others.
  if (!/^rcm-[a-z]+$/.test(name)) yield 'its name does not start with rcm-';
  for (const line of Object.keys(service)) {
    if (!lines.has(line)) yield `"${line}" is not a line that a service may have`;
  }
  const {
    image,
    user,
    cap_add: capabilities,
    pids_limit: processes,
    tmpfs = [],
    shm_size: shared,
  } = service;
  if (image !== databaseImage && image !== applicationImage) {
    yield 'its image is not one of the two that are given';
  }
  const isRoot = name in setsOwners && user === 'root';
  const isNobodySpecial =
    typeof user === 'string' && /^(?:(?!root$)[a-z_]+|[1-9]\d*:[1-9]\d*)$/.test(user);
  if (!isRoot && !isNobodySpecial) yield 'it runs as root, or as nobody that is named';
  if ((userOf[name] ?? user) !== user) yield 'it runs as another user than its own';
  if (!isDeepStrictEqual(capabilities, setsOwners[name])) {
    yield 'it has a capability that is not its own';
  }
  for (const [line, value] of Object.entries(held)) {
    if (!isDeepStrictEqual(service[line as keyof Service], value)) {
      yield `it is not held as the others are: ${line}`;
    }
  }
  if (megabytes(service) === null) yield 'its memory has no limit in megabytes';
  const { mem_limit: memory, memswap_limit: withSwap, ulimits } = service;
  const inMemory = keepsInMemory[name];
  if (
    inMemory === undefined
      ? withSwap !== undefined || ulimits !== undefined
      : !isDeepStrictEqual({ mem_limit: memory, memswap_limit: withSwap, ulimits }, inMemory)
  ) {
    yield 'its memory can reach the disk, or it has a line for this that is not its own';
  }
  if (!Number.isFinite(service.cpus) || service.cpus <= 0) {
    yield 'it has no share of the processors';
  }
  if (workers.includes(name) && service.cpus > processorsOfWorker) {
    yield `it may use more than ${String(processorsOfWorker)} processors, the most of a worker`;
  }
  if (!Number.isInteger(processes) || processes < 1 || processes > 200) {
    yield 'its processes have no limit from 1 to 200';
  }
  if (typeof service.read_only !== 'boolean') yield 'it does not say whether its files are closed';
  else if (!service.read_only && name !== writes) yield 'its files can be written';
  if (!isDeepStrictEqual(tmpfs, memoryOf[name] ?? [])) {
    yield 'its places in memory are not the ones that are written down';
  }
  if (shared !== sharedOf[name]) yield 'its shared memory is not the size that is written down';
  const health = workers.includes(name) ? healthOfWorker : undefined;
  if (!isDeepStrictEqual(service.healthcheck, health)) {
    yield 'its health is not asked as it is written down';
  }
  yield* faultsOfMounts(name, service);
  yield* faultsOfNetworks(name, service);
  yield* faultsOfLife(name, service);
  yield* faultsOfWords(name, service);
  const isGiven = name === takesWords.name;
  if (!isDeepStrictEqual(service.entrypoint, isGiven ? takesWords.entrypoint : undefined)) {
    yield 'its entry is not the one that is written down';
  }
  if (service.stdin_open !== (isGiven ? true : undefined)) {
    yield 'its input is open, or is closed to what it reads there';
  }
  yield* faultsOfProgram(name, service);
  yield* faultsOfAddresses(name, service);
}

function* faultsOfMounts(name: string, service: Service): Generator<string> {
  const { image, volumes = [], tmpfs = [] } = service;
  const isOfWork = ({ target, read_only: isClosed }: Mount): boolean =>
    name === readsWork.name
      ? isClosed === true && readsWork.targets.includes(target)
      : isClosed === undefined && writesWork[name] === target;
  const allowed: Record<string, (mount: Mount) => boolean> = {
    workfast: isOfWork,
    work: isOfWork,
    workbulk: isOfWork,
    data: () => name === 'rcm-database',
    socket: ({ read_only: isClosed }) =>
      name === 'rcm-database' || (knocks.includes(name) && isClosed === true),
    root: ({ read_only: isClosed }) =>
      name === makesRoot || (readsRoot.includes(name) && isClosed === true),
    certificates: ({ target, read_only: isClosed, volume }) =>
      name === 'rcm-certificates'
        ? volume === undefined
        : isClosed === true &&
          certificatesOf[name]?.[target] !== undefined &&
          isDeepStrictEqual(volume, { subpath: certificatesOf[name][target] }),
  };
  for (const mount of volumes) {
    const isAllowed = allowed[mount.source];
    const kind: string = mount.type;
    if (kind !== 'volume' || !isAllowed) {
      yield 'it mounts something else than a volume of the stack';
    } else if (
      !targetsOf[mount.source].includes(mount.target) ||
      !Object.keys(mount).every((word) => wordsOfMount.includes(word)) ||
      (mount.source !== 'certificates' && mount.volume !== undefined)
    ) {
      yield 'it mounts a volume at another place, or with a word that is not known';
    } else if (!isAllowed(mount)) {
      yield mount.source === 'certificates'
        ? 'it mounts certificates that are not its own, or can write them'
        : `it mounts "${mount.source}", which is not for it, or can write it`;
    }
  }
  const isCovered = volumes.some(({ source }) => source === 'data') || tmpfs.includes(noData);
  if (image === databaseImage && !isCovered) {
    yield 'the volume that its image declares is on the disk, and open';
  }
}

function* faultsOfNetworks(name: string, service: Service): Generator<string> {
  const { networks } = service;
  const mode: string | undefined = service.network_mode;
  const joined = Object.keys(networks ?? {});
  // Without a word, Compose puts a container on a network of its own making.
  if (mode === undefined ? joined.length === 0 : mode !== 'none' || networks !== undefined) {
    yield 'it says neither its networks nor that it has none';
  } else if (!isDeepStrictEqual(joined, networksOf[name] ?? [])) {
    yield 'it is on a network that is not its own';
  }
  // A network is joined under the name of the service, and with not one word more.
  if (!Object.values(networks ?? {}).every((more) => isDeepStrictEqual(more, {}))) {
    yield 'it is on a network under another name than its own';
  }
}

function* faultsOfLife(name: string, service: Service): Generator<string> {
  const { profiles, restart, depends_on: needs = {}, stop_grace_period: period } = service;
  if (
    !Object.values(needs).every((need) =>
      waitsFor.some((condition) => isDeepStrictEqual(need, { condition })),
    )
  ) {
    yield 'it waits for something else than a service that is healthy, or done';
  }
  if ('rcm-keys' in needs) yield 'it waits for the key service, without which it has to serve';
  const stays = profiles === undefined && restart === 'unless-stopped';
  const runsOnce = isDeepStrictEqual(profiles, ['release']) && restart === 'no';
  if (!stays && !runsOnce) {
    yield 'it is neither a command that runs once nor a container that stays';
  }
  if (profiles !== undefined) return;
  const own = stopsIn[name];
  if (own === undefined) yield 'how long it takes to stop is not written down';
  else if ((number(/^(\d+)s$/, period) ?? 0) <= own) {
    yield `it is ended by force before its own ${String(own)} s are over`;
  }
}

function* faultsOfWords(name: string, service: Service): Generator<string> {
  const { command = [], environment = {} } = service;
  if (!Array.isArray(command) || command.some((word) => word.includes('$'))) {
    yield 'its command is not a list of plain words';
  }
  const secret = /pass|secret|token|credential/i;
  const isPath = (variable: string, value: string): boolean =>
    pathsOfKeys.some((one) => isDeepStrictEqual({ service: name, variable, path: value }, one));
  const isPlain = ([variable, value]: [string, unknown]): boolean =>
    typeof value === 'string' &&
    ((name === 'rcm-api' && settingsOfSessions[variable] === value) ||
      (!secret.test(variable) &&
        (!variable.endsWith('KEY') || isPath(variable, value)) &&
        !secret.test(value) &&
        !/:\/\/[^/@]*:[^/@]*@/.test(value) &&
        (value === build || !value.includes('$'))));
  if (!Object.entries(environment).every(isPlain)) {
    yield 'its settings hold a secret, or a value that is not one of the four';
  }
  if (Object.entries(environment).some(weakens)) {
    yield 'its settings weaken the look at a certificate, or change how a program runs';
  }
}

function* faultsOfProgram(name: string, { command, entrypoint }: Service): Generator<string> {
  const own = programOf[name];
  const first = hasNoWordMore.includes(name) ? command : command?.slice(0, own?.length ?? 0);
  if (!isDeepStrictEqual(first, own)) {
    yield 'its program is not the one that is written down';
  }
  // A word can hand a program an address as well as a setting can: `env NAME=...` is one.
  const variables = [...Object.values(addressOf).map(([variable]) => variable), resolver.variable];
  const isAddress = (word: unknown): boolean =>
    /postgres(?:ql)?:/i.test(String(word)) || variables.some((one) => String(word).includes(one));
  if ([command, entrypoint].flat().some(isAddress)) {
    yield 'its words name the address of a database';
  }
}

function* faultsOfAddresses(name: string, { environment = {} }: Service): Generator<string> {
  const addresses = Object.entries(environment).filter(
    ([variable, value]) =>
      (variable.endsWith('_URL') || /^postgres(?:ql)?:/i.test(value)) &&
      ![keyDoor, resolver].some((one) =>
        isDeepStrictEqual({ service: name, variable, address: value }, one),
      ),
  );
  const own = addressOf[name];
  if (!isDeepStrictEqual(addresses, own === undefined ? [] : [own])) {
    yield 'it has another address of a database than its own';
  }
  const settings = environmentOf[name];
  if (settings !== undefined && !isDeepStrictEqual(environment, settings)) {
    yield 'its settings are not exactly those that are written down';
  }
}

/**
 * Whether a setting is one that a program obeys before ours does, or an address that can be
 * reached without a look at whose certificate it is. The socket has none, and is no network.
 */
function weakens([name, value]: [string, unknown]): boolean {
  if (/^(?:NODE_|LD_|PG)/.test(name)) return true;
  if (typeof value !== 'string' || !/^postgres(?:ql)?:/i.test(value)) return false;
  const { hostname, searchParams } = new URL(value);
  if (hostname === 'localhost' && searchParams.get('host') === targetsOf.socket[0]) return false;
  const isSeen = isDeepStrictEqual(searchParams.getAll('sslmode'), ['verify-full']);
  return !isSeen || searchParams.has('ssl') || searchParams.has('host');
}
