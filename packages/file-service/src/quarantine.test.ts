import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statfsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { directoryQuarantine } from './index.ts';

test('quarantine: a directory says how large its disk is and how much of it is free to us [SR-P4-020]', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'rcm-quarantine-'));
  t.after(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  const quarantine = directoryQuarantine(directory);
  assert.equal(quarantine.directory, directory);
  const { free, size } = await quarantine.space();
  const { bavail, blocks, bsize } = statfsSync(directory);
  assert.equal(size, blocks * bsize);
  // Others write on the same disk between the two.
  assert.ok(Math.abs(free - bavail * bsize) < 0.05 * size);
  assert.ok(free > 0 && free <= size);

  await assert.rejects(directoryQuarantine(join(directory, 'gone')).space());
});
