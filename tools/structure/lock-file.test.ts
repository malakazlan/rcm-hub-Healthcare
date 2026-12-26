import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readText } from './repo-files.ts';

/** The machines the product is built on: the pipeline, and the desks of those who write it. */
const machines = ['linux-x64-gnu', 'darwin-arm64', 'win32-x64-msvc'];

/**
 * The packages that bring a finished build for each kind of machine and that the lock file
 * names, each with the machines it has no build for. An install that could not reach the
 * registry writes the lock file without them, and the next machine cannot start.
 */
const missing = (lock: string): string[] =>
  [
    ...new Set(
      [...lock.matchAll(/^ {2}'?(@[a-z-]+\/binding)-[a-z0-9-]+@/gm)].map(([, name]) => name),
    ),
  ]
    .concat(/^ {2}rolldown@/m.test(lock) ? ['@rolldown/binding'] : [])
    .filter((name, at, all) => all.indexOf(name) === at)
    .flatMap((name) =>
      machines
        .filter((machine) => !lock.includes(`\n  '${String(name)}-${machine}@`))
        .map((machine) => `${String(name)}-${machine} is not in the lock file`),
    );

test('structure: the lock file holds the builds for every machine the product is built on', () => {
  assert.deepEqual(missing(readText('pnpm-lock.yaml')), []);

  const entry = (name: string): string => `  '${name}@1.5.1':\n    resolution: {}\n`;
  const whole = `packages:\n\n  rolldown@1.5.1:\n    resolution: {}\n${machines
    .map((machine) => entry(`@rolldown/binding-${machine}`))
    .join('')}`;
  assert.deepEqual(missing(whole), []);
  assert.deepEqual(missing(whole.replace(entry('@rolldown/binding-linux-x64-gnu'), '')), [
    '@rolldown/binding-linux-x64-gnu is not in the lock file',
  ]);
  assert.deepEqual(missing('packages:\n\n  rolldown@1.5.1:\n    resolution: {}\n'), [
    '@rolldown/binding-linux-x64-gnu is not in the lock file',
    '@rolldown/binding-darwin-arm64 is not in the lock file',
    '@rolldown/binding-win32-x64-msvc is not in the lock file',
  ]);
  assert.deepEqual(missing('packages:\n\n  pino@10.0.0:\n    resolution: {}\n'), []);
});
