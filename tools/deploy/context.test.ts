import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { fetchPinned, writeContext, type PinnedPackage } from './context.ts';

const genuine = Buffer.from('the package as it was pinned');
const folder = mkdtempSync(join(tmpdir(), 'rcm-context-'));
const http = createServer((request, response) => {
  if (request.url === '/silent') return;
  if (request.url === '/gone') response.writeHead(404).end();
  else if (request.url?.startsWith('/moved')) {
    response.writeHead(302, { location: request.url.slice('/moved'.length) }).end();
  } else response.end(request.url === '/genuine' ? genuine : 'another file under the same name');
});
let base: string;
before(async () => {
  await new Promise<void>((resolved) => http.listen(0, '127.0.0.1', resolved));
  base = `http://127.0.0.1:${String((http.address() as AddressInfo).port)}`;
});
after(() => {
  http.closeAllConnections();
  http.close();
  rmSync(folder, { recursive: true, force: true });
});

const pinned = (...paths: string[]): PinnedPackage => ({
  file: 'sample.deb',
  addresses: paths.map((path) => base + path),
  checksum: { algorithm: 'sha256', value: createHash('sha256').update(genuine).digest('hex') },
});

test('context: a package is taken only as it was pinned, from the first address that has it [ADR-001]', async () => {
  assert.deepEqual(
    await fetchPinned(pinned('/silent', '/gone', '/changed', '/genuine'), 300),
    genuine,
  );
  await assert.rejects(
    fetchPinned(pinned('/gone', '/changed')),
    /sample\.deb could not be fetched: .*answered 404; .*served another file than the pinned/,
  );
  // An address that sends elsewhere is followed, and what is there is held against the pin.
  assert.deepEqual(await fetchPinned(pinned('/moved/genuine')), genuine);
  await assert.rejects(fetchPinned(pinned('/moved/changed')), /another file than the pinned/);
});

test('context: it holds the folder of the image and the packages, and nothing old [ADR-001]', async () => {
  const made = join(folder, 'made');
  await writeContext('database', made, [pinned('/genuine')]);
  const tracked = readdirSync(resolve(import.meta.dirname, '../../deploy/database'));
  assert.deepEqual(readdirSync(made).sort(), [...tracked, 'packages'].sort());
  assert.deepEqual(readdirSync(join(made, 'packages')), ['sample.deb']);
  assert.deepEqual(readFileSync(join(made, 'packages/sample.deb')), genuine);

  await assert.rejects(writeContext('database', made, [pinned('/genuine')]), /is not empty/);
  // The name of a pin is the name of a file in that folder, and nothing else.
  for (const file of ['../rcm-health', '/tmp/x.deb', 'a/b.deb', '..', '.hidden', '', 'a\nb']) {
    const place = join(folder, 'named');
    await assert.rejects(
      writeContext('database', place, [{ ...pinned('/genuine'), file }]),
      /is not a plain file name/,
      file,
    );
    assert.ok(!existsSync(place));
  }
  // A package that cannot be had leaves nothing that could be built.
  const refused = join(folder, 'refused');
  await assert.rejects(writeContext('database', refused, [pinned('/changed')]), /pinned/);
  assert.deepEqual(readdirSync(refused), []);
});

test('context: the command says how it is used and ends with a code [ADR-001]', () => {
  const run = (...args: string[]): { status: number | null; stderr: string } =>
    spawnSync(process.execPath, [join(import.meta.dirname, 'main.ts'), ...args], {
      encoding: 'utf8',
    });
  const place = join(folder, 'command');
  for (const args of [[], ['nothing', place], ['database', place, 'more']]) {
    const { status, stderr } = run(...args);
    assert.equal(status, 2);
    assert.match(stderr, /^deploy:context: name one image \(database\), then its folder\n$/);
  }
  assert.ok(!existsSync(place));
  const full = join(folder, 'full');
  writeFileSync(full, '');
  assert.equal(run('database', full).status, 1, 'a file where the folder should be');
});
