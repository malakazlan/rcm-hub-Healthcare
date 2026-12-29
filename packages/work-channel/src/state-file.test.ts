import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { isReady, stateFile } from './index.ts';

const folder = mkdtempSync(join(import.meta.dirname, '.t-'));
after(() => {
  rmSync(folder, { recursive: true, force: true });
});
const path = join(folder, 'state');

test('state file: it says ready for 15 seconds, by the clock of the machine [LD-204]', () => {
  const second = 1_000_000_000n;
  assert.equal(isReady(path), false, 'there is no file');
  const file = stateFile(path);
  assert.match(readFileSync(path, 'utf8'), /^unready \d+\n$/);
  assert.equal(isReady(path), false);
  file.write(true);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const now = process.hrtime.bigint();
  assert.equal(isReady(path), true);
  assert.equal(isReady(path, now + 14n * second), true);
  assert.equal(isReady(path, now + 16n * second), false);
  // Written before the machine was started anew.
  assert.equal(isReady(path, now - 60n * second), false);
  file.write(false);
  assert.equal(isReady(path), false);

  file.write(true);
  const said = readFileSync(path, 'utf8');
  for (const other of ['', 'ready', said.trim().replace('ready', 'unready'), 'ready 1e3\n']) {
    writeFileSync(path, other);
    assert.equal(isReady(path), false, other);
  }
  file.remove();
  assert.equal(existsSync(path), false);
  file.remove();
  assert.throws(() => stateFile(join(folder, 'nowhere', 'state')), {
    code: 'setting.state_file',
  });
  // A folder that went away later ends nothing.
  const inner = join(folder, 'inner');
  mkdirSync(inner);
  const other = stateFile(join(inner, 'state'));
  rmSync(inner, { recursive: true });
  other.write(true);
  assert.equal(isReady(join(inner, 'state')), false);
});
