import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import {
  fetchPackage,
  poolerPackages,
  poolerVersion,
  verified,
  type PoolerPackage,
} from './pooler.ts';

const genuine = Buffer.from('the package as it was pinned');
const served: string[] = [];
const http = createServer((request, response) => {
  served.push(request.url ?? '');
  if (request.url === '/silent') return;
  if (request.url === '/gone') response.writeHead(404).end();
  else response.end(request.url === '/genuine' ? genuine : 'another file under the same name');
});
let base: string;
before(async () => {
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${String((http.address() as AddressInfo).port)}`;
});
after(() => {
  http.closeAllConnections();
  http.close();
});

const pinned = (...paths: string[]): PoolerPackage => ({
  file: 'sample.deb',
  addresses: paths.map((path) => base + path),
  checksum: { algorithm: 'sha256', value: createHash('sha256').update(genuine).digest('hex') },
});

test('db: a package with another checksum than the pinned one is refused', () => {
  const wanted = pinned();
  assert.equal(verified(genuine, wanted), genuine);
  assert.throws(
    () => verified(Buffer.concat([genuine, Buffer.from(' ')]), wanted),
    /sample\.deb has another checksum than the pinned one/,
  );
  // The algorithm the pin names is the one that is used.
  const longer: PoolerPackage = {
    ...wanted,
    checksum: { algorithm: 'sha512', value: createHash('sha512').update(genuine).digest('hex') },
  };
  assert.equal(verified(genuine, longer), genuine);
  assert.throws(
    () => verified(genuine, { ...wanted, checksum: { ...wanted.checksum, algorithm: 'sha512' } }),
    /another checksum/,
  );
});

test('db: a package is taken from the first address that serves the pinned file', async () => {
  served.length = 0;
  assert.deepEqual(await fetchPackage(pinned('/gone', '/changed', '/genuine', '/never')), genuine);
  assert.deepEqual(served, ['/gone', '/changed', '/genuine']);
  await assert.rejects(
    fetchPackage(pinned('/gone', '/changed')),
    /could not be fetched:\n.*\/gone: answered 404\n.*\/changed: sample\.deb has another checksum/,
  );
  // An address that accepts and never answers is given up, and the next one is asked.
  const began = Date.now();
  assert.deepEqual(await fetchPackage(pinned('/silent', '/genuine'), 300), genuine);
  assert.ok(Date.now() - began < 5000, 'it waited longer than it was told to');
});

test('db: every pooler package is pinned by a checksum, has an archive address and is one version', () => {
  assert.deepEqual(
    poolerPackages.map(({ file }) => file),
    ['libcares2.deb', 'libevent.deb', 'pgbouncer.deb'],
  );
  for (const { addresses, checksum } of poolerPackages) {
    assert.equal(addresses.length, 2);
    assert.match(
      checksum.value,
      checksum.algorithm === 'sha256' ? /^[0-9a-f]{64}$/ : /^[0-9a-f]{128}$/,
    );
    // One exact file: a name with a version in it, never "latest".
    for (const address of addresses) assert.match(address, /_\d[^/]*_amd64\.deb$/);
  }
  assert.match(poolerPackages[2]?.addresses[0] ?? '', new RegExp(`/pgbouncer_${poolerVersion}-`));
});
