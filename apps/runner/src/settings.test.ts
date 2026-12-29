import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { settingsOf } from './settings.ts';

const folder = mkdtempSync(join(import.meta.dirname, '.t-'));
after(() => {
  rmSync(folder, { recursive: true, force: true });
});
const file = join(folder, 'file');
writeFileSync(file, 'x');
const addressOf = (login: string): string =>
  `postgres://${login}@rcm-pooler:6432/rcm?sslmode=verify-full&sslrootcert=${file}&sslcert=${file}&sslkey=${file}`;
const right = {
  RCM_RUNNER_WORD: 'job_normal',
  RCM_RUNNER_DATABASE_URL: addressOf('rcm_job_normal'),
  RCM_RUNNER_SOCKET: '/run/normal/s',
  RCM_RUNNER_STATE_FILE: '/run/state',
};

test('runner: its settings are read whole, with the places of its login [ADR-003, LD-204]', () => {
  assert.deepEqual(settingsOf({ ...right, PATH: '/bin' }), {
    build: 'dev',
    word: 'job_normal',
    database: right.RCM_RUNNER_DATABASE_URL,
    connections: 4,
    places: 4,
    socket: '/run/normal/s',
    stateFile: '/run/state',
  });
  for (const [word, places] of [
    ['job_interactive', 6],
    ['job_bulk', 4],
  ] as const) {
    const settings = settingsOf({
      ...right,
      RCM_RUNNER_WORD: word,
      RCM_RUNNER_DATABASE_URL: addressOf(`rcm_${word}`),
    });
    assert.deepEqual(
      [settings.word, settings.places, settings.connections],
      [word, places, places],
    );
  }
  const fewer = settingsOf({ ...right, RCM_RUNNER_CONNECTIONS: '3' });
  assert.deepEqual([fewer.connections, fewer.places], [3, 3]);
  assert.equal(settingsOf({ ...right, RCM_RUNNER_PLACES: '2' }).places, 2);
});

test('runner: a setting that is wrong or not known is refused by its name, and a pool smaller than the places [LD-204]', () => {
  const cases: [Record<string, string | undefined>, string][] = [
    [{ RCM_RUNNER_PLACE: '1' }, 'setting.unknown'],
    [{ BUILD: 'not a build' }, 'setting.build'],
    ...[undefined, '', 'normal', 'job_platform', 'import'].map(
      (word): [Record<string, string | undefined>, string] => [
        { RCM_RUNNER_WORD: word },
        'setting.rcm_runner_word',
      ],
    ),
    [{ RCM_RUNNER_WORD: 'job_bulk' }, 'setting.rcm_runner_database_url'],
    [{ RCM_RUNNER_DATABASE_URL: undefined }, 'setting.rcm_runner_database_url'],
    [{ RCM_RUNNER_CONNECTIONS: '5' }, 'setting.rcm_runner_connections'],
    [{ RCM_RUNNER_CONNECTIONS: '0' }, 'setting.rcm_runner_connections'],
    [{ RCM_RUNNER_PLACES: '0' }, 'setting.rcm_runner_places'],
    [{ RCM_RUNNER_PLACES: '5' }, 'setting.rcm_runner_places'],
    [{ RCM_RUNNER_CONNECTIONS: '2', RCM_RUNNER_PLACES: '3' }, 'setting.rcm_runner_places'],
    [{ RCM_RUNNER_SOCKET: undefined }, 'setting.rcm_runner_socket'],
    [{ RCM_RUNNER_SOCKET: `/${'a'.repeat(107)}` }, 'setting.rcm_runner_socket'],
    [{ RCM_RUNNER_STATE_FILE: 'state' }, 'setting.rcm_runner_state_file'],
  ];
  for (const [change, code] of cases) {
    assert.throws(
      () => settingsOf({ ...right, ...change }),
      (error) => (error as { code: unknown }).code === code,
      JSON.stringify(change),
    );
  }
});
