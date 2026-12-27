import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { before, test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { containers } from '../deployed.ts';
import { image } from '../image.ts';
import '../index.ts';

// A suite with a small deployment, which works on until it is interrupted. The start of
// the names of all it makes comes from the test that runs it.
const { buildImage, makeFolder, makeNetwork, makeVolume, once, start } = containers(
  process.env.TEST_PREFIX ?? '',
);

before(() => {
  const folder = makeFolder();
  writeFileSync(join(folder, 'Dockerfile'), `FROM ${image}\n`);
  const built = buildImage('sample', folder);
  const options = [`--network=${makeNetwork()}`, `--volume=${makeVolume('data')}:/data`];
  start('first', options, built, 'sleep', '300');
  start('last', options, built, 'sleep', '300');
});

test('it works', async (t) => {
  for (;;) {
    // Each is told to the runner, as the tests of a suite are.
    await t.test('it asks', async () => {
      once(['--network=none'], image, ['true']);
      await pause(50);
    });
  }
});
