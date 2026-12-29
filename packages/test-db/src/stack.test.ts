import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { inside, stackSuite, until, type Ended, type Project } from './index.ts';

const file = resolve(import.meta.dirname, '../../../deploy/compose.yaml');
const build = 'a1b2c3d4e5f6';
const suite = stackSuite('rcm-stk');
const { attempted, isHealthy, logOf, makeNetwork, makeVolume, once, run, start } = suite;

let images: { database: string; application: string };
/** The network of the proxy, on which there are others. */
let shared: string;
let project: Project;
let compose: Project['compose'];

/** Many times what a test here takes, so that one that is stuck is ended and named. */
const limit = { timeout: 300_000 };
before(() => {
  images = {
    database: suite.buildImage('database', suite.buildContext('database')),
    application: suite.buildImage(
      'application',
      suite.buildContext('application'),
      `--build-arg=BUILD=${build}`,
    ),
  };
  shared = makeNetwork();
  project = suite.project(file, {
    // By their identifiers: a digest of a registry needs one, and its form is held by `check`.
    RCM_DATABASE_IMAGE: images.database,
    RCM_APPLICATION_IMAGE: images.application,
    RCM_BUILD: build,
    RCM_PROXY_NETWORK: shared,
  });
  ({ compose } = project);
}, limit);
after(suite.removeAll, limit);

const works = ({ status, stdout, stderr }: Ended): string => {
  assert.equal(status, 0, stderr);
  return stdout;
};
const inspected = (name: string, format: string): string =>
  run(['inspect', `--format=${format}`, name]).trim();
const stateOf = (service: string): string =>
  inspected(project.of(service), '{{.State.Status}} {{.RestartCount}}');
/** The one-time command as it is written, and as it is given for a renewal. */
const certificates = ['run', '--rm', 'rcm-certificates'];
const renewal = [
  ...certificates,
  ...['rcm-certificates', inside.certificates, '--pooler-names', 'rcm-pooler'],
  ...['--owner', 'rcm_application=1000', '--owner', 'rcm_emergency=1103'],
  ...['--owner', 'rcm_queue=1106', '--owner', 'rcm_job_interactive=1107'],
  ...['--owner', 'rcm_job_normal=1108', '--owner', 'rcm_job_bulk=1109'],
  ...['--owner', 'rcm_key_service=1105'],
  ...['--key-door-names', 'rcm-keys', '--identity', 'api=1000', '--replace'],
];

/** Runs a script beside the proxy, which knows the server by the name of its service. */
const besideProxy = (script: string): unknown => {
  const { status, stdout, stderr } = once([`--network=${shared}`], images.application, [
    'node',
    '--input-type=module',
    '--eval',
    script,
  ]);
  assert.equal(status, 0, stderr);
  return JSON.parse(stdout);
};
const readiness = (): unknown =>
  besideProxy(`
    const answer = await fetch('http://rcm-api:4100/readyz').catch(() => null);
    console.log(answer?.status ?? null);`);

test(
  'stack: brought up before its certificates it serves nobody, harms nothing, and needs no repair [LD-169]',
  limit,
  async () => {
    // Docker does not start the pooler: the folder that it is given is not there.
    const { status, stderr } = compose('up', '--detach');
    assert.equal(status, 1);
    assert.match(stderr, /certificates\/_data\/pooler: no such file or directory/);
    const stay = ['rcm-database', 'rcm-pooler', 'rcm-api', 'rcm-keys'];
    const states = (): string[] => stay.map(stateOf);
    const waits = ['running 0', 'created 0', 'created 0', 'created 0'];
    assert.deepEqual(states(), waits);
    await pause(3000);
    assert.deepEqual(states(), waits, 'nothing is tried again');
    assert.equal(readiness(), null);
    assert.ok(isHealthy(project.of('rcm-database')));

    assert.equal(
      works(compose(...certificates)),
      `made in ${inside.certificates}, for 90 days: authority.crt pooler rcm_application rcm_emergency rcm_queue rcm_job_interactive rcm_job_normal rcm_job_bulk rcm_key_service keys id_api\n`,
    );
    // A second run changes nothing: only a renewal, by its own word, does.
    const again = compose(...certificates);
    assert.deepEqual([again.status, again.stdout], [1, '']);
    assert.match(again.stderr, /already holds certificates/);
    assert.equal(works(compose('run', '--rm', 'rcm-keyroot')), 'root: made\n');
    works(compose('up', '--detach', '--wait'));
    assert.deepEqual(states(), Array(4).fill('running 0'));
    // The server is alive. The database is empty, and its role is not there yet.
    assert.equal(readiness(), 503);

    const services = works(compose('ps', '--all', '--format={{.Service}}'));
    assert.deepEqual(services.trim().split('\n').sort(), stay.toSorted());
  },
);

test('stack: brought up as written, it is ready through the door [LD-169]', limit, async () => {
  assert.equal(works(compose('run', '--rm', 'rcm-roles')), 'roles: applied\n');
  assert.match(
    works(compose('run', '--rm', 'rcm-migrate')),
    /^(migrate: applied \d+_\w+\.sql\n)+$/,
  );
  assert.equal(works(compose('run', '--rm', 'rcm-check')), 'check: no difference\n');
  await until('the server is ready', 30, () => readiness() === 200);

  const door = JSON.parse(
    run(['network', 'inspect', `${project.name}_door`, '--format={{json .}}']),
  ) as { Internal: boolean; Containers: Record<string, { Name: string; IPv4Address: string }> };
  assert.equal(door.Internal, true);
  const members = Object.values(door.Containers);
  assert.deepEqual(
    members.map(({ Name }) => Name).sort(),
    ['rcm-api', 'rcm-keys', 'rcm-pooler'].map((service) => project.of(service)),
  );
  assert.equal(
    inspected(
      project.of('rcm-database'),
      '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}',
    ),
    'none',
  );

  // As the proxy sees it: the server, and no way to the pooler by its names or its address.
  const pooler = members.find(({ Name }) => Name === project.of('rcm-pooler'));
  const address = pooler?.IPv4Address.split('/')[0] ?? '';
  assert.match(address, /^\d+\.\d+\.\d+\.\d+$/);
  const seen = besideProxy(`
    import { connect } from 'node:net';
    const ask = async (path, options) => {
      const answer = await fetch('http://rcm-api:4100' + path, options);
      return [answer.status, await answer.json()];
    };
    const knock = (host) => new Promise((resolve) => {
      const socket = connect({ host, port: 6432, timeout: 3000 });
      const end = (what) => { socket.destroy(); resolve(what); };
      socket.on('connect', () => end('open')).on('timeout', () => end('closed'));
      socket.on('error', () => end('closed'));
    });
    console.log(JSON.stringify({
      ready: (await ask('/readyz'))[0],
      health: await ask('/healthz'),
      operation: (await ask('/api/op/x', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      }))[0],
      pooler: [await knock('pooler'), await knock('rcm-pooler'), await knock('${address}')],
    }));`);
  assert.deepEqual(seen, {
    ready: 200,
    health: [200, { status: 'ok', build }],
    operation: 401,
    pooler: ['closed', 'closed', 'closed'],
  });
});

/** One text of the server: its databases, its roles, their settings, and the form of each database. */
const stateOfServer = (of: Project): string => {
  const ask = (...words: string[]): string =>
    run(['exec', of.of('rcm-database'), ...words, `--host=${inside.socket}`]);
  const databases = ask(
    ...['psql', '--no-psqlrc', '--tuples-only', '--no-align', '--dbname=postgres'],
    "--command=SELECT datname FROM pg_database WHERE datname LIKE 'rcm%' ORDER BY datname",
  );
  return [
    ask('pg_dumpall', '--globals-only'),
    ask('psql', '--no-psqlrc', '--list', '--tuples-only', '--no-align'),
    ...databases
      .trim()
      .split('\n')
      .map((name) => ask('pg_dump', '--schema-only', `--dbname=${name}`)),
  ]
    .join('\n')
    .replaceAll(/^\\(?:un)?restrict .*\n/gm, '');
};

test(
  'stack: the product serves and checks clean without the database of the keys, whose other commands stop [LD-181]',
  limit,
  () => {
    const before = stateOfServer(project);
    assert.doesNotMatch(before, /rcm_key/);
    assert.equal(readiness(), 200);
    assert.equal(works(compose('run', '--rm', 'rcm-check')), 'check: no difference\n');
    // Nobody made the role, and nobody the database. Each stops by what the server says.
    for (const [service, said] of [
      [
        'rcm-keymigrate',
        'migrate: the database answered with the error 28000: its own log says more',
      ],
      ['rcm-keycheck', 'check: the database answered with the error 3D000: its own log says more'],
    ] as const) {
      const { status, stdout, stderr } = compose('run', '--rm', service);
      assert.deepEqual([status, stdout], [3, ''], service);
      assert.equal(stderr.trim().split('\n').at(-1), said);
    }
    const log = logOf(project.of('rcm-database'));
    assert.match(log, /role "rcm_keys_migration" does not exist/);
    assert.match(log, /database "rcm_keys" does not exist/);
    assert.equal(stateOfServer(project), before);

    // Then in their order, beside a product that is there. The check of it knows its neighbours.
    assert.equal(works(compose('run', '--rm', 'rcm-keyroles')), 'roles: applied\n');
    assert.match(works(compose('run', '--rm', 'rcm-keymigrate')), /^(migrate: applied \S+\n)+$/);
    for (const service of ['rcm-keycheck', 'rcm-check']) {
      assert.equal(works(compose('run', '--rm', service)), 'check: no difference\n', service);
    }
  },
);

test(
  'stack: a first release runs every command in its order, and a second one changes nothing [LD-181]',
  limit,
  () => {
    const other = suite.project(file, {
      RCM_DATABASE_IMAGE: images.database,
      RCM_APPLICATION_IMAGE: images.application,
      RCM_BUILD: build,
      RCM_PROXY_NETWORK: makeNetwork(),
    });
    works(other.compose(...certificates));
    assert.equal(works(other.compose('run', '--rm', 'rcm-keyroot')), 'root: made\n');
    works(other.compose('up', '--detach', '--wait'));
    const release = (): string[] =>
      [
        ...['roles', 'keyroles', 'migrate', 'keymigrate', 'keyinit', 'operations'],
        ...['check', 'keycheck'],
      ].map((word) => works(other.compose('run', '--rm', `rcm-${word}`)));
    const clean = 'check: no difference\n';
    const [roles, keyRoles, migrated, keysMigrated, firstKey, , ...checks] = release();
    assert.deepEqual(
      [roles, keyRoles, firstKey, ...checks],
      ['roles: applied\n', 'roles: applied\n', 'init: made\n', clean, clean],
    );
    assert.match(migrated ?? '', /^(migrate: applied \S+\n)+$/);
    assert.equal(keysMigrated, 'migrate: applied 20261227030000_key_store.sql\n');

    const before = stateOfServer(other);
    assert.match(before, /CREATE TABLE keys\.object_key/);
    assert.match(before, /CREATE TABLE identity\.firm/);
    const again = release();
    assert.deepEqual(again.toSpliced(5, 1), [
      ...['roles: applied\n', 'roles: applied\n'],
      ...['migrate: nothing to apply\n', 'migrate: nothing to apply\n'],
      ...['init: there already\n', clean, clean],
    ]);
    assert.match(
      again[5] ?? '',
      /^apply: actions: 0 added.*\napply: operations: 0 added.*\napply: step kinds: 0 added.*\n$/,
    );
    assert.equal(stateOfServer(other), before);
    works(other.compose('down', '--volumes'));
  },
);

test(
  'stack: the certificate of the key service is closed to every process but its own [LD-181]',
  limit,
  () => {
    const certificate = `${inside.certificates}/rcm_key_service`;
    const mounted = `--volume=${project.name}_certificates:${inside.certificates}:ro`;
    const as = (user: string, ...words: string[]): Ended =>
      once([`--user=${user}`, '--network=none', mounted], images.database, words);
    assert.equal(
      works(as('root', 'sh', '-c', `cd ${certificate}/ && stat --format='%a %u %n' . *`)),
      '500 1105 .\n400 1105 authority.crt\n400 1105 client.crt\n400 1105 client.key\n',
    );
    assert.equal(as('1105', 'cat', `${certificate}/client.key`).status, 0);
    // The server, the pooler, and those that knock on the socket.
    for (const user of ['1000', '1101', '1102:1100', '1104:1100', '999:1100', '1103']) {
      const { status, stderr } = as(user, 'cat', `${certificate}/client.key`);
      assert.deepEqual([status, stderr.includes('Permission denied')], [1, true], user);
    }
  },
);

test(
  'stack: the list is brought in by a command of its own, as the release user [LD-176]',
  limit,
  () => {
    const brought = (what: string): RegExp =>
      new RegExp(
        `^apply: actions: ${what} added, 0 extended, 0 retired, \\d+ left\n` +
          `apply: operations: ${what} added, 0 changed, 0 removed, \\d+ left\n` +
          `apply: step kinds: ${what} added, 0 changed, 0 removed, \\d+ left\n$`,
      );
    const operations = ['run', '--rm', 'rcm-operations'];
    const check = [...operations, 'node', 'apps/api/src/release.ts', 'check'];
    assert.match(works(compose(...operations)), brought('\\d+'));
    assert.equal(works(compose(...check)), 'check: no difference\n');
    assert.match(works(compose(...operations)), brought('0'));
    // The lists are no part of what the check of the schema looks at.
    assert.equal(works(compose('run', '--rm', 'rcm-check')), 'check: no difference\n');

    assert.equal(
      works(compose(...operations, 'node', '--print', 'process.getuid() + ":" + process.getgid()')),
      '1102:1100\n',
    );
    // As the superuser's number, or as the server's, the database lets it in as nobody.
    for (const user of ['999:1100', '1000:1100']) {
      const { status, stdout, stderr } = compose('run', '--rm', `--user=${user}`, 'rcm-operations');
      assert.deepEqual([status, stdout], [3, ''], user);
      assert.match(stderr, /apply: the database answered with the error 28000/, user);
    }
  },
);

test('stack: each container runs held as the file says [NFR-SEC]', limit, (t) => {
  // The commands too: made here and not started, so that they can be looked at.
  works(
    compose(
      '--profile=release',
      'create',
      'rcm-certificates',
      'rcm-roles',
      'rcm-migrate',
      'rcm-operations',
      'rcm-check',
      ...['rcm-keyroles', 'rcm-keymigrate', 'rcm-keycheck', 'rcm-keyroot', 'rcm-keyinit'],
    ),
  );
  interface Found {
    Config: { User: string; StopTimeout?: number };
    HostConfig: Record<string, unknown> & {
      RestartPolicy: { Name: string };
      LogConfig: { Config: Record<string, string> };
    };
    Mounts: { Type: string; Name: string; Destination: string; RW: boolean }[];
  }
  const megabyte = 1024 ** 2;
  const mount = (name: string, at: string, isOpen: boolean): string =>
    `${project.name}_${name} ${at}${isOpen ? ' open' : ''}`;
  const socket = mount('socket', inside.socket, false);
  const root = mount('root', '/run/rcm/root', false);
  const command = {
    restart: 'no',
    stop: undefined,
    share: 0.5,
    memory: 256,
    processes: 100,
    capabilities: [],
  };
  for (const [service, expected] of Object.entries({
    'rcm-database': {
      user: 'postgres',
      restart: 'unless-stopped',
      stop: 60,
      share: 1,
      memory: 1200,
      processes: 200,
      capabilities: [],
      mounts: [mount('data', inside.data, true), mount('socket', inside.socket, true)],
    },
    'rcm-pooler': {
      user: 'pgbouncer',
      restart: 'unless-stopped',
      stop: 15,
      share: 0.25,
      memory: 128,
      processes: 100,
      capabilities: [],
      mounts: [mount('certificates', `${inside.certificates}/pooler`, false), socket],
    },
    'rcm-api': {
      user: 'node',
      restart: 'unless-stopped',
      stop: 30,
      share: 0.5,
      memory: 256,
      processes: 100,
      capabilities: [],
      mounts: [
        mount('certificates', inside.certificates, false),
        mount('certificates', '/run/rcm/identity', false),
      ],
    },
    'rcm-keys': {
      user: '1105:1105',
      restart: 'unless-stopped',
      stop: 10,
      share: 0.25,
      memory: 192,
      processes: 100,
      capabilities: [],
      mounts: [
        mount('certificates', inside.certificates, false),
        mount('certificates', '/run/rcm/keys', false),
        root,
      ],
    },
    'rcm-certificates': {
      ...command,
      user: 'root',
      memory: 128,
      capabilities: ['CAP_CHOWN', 'CAP_DAC_OVERRIDE'],
      mounts: [mount('certificates', inside.certificates, true)],
    },
    'rcm-roles': { ...command, user: '999:1100', mounts: [socket] },
    'rcm-migrate': { ...command, user: '1102:1100', mounts: [socket] },
    'rcm-operations': { ...command, user: '1102:1100', mounts: [socket] },
    'rcm-check': { ...command, user: '999:1100', mounts: [socket] },
    'rcm-keyroles': { ...command, user: '999:1100', mounts: [socket] },
    'rcm-keymigrate': { ...command, user: '1104:1100', mounts: [socket] },
    'rcm-keycheck': { ...command, user: '999:1100', mounts: [socket] },
    'rcm-keyroot': {
      ...command,
      user: 'root',
      memory: 128,
      capabilities: ['CAP_CHOWN'],
      mounts: [mount('root', '/run/rcm/root', true)],
    },
    'rcm-keyinit': {
      ...command,
      user: '1105:1105',
      mounts: [mount('certificates', inside.certificates, false), root],
    },
  })) {
    const { Config, HostConfig, Mounts } = JSON.parse(
      inspected(project.of(service), '{{json .}}'),
    ) as Found;
    assert.deepEqual(
      {
        user: Config.User,
        restart: HostConfig.RestartPolicy.Name,
        stop: Config.StopTimeout,
        share: Number(HostConfig.NanoCpus) / 1e9,
        memory: Number(HostConfig.Memory) / megabyte,
        processes: HostConfig.PidsLimit,
        capabilities: HostConfig.CapAdd ?? [],
        // Every one of them is a volume of the stack: none that an image declared by itself.
        mounts: Mounts.map(
          ({ Name, Destination, RW }) => `${Name} ${Destination}${RW ? ' open' : ''}`,
        ).sort(),
      },
      { ...expected, mounts: expected.mounts.sort() },
      service,
    );
    assert.deepEqual(
      [HostConfig.CapDrop, HostConfig.SecurityOpt, HostConfig.IpcMode, HostConfig.Privileged],
      [['ALL'], ['no-new-privileges:true'], 'private', false],
      service,
    );
    // Those that hold the root have no swap and leave no file of their memory.
    const isClosed = ['rcm-keys', 'rcm-keyroot', 'rcm-keyinit'].includes(service);
    assert.equal(HostConfig.MemorySwap === HostConfig.Memory, isClosed, service);
    const noFile = [{ Name: 'core', Hard: 0, Soft: 0 }];
    assert.deepEqual(HostConfig.Ulimits ?? [], isClosed ? noFile : [], service);
    assert.equal(HostConfig.ReadonlyRootfs, service !== 'rcm-database', service);
    assert.deepEqual(HostConfig.PortBindings ?? {}, {}, service);
    // The database shares memory between its processes, and has what Docker gives.
    const isSmall = ['rcm-pooler', 'rcm-api', 'rcm-keys'].includes(service);
    assert.equal(HostConfig.ShmSize, (isSmall ? 1 : 64) * megabyte, service);
    assert.deepEqual(HostConfig.LogConfig.Config, { 'max-file': '3', 'max-size': '10m' }, service);
  }
  works(
    compose(
      '--profile=release',
      'rm',
      '--force',
      'rcm-certificates',
      'rcm-roles',
      'rcm-migrate',
      'rcm-operations',
      'rcm-check',
      ...['rcm-keyroles', 'rcm-keymigrate', 'rcm-keycheck', 'rcm-keyroot', 'rcm-keyinit'],
    ),
  );

  // And so the kernel holds the first process of each.
  for (const [service, number] of [
    ['rcm-database', 999],
    ['rcm-pooler', 1101],
    ['rcm-api', 1000],
  ] as const) {
    const status = run(['exec', project.of(service), 'cat', '/proc/1/status']);
    assert.match(status, new RegExp(`^Uid:(\\t${String(number)}){4}$`, 'm'), service);
    assert.match(status, /^CapEff:\t0+$/m, service);
    assert.match(status, /^CapBnd:\t0+$/m, service);
    assert.match(status, /^NoNewPrivs:\t1$/m, service);
  }
  // Every place where a process can write: in memory alone, and small. The queues of messages
  // are the kernel's, and take no file.
  const open = "find / -not -path '/proc/*' -type d -writable 2>/dev/null || :";
  const shared = ['/dev/mqueue', '/dev/shm'];
  for (const [service, places] of [
    ['rcm-pooler', shared],
    ['rcm-api', [...shared, '/tmp']],
  ] as const) {
    const container = project.of(service);
    const found = run(['exec', container, 'sh', '-c', open]).trim().split('\n').sort();
    assert.deepEqual(found, places, service);
    const fills = 'head -c 2097152 /dev/zero > /dev/shm/x; code=$?; rm /dev/shm/x; exit $code';
    const full = attempted(['exec', container, 'sh', '-c', fills]);
    assert.notEqual(full.status, 0, service);
    assert.match(full.stderr, /No space left on device/, service);
  }
  for (const path of ['/var/lib/postgresql/x', '/run/rcm/socket/x', '/tmp/x', '/x']) {
    const { status, stderr } = attempted(['exec', project.of('rcm-pooler'), 'touch', path]);
    assert.notEqual(status, 0, path);
    assert.match(stderr, /Read-only file system|Permission denied/, path);
  }

  // A limit is one that is kept: twice its size is more than there is, also with a swap file.
  const takes = `const held = [];
    for (let at = 0; at < 700; at += 1) held.push(Buffer.alloc(1024 ** 2, 1));
    console.log(held.length);`;
  const greedy = compose('run', '--rm', 'rcm-roles', 'node', '--eval', takes);
  assert.deepEqual([greedy.status, greedy.stdout], [137, '']);

  for (const service of ['rcm-database', 'rcm-pooler', 'rcm-api']) {
    const [share = '', used = ''] = run([
      ...['stats', '--no-stream', '--format={{.MemPerc}}|{{.MemUsage}}', project.of(service)],
    ])
      .trim()
      .split('|');
    t.diagnostic(`the memory of ${service} after its start: ${used}`);
    assert.ok(Number.parseFloat(share) > 0 && Number.parseFloat(share) < 80, `${service} ${used}`);
  }
});

test(
  'stack: a neighbour under the name of the pooler stops the server at worst, and learns nothing [ADR-031]',
  limit,
  async () => {
    // It has a certificate for the right name, of an authority that is not ours.
    const foreign = makeVolume('foreign');
    works(
      once(
        ['--user=root', '--network=none', `--volume=${foreign}:/foreign`],
        images.database,
        ['rcm-certificates', '/foreign', '--pooler-names', 'rcm-pooler,pooler'].concat([
          ...['--owner', 'rcm_application=1000', '--owner', 'rcm_emergency=1103'],
          ...['--owner', 'rcm_queue=1106', '--owner', 'rcm_job_interactive=1107'],
          ...['--owner', 'rcm_job_normal=1108', '--owner', 'rcm_job_bulk=1109'],
          ...['--owner', 'rcm_key_service=1105'],
        ]),
      ),
    );
    const poses = `
    const { readFileSync } = require('node:fs');
    const { createServer } = require('node:tls');
    const read = (name) => readFileSync('/foreign/' + name);
    const behind = createServer({ key: read('server.key'), cert: read('server.crt') }, (caller) => {
      console.log('reached');
      caller.on('data', () => console.log('told'));
    }).on('tlsClientError', ({ code }) => console.log('refused', code));
    require('node:net').createServer((socket) => {
      socket.on('error', () => undefined).once('data', () => {
        socket.pause();
        socket.write('S');
        behind.emit('connection', socket);
      });
    }).listen(6432, () => console.log('listening'));`;
    const neighbour = async (
      name: string,
      work: (container: string) => Promise<void>,
    ): Promise<void> => {
      const container = start(
        'neighbour',
        [
          `--network=${shared}`,
          `--network-alias=${name}`,
          '--user=1101',
          `--mount=type=volume,src=${foreign},dst=/foreign,volume-subpath=pooler,readonly`,
        ],
        images.application,
        'node',
        '--eval',
        poses,
      );
      try {
        await until('it listens', 20, () => logOf(container).includes('listening'));
        works(compose('restart', 'rcm-api'));
        await work(container);
      } finally {
        run(['rm', '--force', container]);
      }
    };

    await neighbour('pooler', async (container) => {
      await until('the server is ready', 30, () => readiness() === 200);
      assert.equal(logOf(container), 'listening\n', 'nobody asks for that name');
    });

    // One that takes the very name is found first. The server ends the call when it sees whose
    // certificate that is: it says no word of a session, and has no database while this lasts.
    await neighbour('rcm-pooler', async (container) => {
      await until('it is refused', 30, () => {
        return readiness() === 503 && logOf(container) !== 'listening\n';
      });
      assert.match(logOf(container), /^listening\n((refused \w+|reached)\n)+$/);
    });
    await until('the server is ready again', 30, () => readiness() === 200);
  },
);

test(
  'stack: a neighbour keeps its own names, and none of its calls comes to us [ADR-031]',
  limit,
  async () => {
    const other = start(
      'other',
      [`--network=${shared}`, '--network-alias=api', '--no-healthcheck'],
      images.application,
      'node',
      '--eval',
      `require('node:http').createServer((_, response) => response.end('the neighbour'))
      .listen(4100, () => console.log('listening'));`,
    );
    await until('it listens', 20, () => logOf(other).includes('listening'));
    const seen = besideProxy(`
    import { lookup } from 'node:dns/promises';
    const answers = {};
    for (let call = 0; call < 20; call += 1) {
      const answer = await fetch('http://api:4100/', { headers: { connection: 'close' } });
      const text = await answer.text();
      answers[text] = (answers[text] ?? 0) + 1;
    }
    const known = [];
    for (const name of ['database', 'pooler', 'certificates', 'roles', 'migrate', 'operations', 'check']) {
      await lookup(name).then(() => known.push(name), () => undefined);
    }
    const places = (await lookup('api', { all: true })).length;
    console.log(JSON.stringify({ answers, known, places }));`);
    assert.deepEqual(seen, { answers: { 'the neighbour': 20 }, known: [], places: 1 });
    assert.equal(readiness(), 200);
    run(['rm', '--force', other]);
  },
);

test(
  'stack: new certificates are live after one restart, and the old one is refused [LD-171]',
  limit,
  async (t) => {
    const kept = makeVolume('kept');
    const application = `--mount=type=volume,src=${project.name}_certificates,dst=/now,volume-subpath=rcm_application,readonly`;
    works(
      once(
        ['--user=root', '--network=none', application, `--volume=${kept}:/kept`],
        images.database,
        ['cp', '--archive', '/now/.', '/kept/'],
      ),
    );
    /** Knocks at the door with a certificate, and with the authority that is there now. */
    const enters = (folder: string): Ended =>
      once(
        ['--user=1000', `--network=${project.name}_door`, application, `--volume=${kept}:/kept:ro`],
        images.database,
        ['psql', '--no-psqlrc', '--tuples-only', '--no-align'].concat(
          'host=rcm-pooler port=6432 dbname=rcm user=rcm_application sslmode=verify-full ' +
            `sslrootcert=/now/authority.crt sslcert=${folder}/client.crt sslkey=${folder}/client.key`,
        ),
        'SELECT session_user \\bind \\g\n',
      );
    assert.deepEqual(enters('/kept'), { status: 0, stdout: 'rcm_application\n', stderr: '' });

    assert.match(works(compose(...renewal)), /^made in /);
    // What runs keeps the folder of the old set, which is gone: it is empty in both.
    for (const [service, folder] of [
      ['rcm-pooler', `${inside.certificates}/pooler`],
      ['rcm-api', inside.certificates],
    ] as const) {
      assert.equal(run(['exec', project.of(service), 'ls', '-A', folder]), '', service);
    }
    // So a new pooler alone is not enough: the server has no key for a new connection.
    works(compose('restart', '--no-deps', 'rcm-pooler'));
    await until('the pooler is healthy', 30, () => isHealthy(project.of('rcm-pooler')));
    await pause(3000);
    assert.equal(readiness(), 503);
    works(compose('restart', '--no-deps', 'rcm-api'));
    await until('the server is ready', 30, () => readiness() === 200);
    assert.equal(
      run(['exec', project.of('rcm-api'), 'ls', '-A', inside.certificates]),
      'authority.crt\nclient.crt\nclient.key\n',
    );

    assert.deepEqual(enters('/now'), { status: 0, stdout: 'rcm_application\n', stderr: '' });
    const old = enters('/kept');
    assert.notEqual(old.status, 0);
    assert.match(old.stderr, /alert unknown ca/, 'the pooler refuses it, not the client');
    // Its log reaches the container's a moment after its answer.
    await until('the pooler logs the old certificate', 20, () =>
      logOf(project.of('rcm-pooler')).includes('certificate verify failed'),
    );

    // Nor is a new server alone: the pooler still holds the authority of the old set.
    works(compose(...renewal));
    works(compose('restart', '--no-deps', 'rcm-api'));
    await until('the server is healthy', 30, () => isHealthy(project.of('rcm-api')));
    await pause(3000);
    assert.equal(readiness(), 503);
    works(compose('restart', '--no-deps', 'rcm-pooler'));
    await until('the server is ready', 30, () => readiness() === 200);

    // Asks all the time, and says when the answer is another one.
    const watch = start(
      'watch',
      [`--network=${shared}`],
      images.application,
      'node',
      '--input-type=module',
      '--eval',
      `let last;
     for (;;) {
       const options = { signal: AbortSignal.timeout(1000), headers: { connection: 'close' } };
       const answer = await fetch('http://rcm-api:4100/readyz', options).catch(() => null);
       const now = answer?.status ?? 0;
       if (now !== last) console.log(Date.now(), now);
       last = now;
       await new Promise((resolve) => setTimeout(resolve, 50));
     }`,
    );
    const seen = (): number[][] =>
      logOf(watch)
        .trim()
        .split('\n')
        .map((line) => line.split(' ').map(Number));
    await until('it is asked', 20, () => seen().at(-1)?.[1] === 200);

    // As the runbook has it, in one breath: how long the server is away.
    const earlier = seen().length;
    works(compose(...renewal));
    works(compose('restart', 'rcm-pooler', 'rcm-api', 'rcm-keys'));
    await until('the server is ready', 30, () => {
      const last = seen().slice(earlier).at(-1);
      return last?.[1] === 200;
    });
    const [away, back] = [seen()[earlier]?.[0] ?? 0, seen().at(-1)?.[0] ?? 0];
    t.diagnostic(`renewed in one breath, the server is away for ${String((back - away) / 1000)} s`);
    assert.ok(back - away < 20_000);
    run(['rm', '--force', watch]);
  },
);

test(
  'stack: each stops by itself inside its time, and what was there is there again [NFR-AVL]',
  limit,
  async (t) => {
    const services = [
      ['rcm-keys', 10],
      ['rcm-api', 30],
      ['rcm-pooler', 15],
      ['rcm-database', 60],
    ] as const;
    // This is about services that run, and the test before restarted them: one that is told to
    // stop while it still loads ends with another status, which the image tests hold.
    for (const [service] of services) {
      await until(`${service} is healthy`, 120, () => isHealthy(project.of(service)));
    }
    for (const [service, longest] of services) {
      const began = Date.now();
      works(compose('stop', service));
      const seconds = (Date.now() - began) / 1000;
      t.diagnostic(`${service} stopped in ${String(seconds)} s`);
      assert.equal(
        inspected(
          project.of(service),
          '{{.State.Status}} {{.State.ExitCode}} {{.State.OOMKilled}}',
        ),
        'exited 0 false',
        service,
      );
      assert.ok(seconds < longest, service);
    }
    works(compose('up', '--detach', '--wait'));
    assert.equal(works(compose('run', '--rm', 'rcm-migrate')), 'migrate: nothing to apply\n');
    assert.equal(readiness(), 200);
  },
);

test('stack: taken down, nothing of it is left [LD-169]', limit, () => {
  const left = (): string[] =>
    [
      ['container', 'ls', '--all', '--format={{.Names}}'],
      ['volume', 'ls', '--format={{.Name}}'],
      ['network', 'ls', '--format={{.Name}}'],
    ].flatMap((list) =>
      run(list)
        .split('\n')
        .filter((name) => name.startsWith(project.name)),
    );
  // Four containers, four volumes and the door.
  assert.equal(left().length, 9);
  works(compose('down', '--volumes'));
  assert.deepEqual(left(), []);
  // The network of the proxy is not of the stack, and stays.
  assert.equal(attempted(['network', 'inspect', shared]).status, 0);
});
