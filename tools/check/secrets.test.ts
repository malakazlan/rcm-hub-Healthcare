import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { findSecrets } from './secrets.ts';
import { secretShapes } from './secret-shapes.ts';
import { realRoot } from './test-support/throwaway-repo.ts';

// Built at run time, so that this file holds nothing that looks like a secret.
const mixed = (length: number): string => 'a1B2c3D4e5F6g7H8'.repeat(8).slice(0, length);
const join_ = (...parts: string[]): string => parts.join('');

const samples: Record<string, string[]> = {
  'private key': [
    join_('-----BEGIN ', 'RSA PRIVATE', ' KEY-----'),
    join_('-----BEGIN ', 'PRIVATE', ' KEY-----'),
  ],
  'AWS access key': [join_('AK', 'IA', 'ABCDEFGH23456789')],
  'GitHub token': [join_('gh', 'p_', mixed(36)), join_('github', '_pat_', mixed(82))],
  'Slack token': [join_('xo', 'xb-', mixed(24))],
  'Google API key': [join_('AI', 'za', mixed(35))],
  'Stripe key': [join_('sk', '_live_', mixed(24)), join_('rk', '_live_', mixed(24))],
  'npm token': [join_('np', 'm_', mixed(36))],
  'sk- API key': [join_('sk', '-proj-', mixed(40))],
  'secret value': [
    join_('const api', 'Key = "', mixed(32), '";'),
    join_('const api', 'Key: string = "', mixed(32), '";'),
    join_('DB_PASS', 'WORD=', mixed(24)),
    join_('"client_sec', 'ret": "', mixed(32), '"'),
    join_('access_to', 'ken: ', mixed(32)),
  ],
};

const ordinary = [
  'const key = "status";',
  'const tokenCount = countTokensOfTheLongestSentence(text);',
  'cache-key: node-modules-node-modules-22',
  'password: process.env.DATABASE_PASSWORD_2,',
  'SESSION_SECRET=',
  'SESSION_SECRET=replace-me',
  'integrity: sha512-' + mixed(80),
  'uses: actions/checkout@' + '0123456789abcdef'.repeat(3).slice(0, 40),
  'The secret of a good key is that nobody reads it.',
];

test('secrets: each shape is refused; ordinary text and .env.example pass', () => {
  assert.deepEqual(Object.keys(samples).sort(), secretShapes.map((shape) => shape.name).sort());
  for (const [name, lines] of Object.entries(samples)) {
    for (const line of lines) {
      const found = findSecrets('a.txt', `first line\n${line}\n`);
      assert.ok(
        found.some((finding) => finding.shape === name && finding.line === 2),
        `${name} was not found in its sample ${String(lines.indexOf(line))}`,
      );
    }
  }
  for (const line of ordinary) assert.deepEqual(findSecrets('a.txt', line), [], line);
  for (const file of [
    '.env.example',
    'tools/check/secret-shapes.ts',
    'tools/check/secrets.test.ts',
  ]) {
    assert.deepEqual(findSecrets(file, readFileSync(join(realRoot, file), 'utf8')), []);
  }
});

test('secrets: the address that the stack writes is no secret, and any other is refused [LD-190]', () => {
  const variable = ['RCM_KEYS', 'DATABASE_URL'].join('_');
  const line = (value: string): string => `      ${variable}: '${value}'`;
  const isFound = (text: string): boolean =>
    findSecrets('a.yaml', text).some(({ shape }) => shape === 'secret value');
  const folder = '/run/rcm/certificates';
  const [server, files] = [
    'rcm-pooler:6432/rcm_keys',
    `sslrootcert=${folder}/authority.crt&sslcert=${folder}/client.crt&sslkey=${folder}/client.key`,
  ];
  const address = `postgres://rcm_key_service@${server}?sslmode=verify-full&${files}`;

  for (const text of [
    line(address),
    line(address.replace('postgres:', 'postgresql:')),
    line(address.replace(':6432', '')),
    line(address).replaceAll("'", '"'),
    line(address).replaceAll("'", '`'),
    ...[',', ';', ' ', ' ;  '].map((end) => line(address) + end),
  ]) {
    assert.ok(!isFound(text), text);
  }
  // The two lines of the Compose file are exactly this one. In the code no address stands whole.
  const read = (file: string): string => readFileSync(join(realRoot, file), 'utf8');
  const compose = read('deploy/compose.yaml');
  assert.equal(compose.split('\n').filter((one) => one === line(address)).length, 2);
  for (const file of [
    'deploy/compose.yaml',
    'tools/deploy/stack.ts',
    'tools/deploy/stack-rules.ts',
  ]) {
    assert.deepEqual(findSecrets(file, read(file)), [], file);
    if (file.endsWith('.ts')) assert.ok(!read(file).includes('postgres://rcm_key_service'), file);
  }

  const [word, token] = [mixed(12), mixed(32)];
  const hex = '0123456789abcdef'.repeat(4);
  const before = (user: string): string => address.replace('rcm_key_service@', `${user}@`);
  const at = (host: string): string => address.replace('rcm-pooler', host);
  const named = (database: string): string => address.replace('/rcm_keys?', `/${database}?`);
  const keyAt = (path: string): string => address.replace(`${folder}/client.key`, path);
  const query = (text: string): string => `postgres://rcm_key_service@${server}?${text}`;
  for (const value of [
    before(`rcm_key_service:${word}`),
    before(`rcm_key_service%3A${word}`),
    before('rcm_key_service:'),
    before('Rcm_key_service'),
    before(''),
    `postgres://${token}@db/rcm`,
    before(token),
    before(token.toLowerCase()),
    before(`rcm_${token.toLowerCase()}`),
    before(`rcm_${'a'.repeat(41)}`),
    `postgres://u@${token}.example.test/rcm`,
    at(`${token.toLowerCase()}.example.test`),
    at(`rcm-${token.toLowerCase()}`),
    at('rcm-pooler.example.test'),
    at('pooler-1.example.test'),
    at('Rcm-pooler'),
    at(`rcm-${'a'.repeat(41)}`),
    address.replace(':6432', `:${'64321'.repeat(4)}`),
    address.replace(':6432', ':643210'),
    address.replace(':6432', ':6432a'),
    named(hex),
    named(`rcm_${hex}`),
    named(`rcm${'a'.repeat(41)}`),
    named('rcm_keys/more'),
    address.replace('/rcm_keys?', '?'),
    keyAt(`/${token}ABC`),
    keyAt(`/run/rcm/${token}`),
    keyAt(`/run/rcm/${token.toLowerCase()}`),
    keyAt('/run/rcm/../../etc/client.key'),
    keyAt('/etc/client.key'),
    keyAt('client.key'),
    keyAt(`/run/rcm/${'a'.repeat(81)}`),
    query(`password=${word}&${files}`),
    `${address}&password=${word}`,
    `${address}&options=${word}`,
    `${address}&host=elsewhere`,
    `${address}&password=/${word}`,
    `${address}&password=/run/rcm/certificates`,
    `${address}&sslpassword=/run/rcm/certificates`,
    address.replace('verify-full', 'require'),
    `${address}&sslmode=verify-full`,
    `${address}&sslkey=${folder}/other.key`,
    `${address}#${word}`,
    address.replace('authority.crt', 'authority.crt?x'),
    address.replace('authority.crt', 'authority.crt@x'),
    address.replace('client.crt', 'client%2Ecrt'),
    address.replace('postgres:', 'https:'),
    `${address},${address}`,
    `${address}${address}`,
    `${address};${word}`,
    `${word}${address}`,
    // Another quote ends what is looked at, and not the value.
    `${address}"${token}`,
    `${address}\`${token}`,
    token,
  ]) {
    assert.ok(isFound(line(value)), value.replaceAll(word, 'a word').replaceAll(token, 'a token'));
  }
  // What stands behind the value belongs to it, or could: then nothing of the line is passed.
  for (const quote of ["'", '"', '`']) {
    for (const rest of [
      ` + ${quote}&password=${token}${quote}`,
      `+${quote}&password=${token}${quote};`,
      ` + ${quote}&password=${token}`,
      ' +',
      ` ${quote}${token}${quote}`,
      token,
      ` # ${token}`,
      ', x',
      ';;',
      '.concat(x)',
      '}',
    ]) {
      const text = `const ${variable} = ${quote}${address}${quote}${rest}`;
      assert.ok(isFound(text), `${quote}${quote}${rest.replaceAll(token, 'a token')}`);
    }
  }
});

test('secrets: the address of the door of the keys is no secret, as a whole and no wider [LD-208]', () => {
  const isFound = (value: string, end = ''): boolean =>
    findSecrets('a.yaml', `      RCM_KEYS_URL: '${value}'${end}`).some(
      ({ shape }) => shape === 'secret value',
    );
  const address = 'https://rcm-keys:4200';
  assert.ok(!isFound(address));
  assert.ok(!isFound(address, ','));

  const word = mixed(12);
  const at = (place: string): string => address.replace('rcm-keys', place);
  for (const value of [
    at('someone@rcm-keys'),
    at(`someone:${word}@rcm-keys`),
    at(`:${word}@rcm-keys`),
    ...['/', '/v1', `/${word}`, '?a', `?a=${word}`, '#a', `#${word}`].map((more) => address + more),
    at('RCM-KEYS'),
    at('Rcm-keys'),
    at('rcm-Keys'),
    at(`rcm-${word}`),
    at('rcm-keys.example.test'),
    at('api-keys'),
    at('xrcm-keys'),
    at(`rcm-${'abcdefgh'.repeat(6)}`),
    address.replace('https:', 'http:') + '0',
    address.replace('https:', 'HTTPS:'),
    address.replace('https:', 'postgres:'),
    `${address}01`,
    `${address}${'0123456789'.repeat(3)}`,
    `${address}a`,
    `${address},${address}`,
    `${word}${address}`,
  ]) {
    assert.ok(isFound(value), value.replaceAll(word, 'a word'));
  }
  // What stands behind it on its line could be a part of it.
  for (const end of [` + '${word}'`, ` '${word}'`, ` # ${word}`, ', x', '.concat(x)']) {
    assert.ok(isFound(address, end), end.replaceAll(word, 'a word'));
  }
});
