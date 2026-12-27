import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { image } from './image.ts';
import { containers, until } from './index.ts';
import { leftOf, stackSuite } from './stack-project.ts';
import { sampleStack } from './test-support/sample-stack.ts';

const { run } = containers('rcm-stk');

/** All that is there under a name, asked for without the code that removes it. */
const foundOf = (name: string): string[] =>
  [
    ...[
      ['ps', '--all', '--format=container {{.Names}}'],
      ['volume', 'ls', '--format=volume {{.Name}}'],
      ['network', 'ls', '--format=network {{.Name}}'],
      ['image', 'ls', '--format=image {{.Repository}}'],
    ].flatMap((list) => run(list).split('\n')),
    ...readdirSync(tmpdir()).map((folder) => `folder ${folder}`),
  ].filter((found) => found.split(' ')[1]?.startsWith(name));
const kindsOf = (name: string): string[] =>
  foundOf(name)
    .map((found) => found.split(' ')[0] ?? '')
    .sort();
/** Two containers, a volume, two networks of the project and one beside it, and the rest. */
const whole = ['container', 'container', 'folder', 'folder', 'image']
  .concat(['network', 'network', 'network', 'volume'])
  .sort();

test('db: a stack of a suite is brought up, and all of the suite is removed', () => {
  const suite = stackSuite('rcm-stk');
  // The same image under a name of somebody else, which stays.
  const other = containers('rcm-stk-other');
  try {
    const project = sampleStack(suite);
    assert.equal(run(['inspect', '--format={{.State.Status}}', project.of('stays')]), 'running\n');
    assert.deepEqual(kindsOf(suite.name), whole);
    assert.equal(leftOf(suite.name).length, whole.length);
    const folder = other.makeFolder();
    writeFileSync(join(folder, 'Dockerfile'), `FROM ${image}\nLABEL of=sample\n`);
    const kept = other.buildImage('kept', folder);
    suite.removeAll();
    assert.equal(other.attempted(['image', 'inspect', kept]).status, 0, 'this one is not of it');
  } finally {
    suite.removeAll();
    other.removeAll();
  }
  assert.deepEqual(foundOf(suite.name), []);
});

test('db: of a suite that is ended by force nothing is left, its images and networks too', async () => {
  const cut = spawn(process.execPath, [join(import.meta.dirname, 'test-support/cut-stack.ts')], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let said = '';
  cut.stdout.setEncoding('utf8').on('data', (text: string) => (said += text));
  await until('the stack is up', 60, () => said.includes('\n'));
  const name = said.trim();
  assert.match(name, /^rcm-stk-cut-[0-9a-f]{12}$/);
  assert.deepEqual(kindsOf(name), whole);
  const ended = once(cut, 'exit');
  cut.kill('SIGKILL');
  await ended;
  await until('nothing is left', 30, () => foundOf(name).length === 0).catch(() => undefined);
  assert.deepEqual(foundOf(name), []);
});

test('db: a suite does not outlive its time', async () => {
  const suite = stackSuite('rcm-stk');
  try {
    sampleStack(suite);
    // The watch of a suite that hangs: its input stays open, and its time is over.
    const watch = spawn(
      process.execPath,
      [join(import.meta.dirname, 'watch-stack.ts'), suite.name, '1'],
      { stdio: ['pipe', 'ignore', 'inherit'] },
    );
    assert.deepEqual(await once(watch, 'exit'), [0, null]);
    assert.deepEqual(foundOf(suite.name), []);
  } finally {
    suite.removeAll();
  }
});
