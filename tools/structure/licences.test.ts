import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  installedPackages,
  licenceProblems,
  type InstalledPackage,
  type LicenceList,
} from './licences.ts';
import { readText, root } from './repo-files.ts';

const list = JSON.parse(readText('tools/structure/licences.json')) as LicenceList;
const today = new Date();
const problemsOf = (licence: unknown): string[] =>
  licenceProblems([{ name: 'sample', version: '1.0.0', licence }], list, today);

test('licences: a package with a licence off the list fails; the installed set passes [NFR-MNT-06]', () => {
  const installed = installedPackages(root);
  const names = installed.map(({ name }) => name);
  for (const name of ['eslint', '@eslint/js', '@types/node', 'brace-expansion']) {
    assert.ok(names.includes(name), `${name} was not read`);
  }
  assert.deepEqual(licenceProblems(installed, list, today), []);

  for (const licence of [
    'MIT',
    '(MIT OR AGPL-3.0-only)',
    'AGPL-3.0-only OR (ISC AND MIT)',
    'MIT OR ISC AND AGPL-3.0-only',
  ]) {
    assert.deepEqual(problemsOf(licence), [], licence);
  }
  for (const licence of [
    'AGPL-3.0-only',
    'SSPL-1.0',
    'MIT AND AGPL-3.0-only',
    '(MIT OR ISC) AND AGPL-3.0-only',
    'SEE LICENSE IN LICENSE.md',
    'UNLICENSED',
    'mit',
    'MIT OR',
    '(MIT',
    'MIT ISC',
    '',
    undefined,
    { type: 'MIT' },
  ]) {
    assert.equal(problemsOf(licence).length, 1, JSON.stringify(licence));
  }
  assert.match(problemsOf('SSPL-1.0')[0] ?? '', /^sample@1\.0\.0: .*SSPL-1\.0.*licences\.json/);
});

test('licences: an exception past its end date fails', () => {
  const installed: InstalledPackage[] = [
    { name: 'sample', version: '1.0.0', licence: 'LGPL-3.0-only' },
  ];
  const exception = { package: 'sample', reason: 'Imported unchanged.', until: '2027-03-31' };
  const problems = (changes: object, day: string): string[] =>
    licenceProblems(
      installed,
      { ...list, exceptions: [{ ...exception, ...changes }] },
      new Date(day),
    );

  assert.deepEqual(problems({}, '2027-03-31T23:59:59Z'), []);
  assert.match(problems({}, '2027-04-01T00:00:00Z').join('\n'), /sample.*ended on 2027-03-31/);
  assert.notDeepEqual(problems({ package: 'other' }, '2027-01-01'), []);
  assert.notDeepEqual(problems({ reason: '' }, '2027-01-01'), []);
  for (const until of [undefined, 'later', '2027-13-01', '2027']) {
    assert.notDeepEqual(problems({ until }, '2027-01-01'), [], until);
  }
  // It fails even when nothing needs it any more, so that it is removed.
  const unneeded = { ...list, exceptions: [exception] };
  assert.equal(licenceProblems([], unneeded, new Date('2027-04-01')).length, 1);
});
