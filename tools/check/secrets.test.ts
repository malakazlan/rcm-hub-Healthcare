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

test('secrets: the address of a database that holds no password is no secret, and any other is refused [LD-190]', () => {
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

  // Exactly the line of the stack, and the few forms beside it.
  for (const value of [
    address,
    address.replace('postgres:', 'postgresql:'),
    address.replace(':6432', ''),
    address.replace('rcm-pooler', 'pooler-1.example.test'),
  ]) {
    assert.ok(!isFound(line(value)), value);
  }

  const word = mixed(12);
  const before = (user: string): string => address.replace('rcm_key_service@', `${user}@`);
  const query = (text: string): string => `postgres://rcm_key_service@${server}?${text}`;
  for (const value of [
    before(`rcm_key_service:${word}`),
    before(`rcm_key_service%3A${word}`),
    before('rcm_key_service:'),
    before('Rcm_key_service'),
    before(''),
    query(`password=${word}&${files}`),
    `${address}&password=${word}`,
    `${address}&options=${word}`,
    `${address}&host=elsewhere`,
    `${address}&password=/${word}`,
    address.replace('verify-full', 'require'),
    `${address}&sslmode=verify-full`,
    `${address}&sslkey=${folder}/other.key`,
    address.replace(`sslkey=${folder}/`, 'sslkey='),
    `${address}#${word}`,
    address.replace('authority.crt', 'authority.crt?x'),
    address.replace('authority.crt', 'authority.crt@x'),
    address.replace('client.crt', 'client%2Ecrt'),
    address.replace('/rcm_keys?', '/rcm_keys/more?'),
    address.replace('/rcm_keys?', '?'),
    address.replace(':6432', ':6432a'),
    address.replace('rcm-pooler', 'Rcm-pooler'),
    address.replace('postgres:', 'https:'),
    `${address},${address}`,
    `${address}${address}`,
    `${address};${word}`,
    `${word}${address}`,
    mixed(32),
  ]) {
    assert.ok(isFound(line(value)), value.replaceAll(word, 'a word'));
  }
  // What stands behind it on the line is looked at as before.
  assert.ok(isFound(`${line(address)} # client_secret: "${mixed(32)}"`));
});
