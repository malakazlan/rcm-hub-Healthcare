import assert from 'node:assert/strict';
import { test } from 'node:test';
import { needsRuntime, run } from './run.ts';

/** Longer than what waits unread between two programs: a write to one that has gone fails. */
const long = Buffer.alloc(2 ** 20, 'x');

test('db: a program that ends without reading its input is reported by how it ended', () => {
  assert.throws(() => run('sh', ['-c', 'echo refused >&2; exit 3'], long), {
    message: 'sh -c failed: refused',
  });
  assert.throws(() => run('sh', ['-c', 'kill -9 $$'], long), { message: 'sh -c was cut off' });
  assert.equal(run('sh', ['-c', 'echo enough'], long), 'enough\n');
});

test('db: a file for a container that is not there is refused with the reason', () => {
  // As the packages of the pooler are written.
  const args = ['exec', '--interactive', 'rcm-test-not-there', 'sh', '-c', 'cat > /tmp/file'];
  assert.throws(
    () => run(process.env.CONTAINER_CLI ?? 'docker', args, long),
    /exec failed: Error.*No such container: rcm-test-not-there$/,
  );
});

test('db: a program that is not there is still named as what the test needs', () => {
  assert.throws(() => run('no-such-container-program', ['exec'], long), { message: needsRuntime });
});
