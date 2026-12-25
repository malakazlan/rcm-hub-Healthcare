import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { typeProjects } from '../check/type-projects.ts';
import { gitFiles, root } from './repo-files.ts';

const tsc = (...args: string[]): string =>
  spawnSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), ...args], {
    cwd: root,
    encoding: 'utf8',
  }).stdout;
const browserLibrary = /typescript[\\/]lib[\\/]lib\.dom\.d\.ts$/m;
const nodeTypes = /@types[\\/]node[\\/]index\.d\.ts$/m;

test('structure: every source file is type-checked; only web code knows the browser', () => {
  const files = gitFiles('--cached', '--others', '--exclude-standard');
  const sources = files.filter((path) => /\.tsx?$/.test(path));
  const checked = new Set<string>();
  for (const project of typeProjects(files)) {
    const listed = tsc('--listFilesOnly', '--project', project);
    for (const file of listed.split(/\r?\n/)) {
      checked.add(relative(root, file).replaceAll('\\', '/'));
    }
    const isServerSide = project === 'tsconfig.json';
    assert.equal(browserLibrary.test(listed), !isServerSide, `${project}: the browser's types`);
    assert.equal(nodeTypes.test(listed), isServerSide, `${project}: the types of Node`);
  }
  assert.deepEqual(
    sources.filter((path) => !checked.has(path)),
    [],
    'add these files to the include list of tsconfig.json, or of their own package',
  );
});
