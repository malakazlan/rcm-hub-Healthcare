import assert from 'node:assert/strict';
import test from 'node:test';
import failedTests from './failed-tests.ts';

interface Told {
  type: string;
  data: { name: string; file?: string; details?: { error?: unknown } };
}

async function written(events: Told[]): Promise<string> {
  const source = (async function* () {
    await Promise.resolve();
    yield* events;
  })();
  let text = '';
  for await (const part of failedTests(source)) text += part;
  return text;
}

const passed = (name: string): Told => ({ type: 'test:pass', data: { name } });
const failed = (name: string, file: string, error: unknown): Told => ({
  type: 'test:fail',
  data: { name, file, details: { error } },
});

test('check: a failed test is named with its file and its error, and no passed test takes a line [NFR-MNT-02]', async () => {
  const cause = new Error('1 is not 2');
  const output = await written([
    passed('one'),
    failed(
      'the second [X-1]',
      '/repo/tools/sample/a.test.ts',
      Object.assign(new Error('test failed'), { cause }),
    ),
    passed('three'),
  ]);
  const lines = output.split('\n');
  assert.equal(lines[0], 'failed: the second [X-1]');
  assert.equal(lines[1], '  file: /repo/tools/sample/a.test.ts');
  assert.match(output, /1 is not 2/);
  assert.equal(lines.at(-2), 'tests: 3, failed: 1');
});

test('check: a file that failed only because its tests did is not named or counted', async () => {
  const output = await written([
    failed('inner', '/repo/a.test.ts', new Error('wrong')),
    failed(
      '/repo/a.test.ts',
      '/repo/a.test.ts',
      Object.assign(new Error('1 subtest failed'), { failureType: 'subtestsFailed' }),
    ),
  ]);
  assert.equal(output.match(/^failed: /gm)?.length, 1);
  assert.match(output, /^tests: 1, failed: 1$/m);
});

test('check: a run without a failure writes one line', async () => {
  assert.equal(await written([passed('a'), passed('b')]), 'tests: 2, failed: 0\n');
});

test('check: four hundred passed tests before a failure do not push it out of sight', async () => {
  const many = Array.from({ length: 400 }, (_, at) => passed(String(at)));
  const output = await written([...many, failed('late', '/repo/z.test.ts', new Error('late one'))]);
  assert.equal(output.split('\n')[0], 'failed: late');
});
