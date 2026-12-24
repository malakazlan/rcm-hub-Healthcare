import assert from 'node:assert/strict';
import { test } from 'node:test';
import { versionWarnings, type VersionLine } from '../check/versions.ts';
import { readText } from './repo-files.ts';

test('structure: every pinned line has an end date; check warns within 6 months of it [ADR-001]', () => {
  const lines = JSON.parse(readText('versions.json')) as Record<string, VersionLine>;
  const manifest = JSON.parse(readText('package.json')) as {
    engines: Record<string, string>;
    packageManager: string;
  };
  assert.deepEqual(Object.keys(lines).sort(), Object.keys(manifest.engines).sort());
  for (const [name, { line, end }] of Object.entries(lines)) {
    assert.match(manifest.engines[name] ?? '', new RegExp(`^>=${line}\\.`));
    assert.match(end, /^\d{4}-\d{2}-\d{2}$/);
  }
  assert.ok(manifest.packageManager.startsWith(`pnpm@${lines['pnpm']?.line ?? '?'}.`));

  const node = { node: { line: '22', end: '2027-04-30' } };
  assert.deepEqual(versionWarnings(node, new Date('2026-10-29')), []);
  assert.match(versionWarnings(node, new Date('2026-10-30'))[0] ?? '', /node 22 .*2027-04-30/);
  assert.match(versionWarnings(node, new Date('2027-05-01'))[0] ?? '', /node 22 .*2027-04-30/);
});
