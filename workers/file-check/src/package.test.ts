import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { isUtf8 } from 'node:buffer';
import { join } from 'node:path';
import { test } from 'node:test';
import { inDirectories, readOutput } from '../test-support/run.ts';

const folder = join(import.meta.dirname, '..');
const main = join(folder, 'src/main.ts');

const filesOf = (path: string): string[] =>
  readdirSync(path, { recursive: true, withFileTypes: true })
    .filter((found) => found.isFile() && !found.parentPath.includes('node_modules'))
    .map((found) => join(found.parentPath, found.name));

test('check: the child imports the contract and the parts of Node that read a file, and no other [SR-P4-002]', () => {
  const allowed = [
    ...['node:fs', 'node:fs/promises', 'node:path', 'node:zlib', 'node:stream'],
    ...['node:buffer', 'node:crypto', '@rcm/file-child-contract'],
  ];
  const wrong = (text: string): string[] => [
    ...[...text.matchAll(/(?<!\.)\b(?:from|import)\s*(['"`])([^'"`]+)\1/g)]
      .map(([, , name]) => name ?? '')
      .filter((name) => !allowed.includes(name) && !/^\.\/[a-z-]+\.ts$/.test(name)),
    ...(text.match(
      /\b(?:eval|Function|require|createRequire|getBuiltinModule|binding|dlopen|fetch|WebSocket)\b\s*\(|\bimport\s*\(/g,
    ) ?? []),
  ];
  const sources = filesOf(join(folder, 'src')).filter((path) => !path.endsWith('.test.ts'));
  assert.ok(sources.includes(main));
  for (const path of sources) assert.deepEqual(wrong(readFileSync(path, 'utf8')), [], path);

  for (const bad of [
    `import { connect } from 'node:net';`,
    `import vm from "vm";`,
    `export * from 'node:child_process';`,
    `import 'node:http';`,
    `await import(name);`,
    `process.getBuiltinModule('net');`,
    `new Function('x')`,
    `await fetch(x)`,
    `import { x } from '../../../packages/logger/src/index.ts';`,
  ]) {
    assert.equal(wrong(bad).length, 1, bad);
  }
});

test('check: no file of this package is anything but text [SR-P4-001]', () => {
  const binary = (bytes: Buffer): boolean => !isUtf8(bytes) || bytes.includes(0);
  assert.deepEqual(
    filesOf(folder).filter((path) => binary(readFileSync(path))),
    [],
  );
  assert.ok(binary(Buffer.from([0xff])) && binary(Buffer.from([0])));
});

test('check: the child ends with 0 and an answer, or with 2 and none, and says nothing [SR-P4-007]', async () => {
  const run = (...args: string[]): { status: number | null; said: string } => {
    const { status, stdout, stderr } = spawnSync(
      process.execPath,
      ['--disable-proto=throw', '--no-deprecation', main, ...args],
      { env: {}, encoding: 'utf8' },
    );
    return { status, said: stdout + stderr };
  };
  await inDirectories((input, output) => {
    writeFileSync(join(input, 'file'), 'a,b\n');
    assert.deepEqual(run(input, output), { status: 2, said: '' });
    assert.deepEqual(run(input), { status: 2, said: '' });
    writeFileSync(join(input, 'request.json'), '{"version":1,"declaredSize":4}');
    // An output that is not there: the write fails, and what failed is not told.
    assert.deepEqual(run(input, join(output, 'none')), { status: 1, said: '' });
    assert.deepEqual(run(input, output), { status: 0, said: '' });
    assert.equal(
      readOutput(output).text,
      '{"version":1,"outcome":"accepted","size":4,"kind":"csv"}',
    );
    return Promise.resolve();
  });
});
