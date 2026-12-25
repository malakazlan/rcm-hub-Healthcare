import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { test } from 'node:test';
import { gitFiles, readText, root } from './repo-files.ts';

// Documents and local settings stay on the computer; the code host gets code and READMEs.
const localOnly = [
  '/screens/',
  '*.md',
  '!README.md',
  '.*/',
  '!.github/',
  'design/',
  'context/',
  'docs-local/',
  '*.local.*',
  '.env',
  '.env.*',
  '!.env.example',
];
const maxNoteLines = 100;

test('structure: a local notes file at the root, when present, is under 100 lines', () => {
  const notes = readdirSync(root).filter((name) => name.endsWith('.md') && name !== 'README.md');
  for (const name of notes) {
    const lines = readText(name).trimEnd().split('\n').length;
    assert.ok(
      lines < maxNoteLines,
      `${name} has ${String(lines)} lines: replace prose with a test or a lint rule`,
    );
  }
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
