import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readText } from './repo-files.ts';

/** The first group of each match. */
const found = (text: string, pattern: RegExp): string[] =>
  [...text.matchAll(pattern)].map(([, one]) => one ?? '');

// What the operations, the tables, the kinds and the database ask for is held to the list by
// `release.test.ts` of the server, which holds them all. It does not know the settings.
test('structure: every permission that a setting asks for is one of the product [FR-P2-020, LD-217]', () => {
  const names = found(
    readText('packages/catalogue/src/permissions.ts'),
    /^ {4}name: '([^']+)',$/gm,
  );
  assert.equal(names.length, 253);
  const settings = readText('packages/settings/src/product.ts');
  const asked = found(settings, /(?:\bpermission: |\bafterSigningInAgain\()'([^']+)'/g);
  // Every setting says who changes it: one that is written in another way is not passed over.
  const byRelease = found(settings, /\b(change: \{ by: 'release' \})/g);
  assert.equal(asked.length + byRelease.length, found(settings, /^ {4}(change): /gm).length);
  assert.ok(asked.length > 0);
  assert.deepEqual(
    asked.filter((code) => !names.includes(code)),
    [],
  );
});
