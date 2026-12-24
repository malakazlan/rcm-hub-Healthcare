import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { gitFiles, readText, root } from './repo-files.ts';

const localOnly = [
  'CLAUDE.md',
  'RESUME.md',
  '.claude/',
  'design/',
  'context/',
  'docs-local/',
  '*.local.*',
  '.env',
  '.env.*',
  '!.env.example',
];

test('structure: CLAUDE.md, when present, is under 100 lines', () => {
  if (!existsSync(join(root, 'CLAUDE.md'))) return;
  const lines = readText('CLAUDE.md').trimEnd().split('\n').length;
  assert.ok(
    lines < 100,
    `CLAUDE.md has ${String(lines)} lines: replace prose with a test or a lint rule`,
  );
});

test('structure: no tracked file matches the local-only list', () => {
  const ignored = readText('.gitignore').split('\n');
  assert.deepEqual(
    localOnly.filter((entry) => !ignored.includes(entry)),
    [],
    'put these lines back in .gitignore',
  );
  assert.deepEqual(
    gitFiles('--cached', '--ignored', '--exclude-from=.gitignore'),
    [],
    'these files stay local: git rm --cached <path>',
  );
});
