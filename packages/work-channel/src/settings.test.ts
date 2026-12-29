import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import {
  databaseOf,
  longestSocketPath,
  numberOf,
  pathOf,
  refuseUnknown,
  socketPathOf,
} from './index.ts';

const folder = mkdtempSync(join(import.meta.dirname, '.t-'));
after(() => {
  rmSync(folder, { recursive: true, force: true });
});
const file = join(folder, 'file');
writeFileSync(file, 'x');

const refusedWith = (code: string) => (error: unknown) => {
  assert.equal((error as { code: unknown }).code, code);
  return true;
};
const name = 'RCM_SAMPLE_VALUE';
const code = 'setting.rcm_sample_value';

test('settings: a name of ours that is none is refused, and another program is let be [LD-204]', () => {
  refuseUnknown({ [name]: '1', RCM_OTHER: '1', PATH: '' }, 'RCM_SAMPLE_', [name]);
  assert.throws(() => {
    refuseUnknown({ RCM_SAMPLE_VALEU: '1' }, 'RCM_SAMPLE_', [name]);
  }, refusedWith('setting.unknown'));
});

test('settings: an address is the pooler as the one login, with its certificates and no password [ADR-003, LD-204]', () => {
  const files = `sslrootcert=${file}&sslcert=${file}&sslkey=${file}`;
  const right = `postgres://rcm_queue@rcm-pooler:6432/rcm?sslmode=verify-full&${files}`;
  const of = (address?: string): string => databaseOf({ [name]: address }, name, 'rcm_queue');
  assert.equal(of(right), right);
  for (const wrong of [
    undefined,
    '',
    'nothing',
    ` ${right}`,
    `${right}\n`,
    right.replace('rcm_queue', 'rcm_application'),
    right.replace('rcm_queue', 'rcm_queue:kept'),
    right.replace('rcm_queue@', ''),
    right.replace('postgres:', 'http:'),
    right.replace('/rcm?', '/?'),
    right.replace('verify-full', 'require'),
    right.replace('sslmode=verify-full&', ''),
    `${right}&user=rcm_application`,
    `${right}&sslmode=disable`,
    right.replace(`sslkey=${file}`, 'sslkey=key'),
    right.replace(`sslkey=${file}`, `sslkey=${file}.none`),
  ]) {
    assert.throws(() => of(wrong), refusedWith(code), wrong);
  }
  assert.throws(
    () => databaseOf({ [name]: right, NODE_TLS_REJECT_UNAUTHORIZED: '0' }, name, 'rcm_queue'),
    refusedWith('setting.node_tls_reject_unauthorized'),
  );
});

test('settings: a path is whole, and that of a socket fits the system [LD-204]', () => {
  assert.equal(pathOf({ [name]: '/run/a' }, name), '/run/a');
  for (const wrong of [undefined, '', 'run/a', '/run/a\n', '/']) {
    assert.throws(() => pathOf({ [name]: wrong }, name), refusedWith(code), wrong);
  }
  const longest = `/${'é'.repeat((longestSocketPath - 1) / 2)}`;
  assert.equal(Buffer.byteLength(longest), 107);
  assert.equal(socketPathOf(longest, name), longest);
  assert.throws(() => socketPathOf(`${longest}a`, name), refusedWith(code));
  assert.throws(() => socketPathOf('a', name), refusedWith(code));
});

test('settings: a number is of digits and within its bound [LD-204]', () => {
  assert.equal(numberOf(undefined, name, 4, 6), 4);
  assert.equal(numberOf('6', name, 4, 6), 6);
  for (const wrong of ['', '0', '7', '-1', '1.5', '1e0', ' 1', '01']) {
    assert.throws(() => numberOf(wrong, name, 4, 6), refusedWith(code), wrong);
  }
});
