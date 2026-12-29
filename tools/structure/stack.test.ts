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
    const { volumes, environment, command, ...rest } = at(services, 'rcm-check');
    assert.ok(volumes && environment && command);
    services['rcm-extra'] = { ...rest, ...more } as unknown as Service;
  });

test('stack: it breaks none of its rules, and a service that is right may be added [NFR-SEC]', () => {
  assert.deepEqual(faultsOf(stack), []);
  assert.deepEqual(added({}), []);
  assert.deepEqual(Object.keys(stack.services), [
    'rcm-database',
    'rcm-pooler',
    'rcm-api',
    'rcm-keys',
    'rcm-certificates',
    'rcm-keyroot',
    'rcm-roles',
    'rcm-migrate',
    'rcm-operations',
    'rcm-check',
    'rcm-tables',
    'rcm-keyroles',
    'rcm-keymigrate',
    'rcm-keycheck',
    'rcm-keyinit',
  ]);
});

test('stack: each has a name that no neighbour has [ADR-031]', () => {
  // Compose makes the name of a service its name on every network that it joins, and one of
  // those is shared: two that answer to one name there take each other's calls.
  for (const name of ['api', 'pooler', 'rcm', 'rcm-', 'rcm_api', 'x-rcm-api', 'RCM-api']) {
    const found = changed((services) => {
      services[name] = structuredClone(at(services, 'rcm-check')) as unknown as Service;
      Object.assign(services[name], {
        volumes: undefined,
        environment: undefined,
        command: undefined,
      });
    });
    assert.deepEqual(found, [`${name}: its name does not start with rcm-`]);
  }
});

test('stack: every image is named by a digest that is given, and by nothing else [LD-15/121]', () => {
  const images = Object.fromEntries(
    Object.entries(stack.services).map(([name, { image }]) => [name, image]),
  );
  assert.deepEqual(images, {
    'rcm-database': databaseImage,
    'rcm-pooler': databaseImage,
    'rcm-api': applicationImage,
    'rcm-keys': applicationImage,
    'rcm-certificates': databaseImage,
    'rcm-keyroot': applicationImage,
    'rcm-roles': applicationImage,
    'rcm-migrate': applicationImage,
    'rcm-operations': applicationImage,
    'rcm-tables': applicationImage,
    'rcm-check': applicationImage,
    'rcm-keyroles': applicationImage,
    'rcm-keymigrate': applicationImage,
    'rcm-keycheck': applicationImage,
    'rcm-keyinit': applicationImage,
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

  // Not root, but for the two that set owners.
  for (const user of [undefined, '0', '0:0', '0:1100', '00:1100', '1000:0', 'node:root']) {
    everyService('user', user, 'it runs as root, or as nobody that is named');
  }
  for (const name of Object.keys(stack.services)) {
    assert.deepEqual(
      changed((services) => (at(services, name).user = 'root')),
      name === 'rcm-certificates' || name === 'rcm-keyroot'
        ? []
        : [
            `${name}: it runs as root, or as nobody that is named`,
            `${name}: it runs as another user than its own`,
          ],
    );
  }
  assert.deepEqual(added({ user: 'root' }), [
    'rcm-extra: it runs as root, or as nobody that is named',
  ]);

  // Each has one user, and a command another right with another: the superuser's number is not
  // the migration's.
  const own = {
    'rcm-database': 'postgres',
    'rcm-pooler': 'pgbouncer',
    'rcm-api': 'node',
    'rcm-keys': '1105:1105',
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
  for (const [name, user] of Object.entries(own)) {
    for (const other of ['999:1100', '1102:1100', '1104:1100', '1105:1105', '1000:1000', 'node']) {
      assert.deepEqual(
        changed((services) => (at(services, name).user = other)),
        other === user ? [] : [`${name}: it runs as another user than its own`],
      );
    }
  }

  // A limit of memory and of processes.
  const noMemory = 'its memory has no limit in megabytes';
  for (const limit of [undefined, '0m', '', '-1', '1200', '1g', 1200]) {
    everyService('mem_limit', limit, noMemory);
  }
  assert.deepEqual(added({ mem_limit: undefined }), [`rcm-extra: ${noMemory}`]);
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
  assert.deepEqual(stack.services['rcm-certificates']?.cap_add, ['CHOWN', 'DAC_OVERRIDE']);
  assert.deepEqual(stack.services['rcm-keyroot']?.cap_add, ['CHOWN']);
  for (const capabilities of [['DAC_OVERRIDE'], ['ALL'], ['CHOWN', 'DAC_OVERRIDE', 'FOWNER']]) {
    everyService('cap_add', capabilities, 'it has a capability that is not its own');
  }
  for (const name of Object.keys(stack.services)) {
    const found = changed((services) => (at(services, name).cap_add = ['CHOWN']));
    const isOwn = name === 'rcm-keyroot';
    assert.deepEqual(found, isOwn ? [] : [`${name}: it has a capability that is not its own`]);
  }
  assert.deepEqual(added({ cap_add: ['CHOWN', 'DAC_OVERRIDE'] }), [
    'rcm-extra: it has a capability that is not its own',
  ]);

  // Nothing written but where it is said.
  for (const name of Object.keys(stack.services)) {
    const found = changed((services) => (at(services, name).read_only = false));
    assert.deepEqual(found, name === 'rcm-database' ? [] : [`${name}: its files can be written`]);
  }
  for (const value of ['true', 'yes', 1, null, undefined]) {
    everyService('read_only', value, 'it does not say whether its files are closed');
  }
  const inMemory = Object.fromEntries(
    Object.entries(stack.services).map(([name, service]) => [
      name,
      [service.tmpfs ?? [], service.shm_size ?? 'as Docker has it'],
    ]),
  );
  const noData = '/var/lib/postgresql:size=4k,ro';
  assert.deepEqual(inMemory, {
    // PostgreSQL shares memory between its processes there.
    'rcm-database': [[], 'as Docker has it'],
    'rcm-pooler': [[noData], '1m'],
    'rcm-api': [['/tmp:size=16m'], '1m'],
    // It writes no file.
    'rcm-keys': [[], '1m'],
    // The key of the authority is there while the certificates are made.
    'rcm-certificates': [[noData], 'as Docker has it'],
    'rcm-keyroot': [[], 'as Docker has it'],
    'rcm-roles': [[], 'as Docker has it'],
    'rcm-migrate': [[], 'as Docker has it'],
    'rcm-operations': [[], 'as Docker has it'],
    'rcm-tables': [[], 'as Docker has it'],
    'rcm-check': [[], 'as Docker has it'],
    'rcm-keyroles': [[], 'as Docker has it'],
    'rcm-keymigrate': [[], 'as Docker has it'],
    'rcm-keycheck': [[], 'as Docker has it'],
    'rcm-keyinit': [[], 'as Docker has it'],
  });
  const places = 'its places in memory are not the ones that are written down';
  for (const other of [
    ['/tmp'],
    ['/tmp:size=16m,exec'],
    ['/tmp:size=17m'],
    ['/run:size=16m'],
    [noData.replace(',ro', '')],
    [noData, '/tmp:size=16m'],
    '/tmp:size=16m',
  ]) {
    everyService('tmpfs', other, places);
  }
  assert.deepEqual(added({ tmpfs: ['/tmp:size=1m'] }), [`rcm-extra: ${places}`]);
  assert.deepEqual(
    changed((services) => (at(services, 'rcm-api').tmpfs = undefined)),
    [`rcm-api: ${places}`],
  );
  const declared = 'the volume that its image declares is on the disk, and open';
  for (const name of ['rcm-pooler', 'rcm-certificates']) {
    for (const other of [undefined, ['/var/lib/postgresql:size=4k'], ['/tmp:size=4k,ro']]) {
      assert.deepEqual(
        changed((services) => (at(services, name).tmpfs = other)),
        [`${name}: ${places}`, `${name}: ${declared}`],
      );
    }
  }
  assert.deepEqual(added({ image: databaseImage }), [`rcm-extra: ${declared}`]);
  const shared = 'its shared memory is not the size that is written down';
  for (const size of ['2m', '64m', '1g', 1]) everyService('shm_size', size, shared);
  for (const name of ['rcm-pooler', 'rcm-api', 'rcm-keys']) {
    assert.deepEqual(
      changed((services) => (at(services, name).shm_size = undefined)),
      [`${name}: ${shared}`],
    );
  }

  // No port, no host, no way to more: whatever is not on the list of lines is refused.
  for (const key of ['ports', 'expose', 'privileged', 'devices', 'pid', 'userns_mode', 'cgroup']
    .concat(['tty', 'env_file', 'extends', 'group_add', 'sysctls', 'secrets', 'configs'])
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
    ['the volumes are not the four that are named, each without a word more'],
  );
  assert.deepEqual(
    changed((_, copy) => (copy.volumes.more = {})),
    ['the volumes are not the four that are named, each without a word more'],
  );
  assert.deepEqual(
    changed((_, copy) => Object.assign(copy, { include: ['other.yaml'] })),
    ['"include" is not a part of the file'],
  );
});

test("stack: only the server and the key service are on the door's network beside the pooler [ADR-031, LD-190]", () => {
  const { 'rcm-database': database, 'rcm-pooler': pooler, 'rcm-api': api } = stack.services;
  const members = Object.entries(stack.services).filter(([, { networks = {} }]) => networks.door);
  // The last is there while it runs.
  assert.deepEqual(
    members.map(([name]) => name),
    ['rcm-pooler', 'rcm-api', 'rcm-keys', 'rcm-keyinit'],
  );
  for (const name of ['rcm-keys', 'rcm-keyinit']) {
    assert.deepEqual(stack.services[name]?.networks, { door: {} });
    for (const networks of [
      { proxy: {} },
      { door: {}, proxy: {} },
      { door: {}, other: {} },
      { door: {}, proxy: {}, default: {}, other: {} },
    ]) {
      assert.deepEqual(
        changed((services) => (at(services, name).networks = networks)),
        [`${name}: it is on a network that is not its own`],
      );
    }
  }
  assert.equal(database?.network_mode, 'none');
  assert.equal(database.networks, undefined);
  assert.deepEqual(pooler?.networks, { door: {} });
  assert.deepEqual(api?.networks, { door: {}, proxy: {} });
  assert.deepEqual(stack.networks, {
    door: { internal: true },
    proxy: {
      external: true,
      name: '${RCM_PROXY_NETWORK:?the name of the network that the proxy is on}',
    },
  });

  const waits = 'it waits for something else than a service that is healthy, or done';
  for (const needs of [
    { 'rcm-database': { condition: 'service_started' } },
    { 'rcm-database': {} },
    { 'rcm-database': { condition: 'service_healthy', required: false } },
    { 'rcm-database': null },
    ['rcm-database'],
  ]) {
    everyService('depends_on', needs, waits);
  }
  const done = { 'rcm-roles': { condition: 'service_completed_successfully' } };
  assert.deepEqual(added({ depends_on: done }), []);

  const third = (name: string): string => `${name}: it is on a network that is not its own`;
  assert.deepEqual(added({ network_mode: undefined, networks: { door: {} } }), [
    third('rcm-extra'),
  ]);
  assert.deepEqual(added({ network_mode: undefined, networks: { proxy: {} } }), [
    third('rcm-extra'),
  ]);
  const nameless = 'it says neither its networks nor that it has none';
  assert.deepEqual(added({ network_mode: undefined }), [`rcm-extra: ${nameless}`]);
  assert.deepEqual(added({ network_mode: 'host' }), [`rcm-extra: ${nameless}`]);
  assert.deepEqual(added({ network_mode: 'service:database' }), [`rcm-extra: ${nameless}`]);
  assert.deepEqual(added({ networks: {} }), [`rcm-extra: ${nameless}`]);
  for (const name of Object.keys(stack.services)) {
    const networks = { door: {}, proxy: {} };
    const found = changed((services) => {
      Object.assign(at(services, name), { networks });
      Reflect.deleteProperty(at(services, name), 'network_mode');
    });
    assert.deepEqual(found, name === 'rcm-api' ? [] : [third(name)], name);
  }
  // Whoever has a second name on a network answers for somebody else there.
  for (const more of [{ aliases: ['database'] }, { aliases: [] }, { gw_priority: 1 }, null]) {
    assert.deepEqual(
      changed((services) => (at(services, 'rcm-api').networks = { door: {}, proxy: more })),
      ['rcm-api: it is on a network under another name than its own'],
    );
  }
  assert.deepEqual(
    changed((services) => (at(services, 'rcm-api').networks = { proxy: {} })),
    [third('rcm-api')],
  );
  assert.deepEqual(
    changed((services) => (at(services, 'rcm-database').network_mode = 'bridge')),
    [`rcm-database: ${nameless}`],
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
    'rcm-database': ['data /var/lib/postgresql', 'socket /run/rcm/socket'],
    'rcm-pooler': [socket, 'certificates/pooler /run/rcm/certificates/pooler closed'],
    'rcm-api': [
      'certificates/rcm_application /run/rcm/certificates closed',
      'certificates/id_api /run/rcm/identity closed',
    ],
    'rcm-keys': [
      'certificates/rcm_key_service /run/rcm/certificates closed',
      'certificates/keys /run/rcm/keys closed',
      'root /run/rcm/root closed',
    ],
    'rcm-certificates': ['certificates /run/rcm/certificates'],
    'rcm-keyroot': ['root /run/rcm/root'],
    'rcm-roles': [socket],
    'rcm-migrate': [socket],
    'rcm-operations': [socket],
    'rcm-tables': [socket],
    'rcm-check': [socket],
    'rcm-keyroles': [socket],
    'rcm-keymigrate': [socket],
    'rcm-keycheck': [socket],
    'rcm-keyinit': [
      'certificates/rcm_key_service /run/rcm/certificates closed',
      'root /run/rcm/root closed',
    ],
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
    changed((services) => (at(services, 'rcm-api').volumes = [folder(own)])),
    [],
  );
  for (const mount of [
    folder('pooler'),
    folder('rcm_emergency'),
    folder('rcm_key_service'),
    folder('keys'),
    // Its own, in the place of the other.
    folder('id_api'),
    { ...folder(own), target: '/run/rcm/identity' },
    { ...folder(own), target: '/run/rcm/keys' },
    folder('.'),
    folder('rcm_application/..'),
    folder('current/pooler'),
    folder(own, false),
    { ...folder(own), read_only: undefined },
    { ...whole, read_only: true },
    { ...whole, volume: { nocopy: true } },
    { ...folder(own), read_only: 'true' },
    { ...whole, volume: { subpath: own, nocopy: true } },
  ]) {
    assert.deepEqual(
      changed((services) => (at(services, 'rcm-api').volumes = [mount])),
      [`rcm-api: ${foreign}`],
      JSON.stringify(mount),
    );
  }
  const nameless = { ...whole, read_only: true, volume: { subpath: undefined } };
  for (const mount of [folder(own), folder('pooler'), whole, nameless]) {
    assert.deepEqual(added({ volumes: [mount] }), [`rcm-extra: ${foreign}`]);
  }
  assert.deepEqual(
    changed((services) => (at(services, 'rcm-certificates').volumes = [folder('pooler', false)])),
    [`rcm-certificates: ${foreign}`],
  );

  // The door of the keys, the key service at the pooler, and the server at that door: each
  // folder is of one process, and the second of its one-time step as well.
  const holders: Record<string, [string, ...string[]]> = {
    rcm_key_service: ['/run/rcm/certificates', 'rcm-keys', 'rcm-keyinit'],
    keys: ['/run/rcm/keys', 'rcm-keys'],
    id_api: ['/run/rcm/identity', 'rcm-api'],
  };
  for (const [subpath, [place, ...allowed]] of Object.entries(holders)) {
    for (const name of Object.keys(stack.services)) {
      const with_ = (mount: Record<string, unknown>): string[] =>
        changed((services) => (at(services, name).volumes = [mount])).filter((fault) =>
          fault.includes(foreign),
        );
      const mount = { ...folder(subpath), target: place };
      const fault = [`${name}: ${foreign}`];
      assert.deepEqual(with_(mount), allowed.includes(name) ? [] : fault, `${name} ${subpath}`);
      assert.deepEqual(with_({ ...mount, read_only: false }), fault, `${name} ${subpath}`);
    }
  }

  // The root: one step writes it, two read it, and nobody else sees it.
  for (const name of Object.keys(stack.services)) {
    const isMaker = name === 'rcm-keyroot';
    const isReader = name === 'rcm-keys' || name === 'rcm-keyinit';
    for (const isClosed of [true, false, undefined, 'true']) {
      const mount = {
        type: 'volume',
        source: 'root',
        target: '/run/rcm/root',
        read_only: isClosed,
      };
      const isRight = isMaker || (isReader && isClosed === true);
      assert.deepEqual(
        changed((services) => (at(services, name).volumes = [mount])).filter((fault) =>
          fault.includes('"root"'),
        ),
        isRight ? [] : [`${name}: it mounts "root", which is not for it, or can write it`],
        `${name} ${String(isClosed)}`,
      );
    }
  }

  // The socket and the data are the way to the database: only who knocks there has them.
  const mounted = (source: string): Record<string, unknown> => ({
    type: 'volume',
    source,
    target: source === 'data' ? '/var/lib/postgresql' : `/run/rcm/${source}`,
    read_only: true,
  });
  for (const source of ['socket', 'data']) {
    const reason = `it mounts "${source}", which is not for it, or can write it`;
    assert.deepEqual(added({ volumes: [mounted(source)] }), [`rcm-extra: ${reason}`]);
    assert.deepEqual(
      changed((services) => (at(services, 'rcm-api').volumes = [folder(own), mounted(source)])),
      [`rcm-api: ${reason}`],
    );
  }
  // Over another folder of the image, a volume is another program or another setting.
  const elsewhere = 'it mounts a volume at another place, or with a word that is not known';
  for (const [name, { volumes = [] }] of Object.entries(stack.services)) {
    volumes.forEach((mount, index) => {
      for (const more of [
        { target: '/usr/local/bin' },
        { target: '/etc/rcm' },
        { target: `${mount.target}/..` },
        { target: undefined },
        { bind: { propagation: 'shared' } },
        { tmpfs: { size: 1 } },
        { consistency: 'cached' },
        ...(mount.source === 'certificates' ? [] : [{ volume: { nocopy: true } }]),
      ]) {
        assert.deepEqual(
          changed((services) => {
            Object.assign(services[name]?.volumes?.[index] ?? {}, more);
          }),
          [`${name}: ${elsewhere}`],
          `${name} ${JSON.stringify(more)}`,
        );
      }
    });
  }
  for (const name of [
    'rcm-pooler',
    'rcm-roles',
    'rcm-migrate',
    'rcm-operations',
    'rcm-tables',
    'rcm-check',
    'rcm-keyroles',
    'rcm-keymigrate',
    'rcm-keycheck',
  ]) {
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
    'rcm-database': ['1200m', 200, 'always'],
    'rcm-pooler': ['128m', 100, 'always'],
    'rcm-api': ['256m', 100, 'always'],
    'rcm-keys': ['192m', 100, 'always'],
    'rcm-certificates': ['128m', 100, 'release'],
    'rcm-keyroot': ['128m', 100, 'release'],
    'rcm-roles': ['256m', 100, 'release'],
    'rcm-migrate': ['256m', 100, 'release'],
    'rcm-operations': ['256m', 100, 'release'],
    'rcm-tables': ['256m', 100, 'release'],
    'rcm-check': ['256m', 100, 'release'],
    'rcm-keyroles': ['256m', 100, 'release'],
    'rcm-keymigrate': ['256m', 100, 'release'],
    'rcm-keycheck': ['256m', 100, 'release'],
    'rcm-keyinit': ['256m', 100, 'release'],
  });
  const reason = 'the containers that stay may use more than 1800 MB together';
  const with_ = (limit: string): string[] =>
    changed((services) => (at(services, 'rcm-database').mem_limit = limit));
  assert.deepEqual(with_('1224m'), []);
  assert.deepEqual(with_('1225m'), [reason]);
  // A service that is started by a plain `up` counts, whatever it is called.
  assert.ok(added({ profiles: undefined, restart: 'unless-stopped' }).includes(reason));
});

test('stack: what the programs of the keys hold in memory reaches no disk [LD-190, NFR-SEC]', () => {
  const lines = Object.fromEntries(
    Object.entries(stack.services).flatMap(([name, { memswap_limit: swap, ulimits }]) =>
      swap === undefined && ulimits === undefined ? [] : [[name, [swap, ulimits]]],
    ),
  );
  // Memory and swap together are as large as the memory alone, so there is no swap. The root is
  // in the memory of all three.
  const core = { core: 0 };
  assert.deepEqual(lines, {
    'rcm-keys': ['192m', core],
    'rcm-keyroot': ['128m', core],
    'rcm-keyinit': ['256m', core],
  });
  const reason = 'its memory can reach the disk, or it has a line for this that is not its own';
  for (const [name, { mem_limit: memory }] of Object.entries(stack.services)) {
    const isOwn: boolean = name in lines;
    for (const [key, right, wrong] of [
      ['memswap_limit', memory, [undefined, '193m', '191m', '384m', '0', '-1', '', 0, -1]],
      [
        'ulimits',
        core,
        [
          undefined,
          {},
          { core: 1 },
          { core: -1 },
          { core: '0' },
          { core: { soft: 0, hard: -1 } },
        ].concat([{ core: 0, nofile: 9 } as never, 0 as never]),
      ],
    ] as const) {
      const with_ = (value: unknown): string[] =>
        changed((services) => {
          if (value === undefined) Reflect.deleteProperty(at(services, name), key);
          else at(services, name)[key] = value;
        });
      assert.deepEqual(with_(right), isOwn ? [] : [`${name}: ${reason}`], `${name} ${key}`);
      for (const value of wrong) {
        const expected = isOwn || value !== undefined ? [`${name}: ${reason}`] : [];
        assert.deepEqual(with_(value), expected, `${name} ${key} ${JSON.stringify(value)}`);
      }
    }
    // With less memory the same line would give it swap.
    const less = changed((services) => (at(services, name).mem_limit = '100m'));
    assert.deepEqual(less, isOwn ? [`${name}: ${reason}`] : [], name);
  }
});

test('stack: the programs of the keys have their settings and their words, and not one more [LD-190]', () => {
  const settings = 'its settings are not exactly those that are written down';
  const environmentOf = (name: string): Record<string, string> =>
    stack.services[name]?.environment ?? {};
  const given = (name: string, environment: Record<string, unknown> | undefined): string[] =>
    changed((services) => (at(services, name).environment = environment));
  for (const name of ['rcm-keys', 'rcm-keyinit']) {
    const own = environmentOf(name);
    const fault = `${name}: ${settings}`;
    assert.deepEqual(given(name, { ...own }), []);
    for (const variable of Object.keys(own)) {
      const without = Object.fromEntries(Object.entries(own).filter(([one]) => one !== variable));
      assert.ok(given(name, without).includes(fault), `${name} without ${variable}`);
      const other = { ...own, [variable]: `${own[variable] ?? ''}x` };
      assert.ok(given(name, other).includes(fault), `${name} with another ${variable}`);
    }
    for (const more of [{ X: 'x' }, { LISTEN_HOST: '0.0.0.0' }, { HOSTALIASES: '/tmp/x' }]) {
      assert.deepEqual(given(name, { ...own, ...more }), [fault], JSON.stringify(more));
    }
    assert.ok(given(name, undefined).includes(fault));
  }
  assert.ok(given('rcm-keyinit', environmentOf('rcm-keys')).includes(`rcm-keyinit: ${settings}`));
  // Each by itself, right in form and wrong for the service.
  const keys = environmentOf('rcm-keys');
  for (const change of [
    { PORT: '4200', RCM_KEYS_PORT: '4100' },
    { RCM_KEYS_ROOT_FILE: '/run/rcm/keys/server.crt' },
    { RCM_KEYS_AUTHORITY: '/run/rcm/certificates/authority.crt' },
  ]) {
    assert.deepEqual(given('rcm-keys', { ...keys, ...change }), [`rcm-keys: ${settings}`]);
  }

  // What each word of these two does counts: whose certificates are made, and a root made anew.
  const program = 'its program is not the one that is written down';
  const said = (name: string, command: string[]): string[] =>
    changed((services) => (at(services, name).command = command));
  const certificates = stack.services['rcm-certificates']?.command ?? [];
  const root = stack.services['rcm-keyroot']?.command ?? [];
  for (const [name, command] of [
    ['rcm-certificates', [...certificates, '--replace']],
    ['rcm-certificates', [...certificates, '--identity', 'other=1001']],
    ['rcm-certificates', [...certificates, '--days', '90']],
    ['rcm-certificates', certificates.with(1, '/run/rcm/other')],
    ...[
      'rcm_application=1105',
      'rcm_emergency=1000',
      'rcm_queue=1000',
      'rcm_job_interactive=1106',
      'rcm_job_normal=1109',
      'rcm_job_bulk=1108',
      'rcm_key_service=1000',
    ].map((owner): [string, string[]] => [
      'rcm-certificates',
      certificates.map((word) => (word.startsWith(owner.replace(/\d+/, '')) ? owner : word)),
    ]),
    ['rcm-certificates', certificates.map((word) => word.replace('api=1000', 'api=1001'))],
    ['rcm-certificates', certificates.map((word) => word.replace('rcm-keys', 'rcm-api'))],
    ['rcm-certificates', certificates.slice(0, -2)],
    ['rcm-keyroot', [...root, 'again']],
    ['rcm-keyroot', [...root, '--replace']],
    ['rcm-keyroot', root.slice(0, -1)],
    ['rcm-keyroot', root.with(-1, 'show')],
  ] as [string, string[]][]) {
    assert.notDeepEqual(command, stack.services[name]?.command, 'the change changes something');
    assert.deepEqual(said(name, command), [`${name}: ${program}`], command.join(' '));
  }
});

test('stack: the server is told the door of the keys and its own three files there, and not one thing more [LD-208]', () => {
  const settings = 'rcm-api: its settings are not exactly those that are written down';
  const own = stack.services['rcm-api']?.environment ?? {};
  const given = (environment: Record<string, string | undefined>): string[] =>
    changed((services) => (at(services, 'rcm-api').environment = environment));
  assert.deepEqual(given({ ...own }), []);
  // A fifth variable about the keys, or anything else.
  for (const more of [
    { RCM_KEYS_ROOT_FILE: '/run/rcm/root/root.key' },
    { RCM_KEYS_PORT: '4200' },
    { RCM_KEYS_SERVER_NAME: 'rcm-keys' },
    { X: 'x' },
  ]) {
    assert.deepEqual(given({ ...own, ...more }), [settings], JSON.stringify(more));
  }
  for (const [name, values] of [
    // Another place, another file of the right one, and a way out of it.
    ...['CERTIFICATE', 'AUTHORITY'].map((word): [string, string[]] => [
      `RCM_KEYS_${word}`,
      [
        '/run/rcm/certificates/authority.crt',
        '/run/rcm/keys/server.crt',
        '/tmp/client.crt',
        '/run/rcm/identity/../certificates/client.crt',
        '/run/rcm/identity',
        '',
      ],
    ]),
    [
      'RCM_KEYS_URL',
      [
        'https://rcm-keys:4100',
        'https://rcm-keys',
        'https://rcm-pooler:4200',
        'https://keys:4200',
        'http://rcm-keys:4200',
        'https://rcm-keys:4200/',
        '',
      ],
    ],
  ] as [string, string[]][]) {
    for (const value of values) {
      const found = given({ ...own, [name]: value });
      assert.ok(found.includes(settings), `${name}=${value}`);
    }
  }
  for (const missing of Object.keys(own).filter((name) => name.startsWith('RCM_KEYS_'))) {
    const others = Object.entries(own).filter(([name]) => name !== missing);
    assert.deepEqual(given(Object.fromEntries(others)), [settings], `without ${missing}`);
  }
  // No other service is told of the door, though its own settings are not held as a whole.
  const foreign = 'rcm-migrate: it has another address of a database than its own';
  assert.deepEqual(
    changed((services) => {
      const { RCM_KEYS_URL = '' } = own;
      Object.assign(services['rcm-migrate']?.environment ?? {}, { RCM_KEYS_URL });
    }),
    [foreign],
  );
});

test('stack: nothing waits for the key service, without which the product serves [LD-190]', () => {
  const reason = 'it waits for the key service, without which it has to serve';
  const pooler = { 'rcm-pooler': { condition: 'service_healthy' } };
  const keys = { 'rcm-keys': { condition: 'service_healthy' } };
  for (const needs of [keys, { ...pooler, ...keys }]) everyService('depends_on', needs, reason);
  assert.deepEqual(
    changed((services) => (at(services, 'rcm-api').depends_on = { ...pooler, ...keys })),
    [`rcm-api: ${reason}`],
  );
});

test('stack: each has a share of the processors, and they add up to what the server has [08-5, LD-190]', () => {
  const shares = Object.fromEntries(
    Object.entries(stack.services).map(([name, { cpus }]) => [name, cpus]),
  );
  assert.deepEqual(shares, {
    'rcm-database': 1,
    'rcm-pooler': 0.25,
    'rcm-api': 0.5,
    'rcm-keys': 0.25,
    'rcm-certificates': 0.5,
    'rcm-keyroot': 0.5,
    'rcm-roles': 0.5,
    'rcm-migrate': 0.5,
    'rcm-operations': 0.5,
    'rcm-tables': 0.5,
    'rcm-check': 0.5,
    'rcm-keyroles': 0.5,
    'rcm-keymigrate': 0.5,
    'rcm-keycheck': 0.5,
    'rcm-keyinit': 0.5,
  });
  // Nothing, or a zero, is all of the processors.
  for (const cpus of [undefined, 0, -1, '0.5', Number.NaN, Number.POSITIVE_INFINITY]) {
    everyService('cpus', cpus, 'it has no share of the processors');
  }
  const reason = 'the containers that stay may use more than 2 processors together';
  const with_ = (cpus: number): string[] =>
    changed((services) => (at(services, 'rcm-api').cpus = cpus));
  assert.deepEqual(with_(0.4), []);
  assert.deepEqual(with_(0.51), [reason]);
  assert.ok(added({ profiles: undefined, restart: 'unless-stopped' }).includes(reason));
});

test('stack: each is given longer to stop than it takes [NFR-AVL]', () => {
  const given = ['rcm-database', 'rcm-pooler', 'rcm-api', 'rcm-keys'].map(
    (name) => stack.services[name]?.stop_grace_period,
  );
  assert.deepEqual(given, ['60s', '15s', '30s', '10s']);
  for (const [name, own] of [
    ['rcm-database', 30],
    ['rcm-pooler', 10],
    ['rcm-api', 23],
    ['rcm-keys', 6],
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
      'rcm-extra: how long it takes to stop is not written down',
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
    'rcm-database': [[], 'unless-stopped', {}],
    'rcm-pooler': [[], 'unless-stopped', { 'rcm-database': { condition: 'service_healthy' } }],
    // It does not wait for the key service, without which the product serves.
    'rcm-api': [[], 'unless-stopped', { 'rcm-pooler': { condition: 'service_healthy' } }],
    'rcm-keys': [[], 'unless-stopped', { 'rcm-pooler': { condition: 'service_healthy' } }],
    'rcm-certificates': command,
    'rcm-keyroot': command,
    'rcm-roles': command,
    'rcm-migrate': command,
    'rcm-operations': command,
    'rcm-tables': command,
    'rcm-check': command,
    'rcm-keyroles': command,
    'rcm-keymigrate': command,
    'rcm-keycheck': command,
    'rcm-keyinit': command,
  });
  const reason = 'it is neither a command that runs once nor a container that stays';
  for (const name of [
    'rcm-certificates',
    'rcm-roles',
    'rcm-migrate',
    'rcm-operations',
    'rcm-tables',
    'rcm-check',
    'rcm-keyroles',
    'rcm-keymigrate',
    'rcm-keycheck',
    'rcm-keyroot',
    'rcm-keyinit',
  ]) {
    for (const profiles of [undefined, [], ['other'], ['release', 'other']]) {
      const found = changed((services) => (at(services, name).profiles = profiles));
      assert.ok(found.includes(`${name}: ${reason}`), `${name}: ${found.join('; ')}`);
    }
  }
  for (const restart of [undefined, 'no', 'always', 'on-failure']) {
    for (const name of ['rcm-database', 'rcm-pooler', 'rcm-api', 'rcm-keys']) {
      assert.deepEqual(
        changed((services) => (at(services, name).restart = restart)),
        [`${name}: ${reason}`],
      );
    }
  }
  assert.deepEqual(added({ restart: 'unless-stopped' }), [`rcm-extra: ${reason}`]);
});

test('stack: it holds no secret, and asks for four values that are none [NFR-SEC]', () => {
  const variables = [...JSON.stringify(stack).matchAll(/\$\{(\w+)/g)].map(([, name]) => name);
  assert.deepEqual([...new Set(variables)].sort(), [
    'RCM_APPLICATION_IMAGE',
    'RCM_BUILD',
    'RCM_DATABASE_IMAGE',
    'RCM_PROXY_NETWORK',
  ]);
  const doorOfKeys = 'https://rcm-keys:4200';
  assert.deepEqual(stack.services['rcm-api']?.environment, {
    BUILD: '${RCM_BUILD:?the commit that the images are built from}',
    RCM_DATABASE_CONNECTIONS: '10',
    RCM_DATABASE_URL:
      'postgres://rcm_application@rcm-pooler:6432/rcm?sslmode=verify-full' +
      '&sslrootcert=/run/rcm/certificates/authority.crt' +
      '&sslcert=/run/rcm/certificates/client.crt' +
      '&sslkey=/run/rcm/certificates/client.key',
    RCM_KEYS_URL: doorOfKeys,
    RCM_KEYS_CERTIFICATE: '/run/rcm/identity/client.crt',
    RCM_KEYS_KEY: '/run/rcm/identity/client.key',
    RCM_KEYS_AUTHORITY: '/run/rcm/identity/authority.crt',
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
  // The path of the key of the door is none, and no other name or value passes with it.
  const path = '/run/rcm/keys/server.key';
  for (const name of Object.keys(stack.services)) {
    const faults = (environment: Record<string, string>): string[] =>
      changed((services) => {
        const service = at(services, name);
        service.environment = { ...(service.environment as object | undefined), ...environment };
      }).filter((fault) => !fault.includes('its settings are not exactly'));
    const fault = [`${name}: ${reason}`];
    assert.deepEqual(faults({ RCM_KEYS_SERVER_KEY: path }), name === 'rcm-keys' ? [] : fault);
    assert.deepEqual(faults({ RCM_KEYS_SERVER_KEY: '0f0f' }), fault);
    assert.deepEqual(faults({ RCM_KEYS_ROOT_KEY: path }), fault);
    // Nor that of the key by which the server is known there.
    const ofServer = '/run/rcm/identity/client.key';
    assert.deepEqual(faults({ RCM_KEYS_KEY: ofServer }), name === 'rcm-api' ? [] : fault);
    for (const value of ['0f0f', path, '/run/rcm/certificates/client.key']) {
      assert.deepEqual(faults({ RCM_KEYS_KEY: value }), fault);
    }
  }
  // Without a look at the certificate, whoever has the name of the pooler is the pooler.
  const blind = 'its settings weaken the look at a certificate, or change how a program runs';
  const address = 'postgres://rcm_application@rcm-pooler:6432/rcm';
  for (const environment of [
    ...['disable', 'allow', 'prefer', 'require', 'no-verify', 'verify-ca', 'REQUIRE', ''].map(
      (mode) => ({ RCM_DATABASE_URL: `${address}?sslmode=${mode}` }),
    ),
    { RCM_DATABASE_URL: `${address}?sslmode=verify-full&sslmode=disable` },
    { RCM_DATABASE_URL: `${address}?sslmode=verify-full&ssl=false` },
    { RCM_DATABASE_URL: `${address}?sslmode=verify-full&%73slmode=disable` },
    { RCM_DATABASE_URL: address },
    { RCM_DATABASE_URL: `${address}?sslmode=verify-full&host=elsewhere` },
    { RCM_DATABASE_URL: 'postgres://postgres@elsewhere/rcm?host=/run/rcm/socket' },
    { RCM_DATABASE_URL: 'postgres://postgres@localhost/rcm?host=/tmp' },
    { RCM_DATABASE_URL: 'postgres://postgres@localhost/rcm' },
    { NODE_OPTIONS: '--import=/tmp/x.mjs' },
    { NODE_TLS_REJECT_UNAUTHORIZED: '0' },
    { NODE_EXTRA_CA_CERTS: '/tmp/x' },
    { PGSSLMODE: 'disable' },
    { LD_PRELOAD: '/tmp/x.so' },
  ]) {
    everyService('environment', environment, blind);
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
  const ofKeys = (word: string): string => `node packages/key-store/src/command.ts ${word}`;
  const program = (name: string): string => `node apps/keys/src/${name}`;
  const who = Object.fromEntries(
    Object.entries(stack.services).map(([name, service]) => [
      name,
      [service.user, service.command?.join(' ')],
    ]),
  );
  assert.deepEqual([users.postgres, users.rcm_release, groups.rcm_socket], [999, 1102, 1100]);
  assert.equal(users.rcm_keys_release, 1104);
  assert.deepEqual(who, {
    'rcm-database': ['postgres', 'rcm-database'],
    'rcm-pooler': ['pgbouncer', 'rcm-pooler'],
    'rcm-api': ['node', undefined],
    'rcm-keys': ['1105:1105', program('main.ts')],
    'rcm-certificates': [
      'root',
      'rcm-certificates /run/rcm/certificates --pooler-names rcm-pooler' +
        ' --owner rcm_application=1000 --owner rcm_emergency=1103 --owner rcm_queue=1106' +
        ' --owner rcm_job_interactive=1107 --owner rcm_job_normal=1108 --owner rcm_job_bulk=1109' +
        ' --owner rcm_key_service=1105' +
        ' --key-door-names rcm-keys --identity api=1000',
    ],
    'rcm-keyroot': ['root', program('root.ts make')],
    'rcm-roles': [socketOf('postgres'), command('roles')],
    'rcm-migrate': [socketOf('rcm_release'), command('migrate')],
    'rcm-operations': [socketOf('rcm_release'), 'node apps/api/src/release.ts apply'],
    // Its words are given on the line that runs it.
    'rcm-tables': [socketOf('rcm_release'), undefined],
    'rcm-check': [socketOf('postgres'), command('check')],
    'rcm-keyroles': [socketOf('postgres'), ofKeys('roles')],
    'rcm-keymigrate': [socketOf('rcm_keys_release'), ofKeys('migrate')],
    'rcm-keycheck': [socketOf('postgres'), ofKeys('check')],
    'rcm-keyinit': ['1105:1105', program('init.ts')],
  });
  // Every role of the pooler has an owner. The second and the four after it run nothing yet, and
  // none but the first is somebody of the images: the last is the key service.
  const roles = [...readText('deploy/database/pgbouncer_users.txt').matchAll(/^"(\w+)"/gm)];
  assert.deepEqual(
    roles.map(([, name]) => name),
    [
      'rcm_application',
      'rcm_emergency',
      'rcm_queue',
      'rcm_job_interactive',
      'rcm_job_normal',
      'rcm_job_bulk',
      'rcm_key_service',
    ],
  );
  for (const number of [1103, 1105, 1106, 1107, 1108, 1109]) {
    assert.ok(![...Object.values(users), ...Object.values(groups), 1000].includes(number));
  }

  const socket = '/run/rcm/socket';
  const superuser = {
    RCM_DATABASE_SUPERUSER_URL: `postgres://postgres@localhost/rcm?host=${socket}`,
  };
  assert.deepEqual(stack.services['rcm-roles']?.environment, superuser);
  assert.deepEqual(stack.services['rcm-check']?.environment, superuser);
  const migration = {
    RCM_DATABASE_MIGRATION_URL: `postgres://rcm_migration@localhost/rcm?host=${socket}`,
  };
  assert.deepEqual(stack.services['rcm-migrate']?.environment, migration);
  assert.deepEqual(stack.services['rcm-tables']?.environment, migration);
  // What it writes names the commit that it is from: the one that the server names.
  assert.deepEqual(stack.services['rcm-operations']?.environment, {
    BUILD: stack.services['rcm-api']?.environment?.BUILD,
    ...migration,
  });
});

test('stack: one command is given its words and its input, and no other takes either [LD-182]', () => {
  const program = ['node', 'packages/shipped-tables/src/command.ts'];
  const given = Object.fromEntries(
    Object.entries(stack.services).flatMap(([name, { entrypoint, stdin_open: isOpen }]) =>
      entrypoint === undefined && isOpen === undefined ? [] : [[name, [entrypoint, isOpen]]],
    ),
  );
  assert.deepEqual(given, { 'rcm-tables': [program, true] });

  // Whatever words are given to it, it is this program that reads them.
  const entry = 'its entry is not the one that is written down';
  for (const other of [
    ['node'],
    ['sh', '-c'],
    [...program, 'load'],
    ['node', '--import=/tmp/x.mjs', program[1]],
    ['node', 'packages/schema/src/command.ts'],
    program.join(' '),
    [],
    null,
  ]) {
    everyService('entrypoint', other, entry);
  }
  const input = 'its input is open, or is closed to what it reads there';
  for (const other of [false, 'true', 1, null]) everyService('stdin_open', other, input);
  for (const name of Object.keys(stack.services)) {
    const isOwn = name === 'rcm-tables';
    assert.deepEqual(
      changed((services) => (at(services, name).entrypoint = [...program])),
      isOwn ? [] : [`${name}: ${entry}`],
    );
    assert.deepEqual(
      changed((services) => (at(services, name).stdin_open = true)),
      isOwn ? [] : [`${name}: ${input}`],
    );
  }
  for (const [line, reason] of [
    ['entrypoint', entry],
    ['stdin_open', input],
  ] as const) {
    assert.deepEqual(
      changed((services) => Reflect.deleteProperty(at(services, 'rcm-tables'), line)),
      [`rcm-tables: ${reason}`],
    );
  }
  assert.deepEqual(added({ entrypoint: program, stdin_open: true }), [
    `rcm-extra: ${entry}`,
    `rcm-extra: ${input}`,
  ]);
});

test("stack: a command of one database is given that one's address, and no other [LD-181]", () => {
  const socket = '/run/rcm/socket';
  // Written out: the first begins in the database that every server has, and makes the other.
  assert.deepEqual(stack.services['rcm-keyroles']?.environment, {
    RCM_KEYS_DATABASE_SUPERUSER_URL: `postgres://postgres@localhost/postgres?host=${socket}`,
  });
  assert.deepEqual(stack.services['rcm-keymigrate']?.environment, {
    RCM_KEYS_DATABASE_MIGRATION_URL: `postgres://rcm_keys_migration@localhost/rcm_keys?host=${socket}`,
  });
  assert.deepEqual(stack.services['rcm-keycheck']?.environment, {
    RCM_KEYS_DATABASE_SUPERUSER_URL: `postgres://postgres@localhost/rcm_keys?host=${socket}`,
  });

  // Through the pooler, and never over the socket.
  const ofService =
    'postgres://rcm_key_service@rcm-pooler:6432/rcm_keys?sslmode=verify-full' +
    '&sslrootcert=/run/rcm/certificates/authority.crt' +
    '&sslcert=/run/rcm/certificates/client.crt' +
    '&sslkey=/run/rcm/certificates/client.key';
  assert.deepEqual(stack.services['rcm-keyinit']?.environment, {
    RCM_KEYS_DATABASE_URL: ofService,
    RCM_KEYS_ROOT_FILE: '/run/rcm/root/root.key',
  });
  assert.deepEqual(stack.services['rcm-keys']?.environment, {
    BUILD: stack.services['rcm-api']?.environment?.BUILD,
    PORT: '4100',
    RCM_KEYS_PORT: '4200',
    RCM_KEYS_DATABASE_URL: ofService,
    RCM_KEYS_ROOT_FILE: '/run/rcm/root/root.key',
    RCM_KEYS_SERVER_CERTIFICATE: '/run/rcm/keys/server.crt',
    RCM_KEYS_SERVER_KEY: '/run/rcm/keys/server.key',
    RCM_KEYS_AUTHORITY: '/run/rcm/keys/authority.crt',
  });

  const foreign = 'it has another address of a database than its own';
  const given = (name: string, environment: Record<string, string>): string[] =>
    changed((services) => (at(services, name).environment = environment));
  // The settings of the two programs of the keys are tied as a whole as well.
  const addressFaults = (name: string, environment: Record<string, string>): string[] =>
    given(name, environment).filter((fault) => !fault.includes('its settings are not exactly'));
  const addressed = Object.entries(stack.services).filter(([, { environment = {} }]) =>
    Object.keys(environment).some((name) => name.endsWith('_URL')),
  );
  assert.equal(addressed.length, 11);
  const addressesOf = (name: string): Record<string, string> =>
    Object.fromEntries(
      Object.entries(stack.services[name]?.environment ?? {}).filter(([key]) =>
        key.endsWith('_URL'),
      ),
    );
  // The address of any other, in the place of its own or beside it.
  for (const [name, { environment: own = {} }] of addressed) {
    for (const [other] of addressed) {
      const theirs = addressesOf(other);
      const isSame = JSON.stringify(theirs) === JSON.stringify(addressesOf(name));
      const expected = isSame ? [] : [`${name}: ${foreign}`];
      assert.deepEqual(addressFaults(name, theirs), expected, `${name} as ${other}`);
      const both = { ...own, ...theirs };
      assert.deepEqual(addressFaults(name, both), expected, `${name} and ${other}`);
    }
    assert.deepEqual(addressFaults(name, {}), [`${name}: ${foreign}`], `${name} without one`);
  }
  // The right variable with an address that leads elsewhere, also by a word behind the name.
  const variable = 'RCM_KEYS_DATABASE_MIGRATION_URL';
  for (const address of [
    `postgres://rcm_keys_migration@localhost/rcm?host=${socket}`,
    `postgres://rcm_keys_migration@localhost/rcm_key?host=${socket}`,
    `postgres://rcm_migration@localhost/rcm_keys?host=${socket}`,
    `postgres://rcm_keys_migration@localhost/rcm_keys?host=${socket}&user=postgres`,
    'rcm_keys',
  ]) {
    const found = given('rcm-keymigrate', { [variable]: address });
    assert.deepEqual(found, [`rcm-keymigrate: ${foreign}`], address);
  }
  // The address of the key service is that of its two programs, and leads to the pooler.
  for (const name of Object.keys(stack.services)) {
    const own = stack.services[name]?.environment ?? {};
    const isOwn = name === 'rcm-keys' || name === 'rcm-keyinit';
    assert.deepEqual(
      addressFaults(name, { ...own, RCM_KEYS_DATABASE_URL: ofService }),
      isOwn ? [] : [`${name}: ${foreign}`],
    );
    if (!isOwn) continue;
    for (const address of [
      ofService.replace('rcm-pooler', 'rcm-database'),
      ofService.replace('6432/rcm_keys', '6432/rcm'),
      `postgres://rcm_key_service@localhost/rcm_keys?host=${socket}`,
    ]) {
      const found = addressFaults(name, { ...own, RCM_KEYS_DATABASE_URL: address });
      assert.deepEqual(found, [`${name}: ${foreign}`], address);
    }
  }
  // Whoever is not written down has none, whatever the variable is called.
  const address = `postgres://postgres@localhost/rcm_keys?host=${socket}`;
  for (const name of [variable, 'RCM_DATABASE_URL', 'X']) {
    assert.deepEqual(added({ environment: { [name]: address } }), [`rcm-extra: ${foreign}`]);
  }
  // Nor something that is no address, under the name of one.
  assert.deepEqual(added({ environment: { [variable]: 'rcm_keys' } }), [`rcm-extra: ${foreign}`]);
  assert.deepEqual(given('rcm-database', { X: address }), [`rcm-database: ${foreign}`]);
});

test('stack: a command of one database runs its own program, and no word of it names an address [LD-181]', () => {
  const socket = '/run/rcm/socket';
  const ofProduct = `postgres://postgres@localhost/rcm?host=${socket}`;
  const ofKeys = `postgres://postgres@localhost/rcm_keys?host=${socket}`;
  const program = 'its program is not the one that is written down';
  const words = 'its words name the address of a database';
  const foreign = 'it has another address of a database than its own';
  const given = (name: string, more: Record<string, unknown>): string[] =>
    changed((services) => Object.assign(at(services, name), more));
  const keysProgram = ['node', 'packages/key-store/src/command.ts'];
  const productProgram = ['node', 'packages/schema/src/command.ts'];

  // The superuser is let into both databases, so what each of its services is given counts.
  const variable = 'RCM_KEYS_DATABASE_SUPERUSER_URL';
  const byWord = ['env', `${variable}=${ofKeys}`, ...keysProgram, 'check'];
  assert.deepEqual(given('rcm-check', { command: byWord }), [
    `rcm-check: ${program}`,
    `rcm-check: ${words}`,
  ]);
  assert.deepEqual(
    given('rcm-keycheck', {
      command: [...productProgram, 'check'],
      environment: { RCM_DATABASE_SUPERUSER_URL: ofProduct },
    }),
    [`rcm-keycheck: ${program}`, `rcm-keycheck: ${foreign}`],
  );
  assert.deepEqual(given('rcm-keymigrate', { command: [...productProgram, 'migrate'] }), [
    `rcm-keymigrate: ${program}`,
  ]);
  for (const name of ['rcm-check', 'rcm-keycheck']) {
    const both = { RCM_DATABASE_SUPERUSER_URL: ofProduct, [variable]: ofKeys };
    assert.deepEqual(given(name, { environment: both }), [`${name}: ${foreign}`]);
  }

  // Each with the first words of every other, and with none. What is said to the last word too.
  const commands = Object.entries(stack.services).filter(([, { command }]) => command);
  assert.equal(commands.length, 13);
  for (const [name, { command: own = [] }] of commands) {
    for (const [other, { command }] of commands) {
      const expected = other === name ? [] : [`${name}: ${program}`];
      assert.deepEqual(given(name, { command }), expected, `${name} as ${other}`);
    }
    for (const command of [undefined, [], ['sh', '-c', ...own], ['node', '--import=/tmp/x.mjs']]) {
      assert.deepEqual(given(name, { command }), [`${name}: ${program}`], name);
    }
  }
  assert.deepEqual(added({ command: [...keysProgram, 'check'] }), [`rcm-extra: ${program}`]);

  // Behind its own words, and in the entry of the one whose words are given to it.
  const own = stack.services['rcm-check']?.command ?? [];
  for (const word of [ofKeys, 'x=POSTGRESQL://x', variable, 'RCM_DATABASE_URL=x']) {
    assert.deepEqual(given('rcm-check', { command: [...own, word] }), [`rcm-check: ${words}`]);
    const entrypoint = [...(stack.services['rcm-tables']?.entrypoint ?? []), word];
    assert.ok(given('rcm-tables', { entrypoint }).includes(`rcm-tables: ${words}`), word);
  }
});
