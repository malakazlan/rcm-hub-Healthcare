import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { scanTelemetry } from './telemetry.ts';

// Joined at run time, so that no file holds something that looks like a person or a secret.
const person = {
  name: ['Exam', 'ple'].join(''),
  birthDate: ['1980', '02', '28'].join('-'),
  memberNumber: ['ZZSYN', '000', '111', '222'].join(''),
};
const secret = ['gh', 'p_', 'a1B2'.repeat(9)].join('');
const seeded = [person.name, person.birthDate];

test('telemetry: the scan finds a seeded person and a seeded secret in a text [NFR-SEC-09]', () => {
  const kindsIn = (text: string): string[] =>
    scanTelemetry(text, seeded).map(({ line, kind }) => `${String(line)} ${kind}`);

  const text = [
    'nothing here',
    `{"name":"${person.name}"}`,
    `born ${person.birthDate}`,
    `member ${person.memberNumber}`,
    `sent ${secret}`,
  ].join('\n');
  assert.deepEqual(kindsIn(text), [
    '2 seeded value 1',
    '3 seeded value 2',
    '4 member number',
    '5 GitHub token',
  ]);

  // The forms in which an address or another program may have written it.
  assert.deepEqual(kindsIn(person.name.toUpperCase()), ['1 seeded value 1']);
  assert.deepEqual(kindsIn(person.memberNumber.toLowerCase()), ['1 member number']);
  assert.deepEqual(kindsIn(`/x?born=${person.birthDate.replaceAll('-', '%2D')}&y=%`), [
    '1 seeded value 2',
  ]);

  assert.deepEqual(kindsIn('{"code":"request.done","op":"health.read","status":200}\n'), []);
});

test('telemetry: the command names the place and the kind, never the text, and exits 1', () => {
  const run = (input: string): ReturnType<typeof spawnSync> =>
    spawnSync(process.execPath, [join(import.meta.dirname, 'main.ts'), ...seeded], {
      input,
      encoding: 'utf8',
    });

  const found = run(`first\n${person.name} ${person.memberNumber} ${secret}\n`);
  assert.equal(found.status, 1);
  assert.equal(
    found.stdout,
    'line 2 holds a member number\nline 2 holds a seeded value 1\nline 2 holds a GitHub token\n',
  );
  const clean = run('first\n');
  assert.deepEqual([clean.status, clean.stdout, clean.stderr], [0, '', '']);
  assert.equal(run('').status, 2, 'an empty text proves nothing');
});
