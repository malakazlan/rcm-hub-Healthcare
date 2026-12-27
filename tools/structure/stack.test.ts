import assert from 'node:assert/strict';
import { test } from 'node:test';
import { faultsOf } from '../deploy/stack-rules.ts';
import { stack, type Service, type Stack } from '../deploy/stack.ts';
import { readText } from './repo-files.ts';

const databaseImage =
  '${RCM_DATABASE_IMAGE:?the database image, as <registry>/<name>@sha256:<digest>}';
const applicationImage =
  '${RCM_APPLICATION_IMAGE:?the application image, as <registry>/<name>@sha256:<digest>}';

/** What the rules say of a copy of the stack in which one thing is another. */
function changed(change: (services: Record<string, Service>, copy: Stack) => void): string[] {
  const copy = structuredClone(stack);
  change(copy.services, copy);
  return faultsOf(copy);
}
/** A service of a copy; what is set on it need not be what the type allows. */
const at = (services: Record<string, Service>, name: string): Record<string, unknown> => {
  const service = services[name];
  assert.ok(service, name);
  return service as unknown as Record<string, unknown>;
};
/** The same change in every service, one at a time: each fails, by its own name. */
function everyService(key: string, value: unknown, reason: string): void {
  for (const name of Object.keys(stack.services)) {
    const found = changed((services) => {
      if (value === undefined) Reflect.deleteProperty(at(services, name), key);
      else at(services, name)[key] = value;
    });
    assert.ok(found.includes(`${name}: ${reason}`), `${name} ${key}: ${found.join('; ')}`);
  }
}
/** One more service, right in everything but what it is given here. */
const added = (more: Record<string, unknown>): string[] =>
  changed((services) => {
    const { volumes, environment, command, ...rest } = at(services, 'check');
    assert.ok(volumes && environment && command);
    services.extra = { ...rest, ...more } as unknown as Service;
  });

test('stack: it breaks none of its rules, and a service that is right may be added [NFR-SEC]', () => {
  assert.deepEqual(faultsOf(stack), []);
  assert.deepEqual(added({}), []);
  assert.deepEqual(Object.keys(stack.services), [
    'database',
    'pooler',
    'api',
    'certificates',
    'roles',
    'migrate',
    'check',
  ]);
});

test('stack: every image is named by a digest that is given, and by nothing else [LD-15/121]', () => {
  const images = Object.fromEntries(
    Object.entries(stack.services).map(([name, { image }]) => [name, image]),
  );
  assert.deepEqual(images, {
    database: databaseImage,
    pooler: databaseImage,
    api: applicationImage,
    certificates: databaseImage,
    roles: applicationImage,
    migrate: applicationImage,
    check: applicationImage,
  });
  const reason = 'its image is not one of the two that are given';
  for (const image of [
    'postgres:18',
    'postgres',
    `postgres@sha256:${'a'.repeat(64)}`,
    '${RCM_DATABASE_IMAGE}',
    '${RCM_DATABASE_IMAGE:-postgres:18}',
    '${RCM_DATABASE_IMAGE-postgres}',
    '${RCM_DATABASE_IMAGE}:latest',
    `${databaseImage}:1`,
    '${RCM_OTHER_IMAGE:?name it}',
    undefined,
  ]) {
    everyService('image', image, reason);
  }
  everyService('build', '.', '"build" is not a line that a service may have');
  everyService('pull_policy', 'always', '"pull_policy" is not a line that a service may have');
});

test('stack: each container is held as the rules ask [NFR-SEC]', () => {
  const held = 'it is not held as the others are: ';
  const line = (key: string): string => `"${key}" is not a line that a service may have`;

  // Not root, but for the one that sets owners.
  for (const user of [undefined, '0', '0:0', '0:1100', '00:1100', '1000:0', 'node:root']) {
    everyService('user', user, 'it runs as root, or as nobody that is named');
  }
  for (const name of Object.keys(stack.services)) {
    assert.deepEqual(
      changed((services) => (at(services, name).user = 'root')),
      name === 'certificates' ? [] : [`${name}: it runs as root, or as nobody that is named`],
    );
  }
  assert.deepEqual(added({ user: 'root' }), ['extra: it runs as root, or as nobody that is named']);

  // A limit of memory and of processes.
  const noMemory = 'its memory has no limit in megabytes';
  for (const limit of [undefined, '0m', '', '-1', '1200', '1g', 1200]) {
    everyService('mem_limit', limit, noMemory);
  }
  assert.deepEqual(added({ mem_limit: undefined }), [`extra: ${noMemory}`]);
  for (const limit of [undefined, 0, -1, 201, '100', 1.5]) {
    everyService('pids_limit', limit, 'its processes have no limit from 1 to 200');
  }

  // No right to spare.
  for (const [key, values] of [
    ['cap_drop', [undefined, [], ['NET_RAW'], ['ALL', 'NET_RAW']]],
    [
      'security_opt',
      [
        undefined,
        [],
        ['no-new-privileges:false'],
        ['no-new-privileges:true', 'seccomp=unconfined'],
      ],
    ],
    ['ipc', [undefined, 'host', 'shareable', 'service:database']],
    ['logging', [undefined, {}, { options: { 'max-size': '10m' } }, { driver: 'none' }]],
  ] as const) {
    for (const value of values) everyService(key, value, `${held}${key}`);
  }
  assert.deepEqual(stack.services.certificates?.cap_add, ['CHOWN', 'DAC_OVERRIDE']);
  for (const capabilities of [['CHOWN'], ['ALL'], ['CHOWN', 'DAC_OVERRIDE', 'FOWNER']]) {
    everyService('cap_add', capabilities, 'it has a capability that is not its own');
  }
  assert.deepEqual(added({ cap_add: ['CHOWN', 'DAC_OVERRIDE'] }), [
    'extra: it has a capability that is not its own',
  ]);

  // Nothing written but where it is said.
  for (const name of Object.keys(stack.services)) {
    const found = changed((services) => (at(services, name).read_only = false));
    assert.deepEqual(found, name === 'database' ? [] : [`${name}: its files can be written`]);
  }
  everyService('tmpfs', ['/tmp'], 'a place in memory has no size, or no path');
  everyService('tmpfs', ['/tmp:size=16m,exec'], 'a place in memory has no size, or no path');
  for (const name of ['pooler', 'certificates']) {
    for (const places of [undefined, ['/var/lib/postgresql:size=4k'], ['/tmp:size=4k,ro']]) {
      assert.deepEqual(
        changed((services) => (at(services, name).tmpfs = places)),
        [`${name}: the volume that its image declares is on the disk, and open`],
      );
    }
  }

  // No port, no host, no way to more: whatever is not on the list of lines is refused.
  for (const key of ['ports', 'expose', 'privileged', 'devices', 'pid', 'userns_mode', 'cgroup']
    .concat(['entrypoint', 'env_file', 'extends', 'group_add', 'sysctls', 'secrets', 'configs'])
    .concat(['deploy', 'container_name', 'extra_hosts', 'links', 'volumes_from', 'pre_start'])) {
    everyService(key, ['4100:4100'], line(key));
  }
  const strange = 'it mounts something else than a volume of the stack';
  for (const mount of [
    { type: 'bind', source: '/', target: '/host' },
    { type: 'bind', source: '/var/run/docker.sock', target: '/var/run/docker.sock' },
    { type: 'bind', source: 'data', target: '/var/lib/postgresql', read_only: true },
    { type: 'volume', source: '/srv', target: '/srv' },
    { type: 'volume', source: 'other', target: '/other' },
    { type: 'volume', target: '/nameless' },
    '/var/run/docker.sock:/var/run/docker.sock',
  ]) {
    everyService('volumes', [mount], strange);
  }
  assert.deepEqual(
    changed((_, copy) => {
      copy.volumes.data = { driver_opts: { type: 'none', o: 'bind', device: '/' } } as never;
    }),
    ['the volumes are not the three that are named, each without a word more'],
  );
  assert.deepEqual(
    changed((_, copy) => (copy.volumes.more = {})),
    ['the volumes are not the three that are named, each without a word more'],
  );
  assert.deepEqual(
    changed((_, copy) => Object.assign(copy, { include: ['other.yaml'] })),
    ['"include" is not a part of the file'],
  );
});

test("stack: the door's network has two members, and the database has none [ADR-031]", () => {
  const { database, pooler, api } = stack.services;
  assert.equal(database?.network_mode, 'none');
  assert.equal(database.networks, undefined);
  assert.deepEqual(pooler?.networks, { door: { aliases: ['rcm-pooler'] } });
  assert.deepEqual(api?.networks, { door: {}, proxy: {} });
  assert.deepEqual(stack.networks, {
    door: { internal: true },
    proxy: {
      external: true,
      name: '${RCM_PROXY_NETWORK:?the name of the network that the proxy is on}',
    },
  });

  const third = (name: string): string => `${name}: it is on a network that is not its own`;
  assert.deepEqual(added({ network_mode: undefined, networks: { door: {} } }), [third('extra')]);
  assert.deepEqual(added({ network_mode: undefined, networks: { proxy: {} } }), [third('extra')]);
  const nameless = 'it says neither its networks nor that it has none';
  assert.deepEqual(added({ network_mode: undefined }), [`extra: ${nameless}`]);
  assert.deepEqual(added({ network_mode: 'host' }), [`extra: ${nameless}`]);
  assert.deepEqual(added({ network_mode: 'service:database' }), [`extra: ${nameless}`]);
  assert.deepEqual(added({ networks: {} }), [`extra: ${nameless}`]);
  for (const name of Object.keys(stack.services)) {
    const networks = { door: {}, proxy: {} };
    const found = changed((services) => {
      Object.assign(at(services, name), { networks });
      Reflect.deleteProperty(at(services, name), 'network_mode');
    });
    assert.deepEqual(found, name === 'api' ? [] : [third(name)], name);
  }
  assert.deepEqual(
    changed((services) => (at(services, 'pooler').networks = { door: {} })),
    [],
    'its other name is a matter of the address, which the start of the stack proves',
  );
  assert.deepEqual(
    changed((services) => (at(services, 'api').networks = { proxy: {} })),
    [third('api')],
  );
  assert.deepEqual(
    changed((services) => (at(services, 'database').network_mode = 'bridge')),
    [`database: ${nameless}`],
  );

  const open = 'the networks are not the closed door and the one of the proxy';
  for (const door of [{}, { internal: false }, { internal: true, attachable: true }]) {
    assert.deepEqual(
      changed((_, copy) => (copy.networks.door = door as never)),
      [open],
    );
  }
  assert.deepEqual(
    changed((_, copy) => (copy.networks.proxy = { external: true, name: 'proxy' })),
    [open],
  );
  assert.deepEqual(
    changed((_, copy) => (copy.networks.default = { internal: true })),
    [open],
  );
});

test("stack: a process sees its own keys and no other's [LD-171]", () => {
  const mounts = Object.fromEntries(
    Object.entries(stack.services).map(([name, { volumes = [] }]) => [
      name,
      volumes.map(
        ({ source, target, read_only: isClosed, volume }) =>
          `${source}${volume ? `/${volume.subpath}` : ''} ${target}${isClosed ? ' closed' : ''}`,
      ),
    ]),
  );
  const socket = 'socket /run/rcm/socket closed';
  assert.deepEqual(mounts, {
    database: ['data /var/lib/postgresql', 'socket /run/rcm/socket'],
    pooler: [socket, 'certificates/pooler /run/rcm/certificates/pooler closed'],
    api: ['certificates/rcm_application /run/rcm/certificates closed'],
    certificates: ['certificates /run/rcm/certificates'],
    roles: [socket],
    migrate: [socket],
    check: [socket],
  });

  const target = '/run/rcm/certificates';
  const folder = (subpath: string, isClosed = true): Record<string, unknown> => ({
    type: 'volume',
    source: 'certificates',
    target,
    read_only: isClosed,
    volume: { subpath },
  });
  const whole = { type: 'volume', source: 'certificates', target };
  const foreign = 'it mounts certificates that are not its own, or can write them';
  const own = 'rcm_application';
  assert.deepEqual(
    changed((services) => (at(services, 'api').volumes = [folder(own)])),
    [],
  );
  for (const mount of [
    folder('pooler'),
    folder('rcm_emergency'),
    folder('.'),
    folder('rcm_application/..'),
    folder('current/pooler'),
    folder(own, false),
    { ...folder(own), read_only: undefined },
    { ...whole, read_only: true },
    { ...whole, volume: { nocopy: true } },
    { ...whole, volume: { subpath: own, nocopy: true } },
  ]) {
    assert.deepEqual(
      changed((services) => (at(services, 'api').volumes = [mount])),
      [`api: ${foreign}`],
      JSON.stringify(mount),
    );
  }
  const nameless = { ...whole, read_only: true, volume: { subpath: undefined } };
  for (const mount of [folder(own), folder('pooler'), whole, nameless]) {
    assert.deepEqual(added({ volumes: [mount] }), [`extra: ${foreign}`]);
  }
  assert.deepEqual(
    changed((services) => (at(services, 'certificates').volumes = [folder('pooler', false)])),
    [`certificates: ${foreign}`],
  );

  // The socket and the data are the way to the database: only who knocks there has them.
  const mounted = (source: string): Record<string, unknown> => ({
    type: 'volume',
    source,
    target: `/${source}`,
    read_only: true,
  });
  for (const source of ['socket', 'data']) {
    const reason = `it mounts "${source}", which is not for it, or can write it`;
    assert.deepEqual(added({ volumes: [mounted(source)] }), [`extra: ${reason}`]);
    assert.deepEqual(
      changed((services) => (at(services, 'api').volumes = [folder(own), mounted(source)])),
      [`api: ${reason}`],
    );
  }
  for (const name of ['pooler', 'roles', 'migrate', 'check']) {
    assert.deepEqual(
      changed((services) => {
        for (const mount of services[name]?.volumes ?? []) {
          if (mount.source === 'socket') Reflect.deleteProperty(mount, 'read_only');
        }
      }),
      [`${name}: it mounts "socket", which is not for it, or can write it`],
    );
  }
});

test('stack: the limits add up to what the plan allows [08-5]', () => {
  const limits = Object.fromEntries(
    Object.entries(stack.services).map(([name, service]) => [
      name,
      [service.mem_limit, service.pids_limit, service.profiles?.join() ?? 'always'],
    ]),
  );
  assert.deepEqual(limits, {
    database: ['1200m', 200, 'always'],
    pooler: ['128m', 100, 'always'],
    api: ['256m', 100, 'always'],
    certificates: ['128m', 100, 'release'],
    roles: ['256m', 100, 'release'],
    migrate: ['256m', 100, 'release'],
    check: ['256m', 100, 'release'],
  });
  const reason = 'the containers that stay may use more than 1600 MB together';
  const with_ = (limit: string): string[] =>
    changed((services) => (at(services, 'database').mem_limit = limit));
  assert.deepEqual(with_('1216m'), []);
  assert.deepEqual(with_('1217m'), [reason]);
  // A service that is started by a plain `up` counts, whatever it is called.
  assert.ok(added({ profiles: undefined, restart: 'unless-stopped' }).includes(reason));
});

test('stack: each is given longer to stop than it takes [NFR-AVL]', () => {
  const given = ['database', 'pooler', 'api'].map(
    (name) => stack.services[name]?.stop_grace_period,
  );
  assert.deepEqual(given, ['60s', '15s', '30s']);
  for (const [name, own] of [
    ['database', 30],
    ['pooler', 10],
    ['api', 23],
  ] as const) {
    const reason = `${name}: it is ended by force before its own ${String(own)} s are over`;
    for (const period of [`${String(own)}s`, '1s', undefined, '1m', 60, '']) {
      assert.deepEqual(
        changed((services) => (at(services, name).stop_grace_period = period)),
        [reason],
        String(period),
      );
    }
    assert.deepEqual(
      changed((services) => (at(services, name).stop_grace_period = `${String(own + 1)}s`)),
      [],
    );
  }
  assert.ok(
    added({ profiles: undefined, restart: 'unless-stopped', stop_grace_period: '60s' }).includes(
      'extra: how long it takes to stop is not written down',
    ),
  );
});

test('stack: a plain `up` starts none of the commands, and nothing before what it needs [LD-169]', () => {
  const started = Object.fromEntries(
    Object.entries(stack.services).map(([name, { profiles, restart, depends_on: needs }]) => [
      name,
      [profiles ?? [], restart, needs ?? {}],
    ]),
  );
  const command = [['release'], 'no', {}];
  assert.deepEqual(started, {
    database: [[], 'unless-stopped', {}],
    pooler: [[], 'unless-stopped', { database: { condition: 'service_healthy' } }],
    api: [[], 'unless-stopped', { pooler: { condition: 'service_healthy' } }],
    certificates: command,
    roles: command,
    migrate: command,
    check: command,
  });
  const reason = 'it is neither a command that runs once nor a container that stays';
  for (const name of ['certificates', 'roles', 'migrate', 'check']) {
    for (const profiles of [undefined, [], ['other'], ['release', 'other']]) {
      const found = changed((services) => (at(services, name).profiles = profiles));
      assert.ok(found.includes(`${name}: ${reason}`), `${name}: ${found.join('; ')}`);
    }
  }
  for (const restart of [undefined, 'no', 'always', 'on-failure']) {
    for (const name of ['database', 'pooler', 'api']) {
      assert.deepEqual(
        changed((services) => (at(services, name).restart = restart)),
        [`${name}: ${reason}`],
      );
    }
  }
  assert.deepEqual(added({ restart: 'unless-stopped' }), [`extra: ${reason}`]);
});

test('stack: it holds no secret, and asks for four values that are none [NFR-SEC]', () => {
  const variables = [...JSON.stringify(stack).matchAll(/\$\{(\w+)/g)].map(([, name]) => name);
  assert.deepEqual([...new Set(variables)].sort(), [
    'RCM_APPLICATION_IMAGE',
    'RCM_BUILD',
    'RCM_DATABASE_IMAGE',
    'RCM_PROXY_NETWORK',
  ]);
  assert.deepEqual(stack.services.api?.environment, {
    BUILD: '${RCM_BUILD:?the commit that the images are built from}',
    RCM_DATABASE_CONNECTIONS: '10',
    RCM_DATABASE_URL:
      'postgres://rcm_application@rcm-pooler:6432/rcm?sslmode=verify-full' +
      '&sslrootcert=/run/rcm/certificates/authority.crt' +
      '&sslcert=/run/rcm/certificates/client.crt' +
      '&sslkey=/run/rcm/certificates/client.key',
  });
  const reason = 'its settings hold a secret, or a value that is not one of the four';
  const word = ['pass', 'word'].join('');
  for (const environment of [
    { RCM_BUILD: '${RCM_BUILD}' },
    { X: '${RCM_BUILD:-dev}' },
    { X: '$RCM_BUILD' },
    { X: '${HOME:?x}' },
    { [`POSTGRES_${word.toUpperCase()}`]: 'x' },
    { SIGNING_KEY: 'x' },
    { X: `postgres://someone:${word}@rcm-pooler/rcm` },
    { X: `postgres://someone@rcm-pooler/rcm?${word}=x` },
    { X: 'postgres://someone:else@rcm-pooler/rcm' },
    { X: 1 },
  ]) {
    everyService('environment', environment, reason);
  }
  everyService('command', ['echo', '$HOME'], 'its command is not a list of plain words');
  everyService('command', 'rcm-database', 'its command is not a list of plain words');
});

test('stack: each runs the program that it is named for, as the user that the pins give [LD-171]', () => {
  const { users, groups } = JSON.parse(readText('deploy/database/pins.json')) as {
    users: Record<string, number>;
    groups: Record<string, number>;
  };
  const socketOf = (user: string): string => `${String(users[user])}:${String(groups.rcm_socket)}`;
  const command = (word: string): string => `node packages/schema/src/command.ts ${word}`;
  const who = Object.fromEntries(
    Object.entries(stack.services).map(([name, service]) => [
      name,
      [service.user, service.command?.join(' ')],
    ]),
  );
  assert.deepEqual([users.postgres, users.rcm_release, groups.rcm_socket], [999, 1102, 1100]);
  assert.deepEqual(who, {
    database: ['postgres', 'rcm-database'],
    pooler: ['pgbouncer', 'rcm-pooler'],
    api: ['node', undefined],
    certificates: [
      'root',
      'rcm-certificates /run/rcm/certificates --pooler-names rcm-pooler' +
        ' --owner rcm_application=1000 --owner rcm_emergency=1103',
    ],
    roles: [socketOf('postgres'), command('roles')],
    migrate: [socketOf('rcm_release'), command('migrate')],
    check: [socketOf('postgres'), command('check')],
  });
  // Every role of the pooler has an owner, and nobody of the images is the second one.
  const roles = [...readText('deploy/database/pgbouncer_users.txt').matchAll(/^"(\w+)"/gm)];
  assert.deepEqual(
    roles.map(([, name]) => name),
    ['rcm_application', 'rcm_emergency'],
  );
  assert.ok(![...Object.values(users), ...Object.values(groups), 1000].includes(1103));

  const socket = '/run/rcm/socket';
  const superuser = {
    RCM_DATABASE_SUPERUSER_URL: `postgres://postgres@localhost/rcm?host=${socket}`,
  };
  assert.deepEqual(stack.services.roles?.environment, superuser);
  assert.deepEqual(stack.services.check?.environment, superuser);
  assert.deepEqual(stack.services.migrate?.environment, {
    RCM_DATABASE_MIGRATION_URL: `postgres://rcm_migration@localhost/rcm?host=${socket}`,
  });
});
