import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { image } from './image.ts';
import { containers, until } from './index.ts';
import { composeProject, leftOfProject } from './stack-project.ts';

const { attempted, makeFolder, makeNetwork, removeAll, run } = containers('rcm-stk');
after(removeAll);

/** One service that stays, one that runs once, a volume and a network. */
function writtenFile(): string {
  const file = join(makeFolder(), 'compose.yaml');
  writeFileSync(
    file,
    `services:
  stays:
    image: \${SAMPLE_IMAGE:?name it}
    command: [sleep, '300']
    networks: [inner, outer]
    volumes: ['data:/data']
  once:
    image: \${SAMPLE_IMAGE:?name it}
    profiles: [release]
    command: [echo, done]
volumes:
  data: {}
networks:
  inner: {}
  outer: { external: true, name: '\${SAMPLE_NETWORK:?name it}' }
`,
  );
  return file;
}

test('db: a stack of a suite is brought up, and all of it is removed', () => {
  const network = makeNetwork();
  const project = composeProject('rcm-stk', writtenFile(), {
    SAMPLE_IMAGE: image,
    SAMPLE_NETWORK: network,
  });
  try {
    const up = project.compose('up', '--detach');
    assert.equal(up.status, 0, up.stderr);
    assert.equal(run(['inspect', '--format={{.State.Status}}', project.of('stays')]), 'running\n');
    // A command that is left lying about goes as well. It belongs to the project, and an
    // ordinary `down` leaves it and what it holds.
    const lying = project.compose('run', '--detach', 'once');
    assert.equal(lying.status, 0, lying.stderr);
    assert.ok(leftOfProject(project.name).length > 4);
  } finally {
    project.remove();
  }
  assert.deepEqual(leftOfProject(project.name), []);
  assert.equal(attempted(['network', 'inspect', network]).status, 0, 'this one is not of it');
});

test('db: a stack whose suite is ended by force is removed all the same', async () => {
  const prefix = `rcm-stk-cut-${randomBytes(4).toString('hex')}`;
  const network = makeNetwork();
  const suite = spawn(
    process.execPath,
    [join(import.meta.dirname, 'test-support/cut-stack.ts'), prefix, writtenFile()],
    {
      env: { ...process.env, SAMPLE_IMAGE: image, SAMPLE_NETWORK: network },
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  );
  let said = '';
  suite.stdout.setEncoding('utf8').on('data', (text: string) => (said += text));
  await until('the stack is up', 60, () => said.includes('\n'));
  const name = said.trim();
  assert.ok(name.startsWith(prefix));
  assert.notDeepEqual(leftOfProject(name), []);
  const ended = once(suite, 'exit');
  suite.kill('SIGKILL');
  await ended;
  await until('nothing is left', 30, () => leftOfProject(name).length === 0);
});

test('db: a stack does not outlive the time that a suite has', async () => {
  const project = composeProject('rcm-stk', writtenFile(), {
    SAMPLE_IMAGE: image,
    SAMPLE_NETWORK: makeNetwork(),
  });
  assert.equal(project.compose('up', '--detach').status, 0);
  // The watch of a suite that hangs: its input stays open, and its time is over.
  const watch = spawn(
    process.execPath,
    [join(import.meta.dirname, 'watch-project.ts'), project.name, '1'],
    { stdio: ['pipe', 'ignore', 'inherit'] },
  );
  try {
    assert.deepEqual(await once(watch, 'exit'), [0, null]);
    assert.deepEqual(leftOfProject(project.name), []);
  } finally {
    project.remove();
  }
});
