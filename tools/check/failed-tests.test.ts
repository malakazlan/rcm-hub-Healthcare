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

test('check: a failed test is named with its file and its error, on any Node [NFR-MNT-02]', async () => {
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
  // Said where it happened, before the tests that follow, and again at the end.
  assert.match(
    output,
    /^\.X\nfailed: the second \[X-1\]\n[\s\S]*\n\.\n\nfailed tests: 1\nfailed: the second/,
  );
  assert.match(output, /^failed: the second \[X-1\]$/m);
  assert.match(output, /^ {2}file: \/repo\/tools\/sample\/a\.test\.ts$/m);
  assert.match(output, /1 is not 2/);
});

test('check: a file that failed only because its tests did is not named a second time', async () => {
  const output = await written([
    failed('inner', '/repo/a.test.ts', new Error('wrong')),
    failed(
      '/repo/a.test.ts',
      '/repo/a.test.ts',
      Object.assign(new Error('1 subtest failed'), { failureType: 'subtestsFailed' }),
    ),
  ]);
  assert.equal(output.match(/^failed: /gm)?.length, 2);
  assert.match(output, /^failed tests: 1$/m);
  assert.match(output, /^failed: inner$/m);
});

test('check: a run without a failure writes its dots and nothing else', async () => {
  assert.equal(await written([passed('a'), passed('b')]), '..\n');
});

test('check: dots are written in lines of twenty, and other events are passed over', async () => {
  const many = Array.from({ length: 21 }, (_, at) => passed(String(at)));
  const output = await written([{ type: 'test:start', data: { name: 'x' } }, ...many]);
  assert.equal(output, `${'.'.repeat(20)}\n.\n`);
});
