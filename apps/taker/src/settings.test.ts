import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { logins } from '@rcm/schema';
import { connections } from './serve.ts';
import { login, settingsOf } from './settings.ts';

const folder = mkdtempSync(join(import.meta.dirname, '.t-'));
after(() => {
  rmSync(folder, { recursive: true, force: true });
});
const file = join(folder, 'file');
writeFileSync(file, 'x');
const right = {
  RCM_TAKER_DATABASE_URL: `postgres://rcm_queue@rcm-pooler:6432/rcm?sslmode=verify-full&sslrootcert=${file}&sslcert=${file}&sslkey=${file}`,
  RCM_TAKER_RUNNERS: 'job_normal=/run/normal/s,job_bulk=/run/bulk/s',
  RCM_TAKER_STATE_FILE: '/run/taker/state',
};

test('taker: its settings are read whole [LD-204]', () => {
  assert.deepEqual(settingsOf({ ...right, PATH: '/bin', RCM_OTHER: '1' }), {
    build: 'dev',
    database: right.RCM_TAKER_DATABASE_URL,
    runners: [
      { word: 'job_normal', path: '/run/normal/s' },
      { word: 'job_bulk', path: '/run/bulk/s' },
    ],
    firmCaps: new Map(),
    stateFile: '/run/taker/state',
  });
  assert.deepEqual(
    settingsOf({ ...right, RCM_TAKER_FIRM_CAPS: 'normal=3,bulk=1000' }).firmCaps,
    new Map([
      ['normal', 3],
      ['bulk', 1000],
    ]),
  );
});

test('taker: a setting that is wrong or not known is refused by its name [LD-204]', () => {
  const long = `/${'a'.repeat(107)}`;
  const cases: [string, string | undefined, string][] = [
    ['RCM_TAKER_RUNNER', 'x', 'setting.unknown'],
    ['BUILD', 'not a build', 'setting.build'],
    ['RCM_TAKER_DATABASE_URL', undefined, 'setting.rcm_taker_database_url'],
    [
      'RCM_TAKER_DATABASE_URL',
      right.RCM_TAKER_DATABASE_URL.replace('rcm_queue', 'rcm_job_normal'),
      'setting.rcm_taker_database_url',
    ],
    ...[
      ...[undefined, '', 'job_normal', 'job_normal=', 'job_normal=run/s', '/run/s', '=/run/s'],
      ...['job_platform=/run/s', 'import=/run/s', 'normal=/run/s', `job_normal=${long}`],
      ...['job_normal=/a/s,job_normal=/b/s', 'job_normal=/a/s,job_bulk=/a/s', 'job_normal=/a/s,'],
    ].map((value): [string, string | undefined, string] => [
      'RCM_TAKER_RUNNERS',
      value,
      'setting.rcm_taker_runners',
    ]),
    ...['', 'normal', 'normal=0', 'normal=1001', 'other=1', 'toString=1', 'normal=1,normal=2'].map(
      (value): [string, string, string] => [
        'RCM_TAKER_FIRM_CAPS',
        value,
        'setting.rcm_taker_firm_caps',
      ],
    ),
    ['RCM_TAKER_STATE_FILE', undefined, 'setting.rcm_taker_state_file'],
  ];
  for (const [name, value, code] of cases) {
    assert.throws(
      () => settingsOf({ ...right, [name]: value }),
      (error) => (error as { code: unknown }).code === code,
      `${name}=${String(value)}`,
    );
  }
});

test('taker: it holds as many connections as its login has [ADR-003]', () => {
  assert.equal(logins.find(({ name }) => name === login)?.connections, connections);
});
