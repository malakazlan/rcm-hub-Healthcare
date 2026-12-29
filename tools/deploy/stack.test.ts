import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { renderStack, toYaml } from './stack-file.ts';
import { faultsOfValues } from './stack-values.ts';
import { stack, type Service } from './stack.ts';

const root = resolve(import.meta.dirname, '../..');
const file = join(root, 'deploy/compose.yaml');
const writer = 'tools/deploy/write-stack.ts';

const digest = 'ab'.repeat(32);
const right = {
  RCM_DATABASE_IMAGE: `ghcr.io/someone/rcm-database@sha256:${digest}`,
  RCM_APPLICATION_IMAGE: `ghcr.io/someone/rcm-application@sha256:${digest.replaceAll('b', 'c')}`,
  RCM_BUILD: '0123456789abcdef0123456789abcdef01234567',
  RCM_PROXY_NETWORK: 'the-proxy',
};
type Values = Record<string, string | undefined>;
/** Nothing of the stack from the machine that runs the test. */
const without = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/^(RCM|COMPOSE)_/.test(name)),
);
const command = (values: Values, ...words: string[]) => {
  const { status, stdout, stderr } = spawnSync(process.execPath, [writer, ...words], {
    cwd: root,
    encoding: 'utf8',
    env: { ...without, ...values },
  });
  return { status, stdout, stderr };
};
const compose = (values: Values, ...words: string[]) => {
  const { status, stdout, stderr, error } = spawnSync(
    process.env.CONTAINER_CLI ?? 'docker',
    ['compose', `--file=${file}`, ...words],
    { encoding: 'utf8', env: { ...without, ...values } },
  );
  assert.ok(
    !error && !/not a docker command|unknown flag: --file/.test(stderr),
    'this test needs Docker Compose: install its plugin, then run the test again',
  );
  return { status, stdout, stderr };
};

test('stack: the file is what the data gives, and says nothing that the data does not [LD-169]', () => {
  const text = readFileSync(file, 'utf8');
  assert.equal(text, renderStack(stack), 'run `pnpm deploy:stack` and commit the result');
  const listed = JSON.parse(
    readFileSync(join(root, 'tools/structure/generated.json'), 'utf8'),
  ) as Record<string, string>;
  assert.equal(listed['deploy/compose.yaml'], writer, 'the commit hook asks how it is made');

  // The secret of the proofs is told by its place: where it is made, and where it is read.
  const named = /RCM_PROOF_SECRET_FILE: |\/run\/rcm\/identity\/proof\.secret|'--proof-secret'/g;
  assert.equal(text.match(named)?.length, 3);
  assert.doesNotMatch(
    text.replaceAll(named, ''),
    /latest|password|secret|token|ports|privileged|docker\.sock/i,
  );
  // An image is named once a service, and only by a value that is given.
  const images = text.match(/^ {4}image: .*$/gm) ?? [];
  assert.equal(images.length, 19);
  for (const image of images) {
    assert.match(
      image,
      /^ {4}image: '\$\{RCM_(DATABASE|APPLICATION)_IMAGE:\?[^}:]*@sha256:<digest>\}'$/,
    );
  }
});

test('stack: a text that could be read as something else is quoted', () => {
  assert.equal(
    toYaml({
      plain: 'rcm-database',
      path: '/var/lib/postgresql',
      empty: {},
      none: [],
      count: 100,
      yes: true,
      nested: { list: ['a', 'no'], maps: [{ type: 'volume', inner: { on: 'off' } }] },
    }),
    [
      'plain: rcm-database',
      'path: /var/lib/postgresql',
      'empty: {}',
      'none: []',
      'count: 100',
      "'yes': true",
      'nested:',
      '  list:',
      '    - a',
      "    - 'no'",
      '  maps:',
      '    - type: volume',
      '      inner:',
      "        'on': 'off'",
      '',
    ].join('\n'),
  );
  for (const text of ['no', 'No', 'on', 'OFF', 'y', 'N', 'yes', 'true', 'False', 'null', 'Null']
    .concat(['~', '', ' ', '10', '0x1f', '1e3', '.5', '.inf', '.NaN', '1:30', '999:1100', '10m'])
    .concat([
      'a: b',
      'a:b',
      'a #b',
      '#a',
      '-',
      '- a',
      '--owner',
      '*a',
      '&a',
      '!a',
      '%a',
      '@a',
      '`a',
    ])
    .concat(['a, b', '[a]', '{a}', '?', '? a', '|', '>', '=', '<<', 'a=1', '${A}', ' a', 'a '])
    .concat(['2026-12-27', 'ä'])) {
    assert.equal(toYaml({ key: text }), `key: '${text}'\n`, text);
  }
  assert.equal(toYaml({ key: "it's" }), "key: 'it''s'\n");
  // What a line in quotes cannot hold is not written at all.
  for (const text of ['a\nb', 'a\tb', 'a\u0000', 'a\u0085b', 'a\u2028b']) {
    assert.throws(() => toYaml({ key: text }), /cannot be written on one line/);
  }
});

test('stack: Compose reads in the file what the data says, and nothing more [LD-169]', () => {
  const words = ['config', '--format=json'];
  const { status, stdout, stderr } = compose(right, '--profile=release', ...words);
  assert.deepEqual([status, stderr], [0, '']);
  const { services, volumes, networks, ...rest } = JSON.parse(stdout) as Record<string, object>;
  assert.deepEqual(Object.keys(rest), ['name']);

  const filled = (text: string): string =>
    text
      .replace(/\$\{(\w+):\?[^}]*\}/g, (_, name: string) => right[name as keyof typeof right])
      // What was not given is what stands after the sign, or nothing where it says what if it is.
      .replace(/\$\{\w+:-([^}]*)\}/g, '$1')
      .replace(/\$\{\w+:\+[^}]*\}/g, '');
  const bytesOf = (limit: string): string => String(Number(limit.replace(/m$/, '')) * 1024 ** 2);
  /** The data in the words that Compose answers with. */
  const understood = (service: Service): object => {
    const { read_only: isClosed, depends_on: needs, networks: joined, command, ...more } = service;
    const period = { '60s': '1m0s' }[more.stop_grace_period ?? ''] ?? more.stop_grace_period;
    return {
      ...more,
      image: filled(more.image),
      command: command ?? null,
      entrypoint: more.entrypoint ?? null,
      mem_limit: bytesOf(more.mem_limit),
      ...(more.shm_size !== undefined && { shm_size: String(1024 ** 2) }),
      ...(more.memswap_limit !== undefined && { memswap_limit: bytesOf(more.memswap_limit) }),
      // Compose leaves a nought out here. That it reaches the container is a test of the stack.
      ...(more.ulimits !== undefined && { ulimits: { core: {} } }),
      ...(isClosed && { read_only: true }),
      ...(period !== undefined && { stop_grace_period: period }),
      ...(more.environment && {
        environment: Object.fromEntries(
          Object.entries(more.environment).map(([name, value]) => [name, filled(value)]),
        ),
      }),
      ...(needs && {
        depends_on: Object.fromEntries(
          Object.entries(needs).map(([name, need]) => [name, { ...need, required: true }]),
        ),
      }),
      ...(joined && { networks: joined }),
    };
  };
  assert.deepEqual(
    services,
    Object.fromEntries(
      Object.entries(stack.services).map(([name, service]) => [name, understood(service)]),
    ),
  );
  const project = (rest as unknown as { name: string }).name;
  assert.deepEqual(
    volumes,
    Object.fromEntries(
      Object.keys(stack.volumes).map((name) => [name, { name: `${project}_${name}` }]),
    ),
  );
  assert.deepEqual(networks, {
    door: { name: `${project}_door`, ipam: {}, internal: true },
    proxy: { name: right.RCM_PROXY_NETWORK, ipam: {}, external: true },
  });

  // Without the profile, the eight that stay and nothing else.
  const plain = compose(right, 'config', '--services');
  assert.deepEqual(plain.stdout.trim().split('\n').sort(), [
    'rcm-api',
    'rcm-database',
    'rcm-jobs',
    'rcm-jobsbulk',
    'rcm-jobsfast',
    'rcm-keys',
    'rcm-pooler',
    'rcm-taker',
  ]);
});

test('stack: the sessions are on when our origin is given, and off without it [LD-215]', () => {
  const settingsWith = (values: Values): (string | undefined)[] => {
    const { status, stdout } = compose({ ...right, ...values }, 'config', '--format=json');
    assert.equal(status, 0);
    const { services } = JSON.parse(stdout) as {
      services: Record<string, { environment: Record<string, string> }>;
    };
    const environment = services['rcm-api']?.environment ?? {};
    return ['RCM_ORIGIN', 'RCM_PROOF_SECRET_FILE', 'RCM_PROXY_HOPS'].map((one) => environment[one]);
  };
  for (const none of [{}, { RCM_ORIGIN: '', RCM_PROXY_HOPS: '' }]) {
    assert.deepEqual(settingsWith(none), ['', '', '0']);
  }
  const RCM_ORIGIN = 'https://hub.invented.example';
  assert.deepEqual(settingsWith({ RCM_ORIGIN, RCM_PROXY_HOPS: '2' }), [
    RCM_ORIGIN,
    '/run/rcm/identity/proof.secret',
    '2',
  ]);
});

test('stack: without one of its four values nothing is started [LD-15/121]', () => {
  for (const name of Object.keys(right)) {
    for (const value of [undefined, '']) {
      const { status, stdout, stderr } = compose({ ...right, [name]: value }, 'config', '--quiet');
      assert.notEqual(status, 0, name);
      assert.equal(stdout, '');
      assert.match(stderr, new RegExp(`required variable ${name} is missing a value`));
    }
  }
});

test('stack: `check` takes four values of the right form, and names what is wrong without its value [LD-15/121]', () => {
  assert.deepEqual(faultsOfValues(right), []);
  assert.deepEqual(command(right, 'check'), {
    status: 0,
    stdout: 'deploy:stack: the four values have the right form\n',
    stderr: '',
  });
  const at = `@sha256:${digest}`;
  assert.deepEqual(
    faultsOfValues({
      ...right,
      RCM_DATABASE_IMAGE: `registry.example.test:5000/a/b-c/d_e.f${at}`,
      RCM_BUILD: '0123456',
      RCM_PROXY_NETWORK: 'A_b.c-1',
    }),
    [],
  );

  for (const port of ['1', '443', '65535']) {
    const image = `ghcr.io:${port}/someone/rcm${at}`;
    assert.deepEqual(faultsOfValues({ ...right, RCM_DATABASE_IMAGE: image }), [], port);
  }
  const images = [
    undefined,
    '',
    'rcm:1',
    'ghcr.io/someone/rcm:1',
    'ghcr.io/someone/rcm',
    'ghcr.io/someone/rcm:latest',
    `ghcr.io/someone/rcm:1${at}`,
    `ghcr.io/someone/rcm@sha256:${digest.slice(1)}`,
    `ghcr.io/someone/rcm@sha256:${digest}a`,
    `ghcr.io/someone/rcm@sha256:${digest.toUpperCase()}`,
    `ghcr.io/someone/rcm@sha512:${digest}`,
    `ghcr.io/some one/rcm${at}`,
    ` ghcr.io/someone/rcm${at}`,
    `ghcr.io/someone/rcm${at} `,
    `ghcr.io/someone/rcm${at}\n`,
    `ghcr.io/Someone/rcm${at}`,
    `ghcr.io//rcm${at}`,
    `ghcr.io/${at}`,
    `https://ghcr.io/someone/rcm${at}`,
    `someone/rcm${at}`,
    ...['', '0', '00443', '65536', '99999', '123456', '-1', 'x'].map(
      (port) => `ghcr.io:${port}/someone/rcm${at}`,
    ),
    `rcm${at}`,
    `sha256:${digest}`,
    digest,
  ];
  const builds = [
    undefined,
    '',
    'dev',
    'main',
    '012345',
    '0123456G',
    right.RCM_BUILD + '0',
    '0123456\n',
  ];
  const networks = [
    undefined,
    '',
    'host',
    'none',
    'bridge',
    'default',
    'two words',
    '-x',
    'a/b',
    'a\n',
  ];
  for (const [name, values] of [
    ['RCM_DATABASE_IMAGE', images],
    ['RCM_APPLICATION_IMAGE', images],
    ['RCM_BUILD', builds],
    ['RCM_PROXY_NETWORK', networks],
  ] as const) {
    for (const value of values) {
      const found = faultsOfValues({ ...right, [name]: value });
      assert.equal(found.length, 1, `${name}: ${String(value)}`);
      assert.ok(found[0]?.startsWith(`${name} `));
    }
  }

  // What was given can be anything, a secret in the wrong place too: it is not repeated.
  const wrong = command(
    { ...right, RCM_BUILD: 'something private', RCM_DATABASE_IMAGE: '' },
    'check',
  );
  assert.deepEqual(wrong, {
    status: 1,
    stdout: '',
    stderr:
      'deploy:stack: RCM_DATABASE_IMAGE is not <registry>/<name>@sha256:<64 hexadecimal digits, small letters>\n' +
      'deploy:stack: RCM_BUILD is not the hash of a commit\n',
  });
  for (const words of [['chek'], ['check', 'more'], ['--help']]) {
    const { status, stdout, stderr } = command(right, ...words);
    assert.deepEqual([status, stdout], [2, ''], words.join(' '));
    assert.match(stderr, /^deploy:stack: say nothing to write the file, or `check`/);
  }
});
