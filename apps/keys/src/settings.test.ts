import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { settingsOf, storeSettingsOf, type Settings } from './settings.ts';
import { workshop } from './test-support/certificates.ts';

/** A file that is there: only the driver reads what is in those of the database. */
const here = '/dev/null';
const files = `&sslrootcert=${here}&sslcert=${here}&sslkey=${here}`;
const address = (user = 'rcm_key_service', rest = `sslmode=verify-full${files}`): string =>
  `postgres://${user}@pooler:6432/rcm_keys?${rest}`;

const shop = workshop();
after(shop.remove);
let env: Record<string, string>;
before(() => {
  // `node --test` starts this file with all of its options, also those that nobody gave. The
  // service is started with none.
  process.execArgv = [];
  const authority = shop.authority();
  const { cert, key } = authority.issue('/CN=localhost');
  const file = (name: string, text: string): string => shop.write(name, text);
  env = {
    BUILD: 'abc1234',
    PORT: '4100',
    RCM_KEYS_PORT: '4200',
    RCM_KEYS_DATABASE_URL: address(),
    RCM_KEYS_ROOT_FILE: file('root', ''),
    RCM_KEYS_SERVER_CERTIFICATE: file('server.crt', cert),
    RCM_KEYS_SERVER_KEY: file('server.key', key),
    RCM_KEYS_AUTHORITY: file('authority.crt', authority.cert),
  };
});

/** How the settings refuse this change, by the code that the log writes and the message. */
function refusal(change: Record<string, string | undefined>, read = settingsOf): string[] {
  try {
    read({ ...env, ...change });
  } catch (error) {
    const { code, message } = error as { code: string; message: string };
    return [code, message];
  }
  return [];
}

test('key service: its settings are read from the environment, and the files of its door [LD-187]', () => {
  const read = settingsOf({ ...env, PATH: '/bin', RCM_DATABASE_URL: 'x' });
  assert.deepEqual(
    [read.port, read.keyPort, read.build, read.database],
    [4100, 4200, 'abc1234', address()],
  );
  assert.equal(read.rootFile, env.RCM_KEYS_ROOT_FILE);
  assert.match(read.door.certificate.toString(), /BEGIN CERTIFICATE/);
  assert.equal(settingsOf({ ...env, BUILD: undefined }).build, 'dev');
  // `init` has no door, and may be given what the service is given.
  const { BUILD, RCM_KEYS_DATABASE_URL, RCM_KEYS_ROOT_FILE } = env;
  const least = { BUILD, RCM_KEYS_DATABASE_URL, RCM_KEYS_ROOT_FILE };
  assert.deepEqual(storeSettingsOf(least), storeSettingsOf(env));
});

test('key service: a setting that is missing or malformed is named, and its value is not said [LD-187, NFR-SEC-09]', () => {
  assert.deepEqual(refusal({}), []);
  const seed = 'Seeded';
  const none = shop.write(seed, seed);
  // The other form of a certificate, which Node reads as one and its door does not.
  const { raw } = new X509Certificate(readFileSync(env.RCM_KEYS_AUTHORITY ?? ''));
  const der = shop.write('authority.der', raw);
  const broken = shop.write('broken', '-----BEGIN CERTIFICATE-----\nAAAA\n');
  const wrong: [name: string, values: (string | undefined)[]][] = [
    ['BUILD', [seed, '', 'ABC1234']],
    ['PORT', [undefined, '', seed, '0', '65536', '-1', '1e3', ' 80']],
    ['RCM_KEYS_PORT', [undefined, '', seed, '65536', '4100']],
    [
      'RCM_KEYS_DATABASE_URL',
      [
        undefined,
        '',
        seed,
        address('rcm_application'),
        address(`rcm_key_service:${seed}`),
        address().replace('postgres:', 'http:'),
        address().replace('/rcm_keys', '/'),
        `${address()} `,
        address(undefined, `sslmode=require${files}`),
        address(undefined, `sslmode=verify-full&sslmode=disable${files}`),
        address(undefined, 'sslmode=verify-full&sslrootcert=/a&sslcert=/b'),
        address(undefined, `sslmode=verify-full${files}&host=${seed}`),
        address(undefined, 'sslmode=verify-full&sslrootcert=a&sslcert=/b&sslkey=/c'),
        address(undefined, files.slice(1)),
      ],
    ],
    ['RCM_KEYS_ROOT_FILE', [undefined, '', seed, `/${seed}\n`]],
    ['RCM_KEYS_SERVER_CERTIFICATE', [undefined, '', seed, `/${seed}`, none, der, broken]],
    ['RCM_KEYS_SERVER_KEY', [undefined, '', seed, `/${seed}`, none, env.RCM_KEYS_AUTHORITY]],
    ['RCM_KEYS_AUTHORITY', [undefined, '', seed, `/${seed}`, none, der, broken]],
  ];
  assert.deepEqual(wrong.map(([name]) => name).sort(), Object.keys(env).sort());
  for (const [name, values] of wrong) {
    for (const value of values) {
      const [code, message = ''] = refusal({ [name]: value });
      assert.equal(code, `setting.${name.toLowerCase()}`, `${name}=${String(value)}`);
      assert.ok(message.includes(name), message);
      assert.ok(!message.includes(seed), message);
    }
  }
});

test('key service: a variable that it does not know is a typing mistake, for both programs [LD-187]', () => {
  for (const name of ['RCM_KEYS_ROOT_FIL', 'RCM_KEYS_', 'RCM_KEYS_DATABASE_SUPERUSER_URL']) {
    for (const read of [settingsOf, storeSettingsOf as typeof settingsOf]) {
      const [code, message = ''] = refusal({ [name]: 'Seeded' }, read);
      assert.equal(code, `setting.${name.toLowerCase()}`);
      assert.ok(message.includes(name) && !message.includes('Seeded'), message);
    }
  }
});

test('key service: a name of a variable that is too long for a line is told of, and not repeated [LD-187]', () => {
  const name = `RCM_KEYS_${'SEEDED'.repeat(5)}`;
  const [code, message = ''] = refusal({ [name]: 'x' });
  assert.equal(code, 'setting.rcm_keys_name_too_long');
  assert.match(message, /too long/);
  assert.doesNotMatch(message, /SEEDED/i);
  // The longest that a line has room for is said.
  const longest = `RCM_KEYS_${'A'.repeat(23)}`;
  assert.equal(refusal({ [longest]: 'x' })[0], `setting.${longest.toLowerCase()}`);
});

test('key service: a file of the certificates for the database that is not there is named by its parameter [LD-187]', () => {
  for (const name of ['sslrootcert', 'sslcert', 'sslkey']) {
    for (const path of ['/nowhere/Seeded', '/etc']) {
      const changed = address().replace(`${name}=${here}`, `${name}=${path}`);
      for (const read of [settingsOf, storeSettingsOf as typeof settingsOf]) {
        const [code, message = ''] = refusal({ RCM_KEYS_DATABASE_URL: changed }, read);
        assert.equal(code, `setting.${name}`);
        assert.ok(message.includes(`${name} in RCM_KEYS_DATABASE_URL`), message);
        assert.ok(!message.includes(path), message);
      }
    }
  }
});

test('key service: no flag of Node may write its memory to a file or open it [NFR-KEY-09]', () => {
  for (const flags of [
    '--heapsnapshot-signal=SIGUSR2',
    '--heapsnapshot-near-heap-limit=1',
    '--heap-prof',
    '--heap_prof',
    '--he"ap-prof"',
    '--report-on-signal',
    '--report-uncaught-exception',
    '--report-directory=/tmp',
    '--cpu-prof',
    '--diagnostic-dir=/tmp',
    '--inspect',
    '--inspect-brk=0.0.0.0',
    '--abort-on-uncaught-exception',
    '--tls-keylog=/tmp/x',
    '--trace-tls',
    '--no-warnings --report-on-fatalerror',
  ]) {
    assert.equal(refusal({ NODE_OPTIONS: flags })[0], 'setting.node_options', flags);
  }
  for (const flags of ['', '--max-old-space-size=128', '--no-warnings']) {
    assert.deepEqual(refusal({ NODE_OPTIONS: flags }), [], flags);
  }
  for (const [words, code] of [
    [['--no-warnings', '--heapsnapshot-signal=SIGUSR2'], 'setting.node_arguments'],
    [['--inspect_brk'], 'setting.node_arguments'],
    [['--report-on-signal'], 'setting.node_arguments'],
    [['--expose-gc', '--max-old-space-size=128'], undefined],
  ] as const) {
    assert.equal(refusal({}, (given) => storeSettingsOf(given, words) as Settings)[0], code);
  }
  for (const value of ['0', '1', '']) {
    const [code, message] = refusal({ NODE_TLS_REJECT_UNAUTHORIZED: value });
    assert.equal(code, 'setting.node_tls_reject_unauthorized');
    assert.match(message ?? '', /NODE_TLS_REJECT_UNAUTHORIZED/);
  }
});
