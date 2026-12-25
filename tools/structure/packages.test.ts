import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { ESLint } from 'eslint';
import tseslint from 'typescript-eslint';
import { layers } from '../lint/layers.ts';
import { packageFolders, readManifest, statedKind } from '../lint/packages.ts';
import { root } from './repo-files.ts';

const entry = './src/index.ts';

function problems(folder: string, manifest: Record<string, unknown>): string[] {
  const name = `@rcm/${folder.split('/')[1] ?? ''}`;
  return [
    ...(statedKind(manifest) === null
      ? [`${folder}: add "rcm": { "kind": "..." } with one of ${Object.keys(layers).join(', ')}`]
      : []),
    ...(manifest.name === name ? [] : [`${folder}: name the package ${name}`]),
    ...(manifest.exports === undefined || manifest.exports === entry
      ? []
      : [`${folder}: point exports at ${entry} and at nothing else`]),
  ];
}

test('structure: every package states its kind', () => {
  const folders = packageFolders(root);
  assert.ok(folders.includes('packages/logger'));
  assert.deepEqual(
    folders.flatMap((folder) => problems(folder, readManifest(root, folder))),
    [],
  );
  const names = folders.map((folder) => folder.split('/')[1]);
  assert.equal(new Set(names).size, names.length, 'two folders give the same package name');

  const good = { name: '@rcm/a', exports: entry, rcm: { kind: 'core' } };
  assert.deepEqual(problems('packages/a', good), []);
  for (const wrong of [
    { rcm: undefined },
    { rcm: { kind: 'other' } },
    { rcm: { kind: 'toString' } },
    { name: '@rcm/b' },
    { exports: { '.': entry, './inside': './src/inside.ts' } },
  ]) {
    assert.equal(problems('packages/a', { ...good, ...wrong }).length, 1, JSON.stringify(wrong));
  }
});

test('structure: the boundary rules are switched on for product code', async () => {
  const eslint = new ESLint({ cwd: root, overrideConfig: [tseslint.configs.disableTypeChecked] });
  const rulesBroken = async (path: string): Promise<(string | null)[]> => {
    const code = `import '@rcm/logger/src/codes.ts';\nconsole.log('text');\n`;
    const [report] = await eslint.lintText(code, { filePath: join(root, path) });
    return (report?.messages ?? []).map((message) => message.ruleId);
  };
  const both = ['rcm/import-boundaries', 'rcm/log-calls'];
  assert.deepEqual(await rulesBroken('apps/sample/src/a.ts'), both);
  assert.deepEqual(await rulesBroken('apps/sample/src/a.tsx'), both);
  assert.deepEqual(await rulesBroken('packages/sample/src/a.ts'), both);
  assert.deepEqual(await rulesBroken('packages/logger/src/a.ts'), ['rcm/import-boundaries']);
  assert.deepEqual(await rulesBroken('tools/sample/a.ts'), ['rcm/import-boundaries']);
});
