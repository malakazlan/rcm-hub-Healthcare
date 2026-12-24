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
