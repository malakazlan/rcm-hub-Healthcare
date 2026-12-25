import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ESLint } from 'eslint';
import tseslint from 'typescript-eslint';
import { root } from './repo-files.ts';

const notErasable = [
  'export enum Status { Open }',
  'export namespace Money { export const cents = 100; }',
  'export class Claim { constructor(readonly id: string) {} }',
];
const decorated =
  'const log = (value: unknown): unknown => value;\n@log\nexport class Claim {\n  id = 1;\n}\n';

test('structure: erasable syntax only, no decorators [ADR-001]', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'erasable '));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  notErasable.forEach((text, index) => {
    writeFileSync(join(dir, `${String(index)}.ts`), text);
  });
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify({ extends: join(root, 'tsconfig.base.json'), include: ['*.ts'] }),
  );
  const tsc = join(root, 'node_modules/typescript/bin/tsc');
  const { stdout } = spawnSync(process.execPath, [tsc, '--pretty', 'false', '--project', dir], {
    encoding: 'utf8',
  });
  for (const index of notErasable.keys()) {
    assert.match(stdout, new RegExp(`${String(index)}\\.ts\\(.*error TS1294`), stdout);
  }

  // The compiler accepts decorators, which Node cannot run; the lint rule refuses them.
  const eslint = new ESLint({ cwd: root, overrideConfig: [tseslint.configs.disableTypeChecked] });
  const [report] = await eslint.lintText(decorated, { filePath: join(root, 'tools/sample.ts') });
  assert.deepEqual(
    report?.messages.map((message) => message.ruleId),
    ['no-restricted-syntax'],
  );
});
