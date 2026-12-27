import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const root = resolve(import.meta.dirname, '../../..');

/** What each package may import: pnpm links nothing else into it. */
const dependencies = new Map(
  ['apps', 'packages', 'workers']
    .flatMap((parent) => readdirSync(join(root, parent)).map((name) => join(root, parent, name)))
    .map((folder) => join(folder, 'package.json'))
    .filter((path) => existsSync(path))
    .map((path) => {
      const manifest = JSON.parse(readFileSync(path, 'utf8')) as {
        name: string;
        dependencies?: object;
        devDependencies?: object;
        optionalDependencies?: object;
      };
      const { dependencies: own = {}, devDependencies = {}, optionalDependencies = {} } = manifest;
      const all = Object.keys({ ...own, ...devDependencies, ...optionalDependencies });
      return [manifest.name, { own: Object.keys(own), all }];
    }),
);

test('key service: it stands on the key store and the logger, and nothing stands on it [ADR-021]', () => {
  assert.ok(dependencies.size > 10);
  assert.deepEqual(dependencies.get('@rcm/keys')?.own, ['@rcm/key-store', '@rcm/logger']);
  for (const [name, { all }] of dependencies) assert.ok(!all.includes('@rcm/keys'), name);
});
