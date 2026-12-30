import assert from 'node:assert/strict';
import { test } from 'node:test';
import { versionWarnings, type VersionLine } from '../check/versions.ts';
import { readText } from './repo-files.ts';

test('structure: every pinned line has an end date; check warns within 6 months of it [ADR-001]', () => {
  const lines = JSON.parse(readText('versions.json')) as Record<string, VersionLine>;
  const manifest = JSON.parse(readText('package.json')) as {
    engines: Record<string, string>;
    devDependencies: Record<string, string>;
    packageManager: string;
  };
  // What the package manager cannot pin is pinned in its own file, named here.
  // PgBouncer names no end date for a line: the date here is when we look again.
  const pinnedElsewhere: Record<string, string> = {
    clamav: 'deploy/scanner/pins.json',
    pgbouncer: 'deploy/database/pins.json',
    postgres: 'deploy/database/pins.json',
    python: 'workers/page-draw/pins.json',
  };
  assert.deepEqual(
    Object.keys(lines).sort(),
    [...Object.keys(manifest.engines), ...Object.keys(pinnedElsewhere)].sort(),
  );
  for (const [name, { line, end }] of Object.entries(lines)) {
    const file = pinnedElsewhere[name];
    if (file === undefined) assert.match(manifest.engines[name] ?? '', new RegExp(`^>=${line}\\.`));
    else
      assert.match(
        readText(file),
        new RegExp(`"${name}": \\{\\s*"version": "${line}\\.\\d`),
        `${file} names another line`,
      );
    assert.match(end, /^\d{4}-\d{2}-\d{2}$/);
  }
  // The image runs the Node of the pinned line, and one that the product may run on.
  const pinned = JSON.parse(readText('deploy/application/pins.json')) as {
    node: { version: string };
  };
  // The version that this digest holds, by hand: the two change together. That the image
  // answers with it is asked in `apps/api/src/image.test.ts`.
  assert.deepEqual(pinned.node, {
    version: '26.15.1',
    image: 'node@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214',
  });
  const [, least = '', below = ''] =
    /^>=(\d+\.\d+\.\d+) <(\d+)$/.exec(manifest.engines.node ?? '') ?? [];
  const isBefore = (one: string, other: string): boolean =>
    one.localeCompare(other, 'en', { numeric: true }) < 0;
  assert.match(pinned.node.version, new RegExp(`^${lines.node?.line ?? '?'}\\.\\d+\\.\\d+$`));
  assert.ok(!isBefore(pinned.node.version, least) && isBefore(pinned.node.version, below));
  // The types say what that line has, and nothing that it has not.
  assert.match(
    manifest.devDependencies['@types/node'] ?? '',
    new RegExp(`^${lines.node?.line ?? '?'}\\.`),
  );

  assert.ok(manifest.packageManager.startsWith(`pnpm@${lines.pnpm?.line ?? '?'}.`));

  const node = { node: { line: '22', end: '2027-04-30' } };
  assert.deepEqual(versionWarnings(node, new Date('2026-10-29')), []);
  assert.match(versionWarnings(node, new Date('2026-10-30'))[0] ?? '', /node 22 .*2027-04-30/);
  assert.match(versionWarnings(node, new Date('2027-05-01'))[0] ?? '', /node 22 .*2027-04-30/);
});
