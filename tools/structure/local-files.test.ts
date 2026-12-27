import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { test } from 'node:test';
import { gitFiles, readText, root } from './repo-files.ts';

// Documents and local settings stay out; the code host gets code, READMEs and the working
// notes of the repository.
const localOnly = [
  '/screens/',
  '*.md',
  '!README.md',
  '!/CLAUDE.md',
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

test('structure: a notes file at the root, when present, is under 100 lines', () => {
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
  // The working notes are for everyone who builds here, so they travel with the code.
  assert.deepEqual(
    gitFiles('--cached', '--', '*.md').filter((path) => !path.endsWith('README.md')),
    ['CLAUDE.md'],
  );
});

test('structure: nothing at the root is named like an option of a command', () => {
  const namedLikeOption = (paths: string[]): string[] => [
    ...new Set(
      paths.map((path) => path.split('/')[0] ?? '').filter((name) => name.startsWith('-')),
    ),
  ];
  assert.deepEqual(
    namedLikeOption(['-x', '--a name/one', '--a name/two', 'tools/-x', 'a -x', 'a-x/one']),
    ['-x', '--a name'],
  );
  assert.deepEqual(
    namedLikeOption(gitFiles('--cached')),
    [],
    'a command took an option for a folder and wrote it: git rm -r -- ./<name>',
  );
});
