import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { containers } from './deployed.ts';
import { image } from './image.ts';

const one = containers('rcm-app');
const other = containers('rcm-app');
after(() => {
  one.removeAll();
  other.removeAll();
});

test('db: two suites that build the same image at a time do not take it from each other', () => {
  const folder = one.makeFolder();
  writeFileSync(join(folder, 'Dockerfile'), `FROM ${image}\nLABEL built=here\n`);
  const isThere = (built: string): boolean =>
    one.attempted(['image', 'inspect', built]).status === 0;

  const first = one.buildImage('sample', folder);
  const second = other.buildImage('sample', folder);
  assert.ok(isThere(first), 'the second build took the first away');
  one.removeAll();
  assert.ok(isThere(second), 'the end of the first suite took the second away');
  other.removeAll();
  assert.ok(!isThere(first) && !isThere(second), 'an image is left');
});
