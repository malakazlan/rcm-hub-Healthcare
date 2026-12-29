import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { endOf } from './deployed.ts';
import { image } from './image.ts';
import { containers, until } from './index.ts';
import { stackSuite } from './stack-project.ts';
import { sampleStack } from './test-support/sample-stack.ts';

const { run } = containers('rcm-stk');
/** Many times what a test here takes, so that one that is stuck is ended and named. */
const limit = { timeout: 300_000 };
/** With the time that the clean-up after an end by force may take on a busy machine. */
const limitOfCut = { timeout: 390_000 };

/** All that has the random part of a suite in its name, found without the code that removes it. */
const foundOf = (id: string): string[] =>
  [
    ...[
      ['ps', '--all', '--format=container {{.Names}}'],
      ['volume', 'ls', '--format=volume {{.Name}}'],
      ['network', 'ls', '--format=network {{.Name}}'],
      // All of them take long to list.
      ['image', 'ls', `--filter=reference=*-${id}*`, '--format=image {{.Repository}}'],
    ].flatMap((list) => run(list).split('\n')),
    ...readdirSync(tmpdir()).map((folder) => `folder ${folder}`),
  ].filter((found) => found.includes(`-${id}`));
const kindsOf = (id: string): string[] =>
  foundOf(id)
    .map((found) => found.split(' ')[0] ?? '')
    .sort();
/** Two containers, a volume, two networks of the project and one beside it, and the rest. */
const whole = ['container', 'container', 'folder', 'folder', 'image']
  .concat(['network', 'network', 'network', 'volume'])
  .sort();

test('db: a stack of a suite is brought up, and all of the suite is removed', limit, () => {
  const suite = stackSuite('rcm-stk');
  // The same image under a name of somebody else, which stays.
  const other = stackSuite('rcm-stk-other');
  try {
    const project = sampleStack(suite);
    assert.equal(run(['inspect', '--format={{.State.Status}}', project.of('stays')]), 'running\n');
    assert.deepEqual(kindsOf(suite.id), whole);
    const folder = other.makeFolder();
    writeFileSync(join(folder, 'Dockerfile'), `FROM ${image}\nLABEL of=sample\n`);
    const kept = other.buildImage('kept', folder);
    suite.removeAll();
    assert.equal(other.attempted(['image', 'inspect', kept]).status, 0, 'this one is not of it');
  } finally {
    suite.removeAll();
    other.removeAll();
  }
  assert.deepEqual(foundOf(suite.id), []);
});

test(
  'db: of a suite that is ended by force nothing is left, its images and networks too',
  limitOfCut,
  async (t) => {
    const cut = spawn(process.execPath, [join(import.meta.dirname, 'test-support/cut-stack.ts')], {
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    // Also when something below fails: it would stay, and this process with it.
    t.after(() => cut.kill('SIGKILL'));
    let said = '';
    cut.stdout.setEncoding('utf8').on('data', (text: string) => (said += text));
    await until('the stack is up', 60, () => said.includes('\n'));
    const id = said.trim();
    assert.match(id, /^[0-9a-f]{12}$/);
    assert.deepEqual(kindsOf(id), whole);
    cut.kill('SIGKILL');
    await endOf(cut, 'the suite that is cut off', 20);
    await until('nothing is left', 120, () => foundOf(id).length === 0).catch(() => undefined);
    assert.deepEqual(foundOf(id), []);
  },
);

test('db: a suite does not outlive its time', limit, async (t) => {
  const suite = stackSuite('rcm-stk');
  try {
    sampleStack(suite);
    // The watch of a suite that hangs: its input stays open, and its time is over.
    const watch = spawn(
      process.execPath,
      [join(import.meta.dirname, 'watch-stack.ts'), suite.id, '1'],
      { stdio: ['pipe', 'ignore', 'inherit'] },
    );
    t.after(() => watch.kill('SIGKILL'));
    assert.equal(await endOf(watch, 'the watch of a suite', 90), 0);
    assert.deepEqual(foundOf(suite.id), []);
  } finally {
    suite.removeAll();
  }
});
