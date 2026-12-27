import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { containers } from './deployed.ts';
import { committedCopy, startRegistry } from './publishing.ts';

const suite = containers('rcm-pub');
after(suite.removeAll);

test('db: the registry of a test takes one token, comes back where it was, and goes [LD-15/121]', async () => {
  const { registry: pinned } = JSON.parse(
    readFileSync(join(import.meta.dirname, '../../../deploy/test-registry/pins.json'), 'utf8'),
  ) as { registry: { version: string; image: string } };
  assert.match(pinned.image, /^registry@sha256:[0-9a-f]{64}$/);

  const own = containers('rcm-pub');
  try {
    const registry = await startRegistry(own);
    assert.match(registry.address, /^127\.0\.0\.1:\d+$/);
    const runs = own.run(['inspect', '--format={{.Config.Image}}', registry.container]).trim();
    assert.equal(runs, pinned.image);
    assert.match(
      own.run(['exec', registry.container, 'registry', '--version']),
      new RegExp(` ${pinned.version.replaceAll('.', '\\.')}\n$`),
    );

    const asked = async (token: string): Promise<number> => {
      const pair = Buffer.from(`${registry.user}:${token}`).toString('base64');
      const headers = { authorization: `Basic ${pair}` };
      return (await fetch(`http://${registry.address}/v2/`, { headers })).status;
    };
    assert.equal(await asked(registry.token), 200);
    assert.equal(await asked(`${registry.token}x`), 401);
    assert.equal((await fetch(`http://${registry.address}/v2/`)).status, 401);
    assert.deepEqual(await registry.tagsOf('own/repository/database'), []);

    registry.stop();
    await assert.rejects(asked(registry.token));
    await registry.start();
    assert.equal(await asked(registry.token), 200);
    own.removeAll();
    assert.notEqual(suite.attempted(['inspect', registry.container]).status, 0);
  } finally {
    own.removeAll();
  }
});

test('db: an image that a command under test built goes with the suite', () => {
  const own = containers('rcm-pub');
  const folder = own.makeFolder();
  writeFileSync(join(folder, 'Dockerfile'), 'FROM scratch\nLABEL built=here\n');
  const name = `rcm-pub-built-elsewhere:${process.pid.toString()}`;
  own.owns('image', name);
  suite.run(['build', '--quiet', `--tag=${name}`, folder]);
  own.removeAll();
  assert.notEqual(suite.attempted(['image', 'inspect', name]).status, 0);
});

test('db: the copy of the repository is one commit of the tree in work [ADR-001]', () => {
  const copy = committedCopy(suite);
  assert.match(copy.commit, /^[0-9a-f]{40}$/);
  assert.equal(copy.git('rev-parse', 'HEAD'), copy.commit);
  assert.equal(copy.git('status', '--porcelain'), '');
  const own = 'packages/test-db/src/publishing.test.ts';
  assert.equal(
    readFileSync(join(copy.folder, own), 'utf8'),
    readFileSync(import.meta.filename, 'utf8'),
  );
  assert.ok(!existsSync(join(copy.folder, 'node_modules')));
});
