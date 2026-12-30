import assert from 'node:assert/strict';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { CacheError, pageCache } from './page-cache.ts';

const folder = mkdtempSync(join(tmpdir(), 'rcm-page-cache-'));
let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(folder, 'cache-'));
});
after(() => {
  rmSync(folder, { recursive: true, force: true });
});

const keyOf = (start: string): string => start.padEnd(64, '0');
const pathOf = (key: string): string => join(directory, key.slice(0, 2), `${key}.png`);
const files = (): string[] =>
  readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((one) => !one.isDirectory())
    .map((one) => join(one.parentPath, one.name));
/** Says that a file was used at this second. */
const usedAt = (key: string, second: number): void => {
  utimesSync(pathOf(key), second, second);
};

test('cache: a picture is had again by its key alone, in a file that is closed to others [FR-P4-085]', async () => {
  const cache = pageCache({ directory, bytes: 1000 });
  const key = keyOf('ab12');
  assert.equal(await cache.find(key), null);
  assert.equal(await cache.open(key), null);
  await cache.put(key, Buffer.from('a picture'));
  assert.deepEqual(files(), [join(directory, 'ab', `${key}.png`)]);
  assert.equal(statSync(pathOf(key)).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(pathOf(key))).mode & 0o777, 0o700);
  assert.equal(await cache.find(key), 9);
  const file = await cache.open(key);
  assert.equal(String(await file?.readFile()), 'a picture');
  await file?.close();
  await cache.drop(key);
  assert.equal(await cache.find(key), null);
});

test('cache: a key that is not 64 hexadecimal letters names no path [FR-P4-085]', async () => {
  const cache = pageCache({ directory, bytes: 1000 });
  for (const wrong of ['', 'ab', `../${keyOf('ab').slice(3)}`, keyOf('AB'), `${keyOf('ab')}\n`]) {
    await assert.rejects(cache.put(wrong, Buffer.from('x')), /the key of a picture/);
    await assert.rejects(cache.open(wrong), /the key of a picture/);
  }
  assert.deepEqual(files(), []);
});

test('cache: what was used longest ago goes first, down to nine tenths, and never what was just put [FR-P4-085]', async () => {
  const cache = pageCache({ directory, bytes: 100 });
  const keys = ['a1', 'a2', 'b3', 'b4'].map(keyOf) as [string, string, string, string];
  for (const [at, key] of keys.entries()) {
    await cache.put(key, Buffer.alloc(25));
    usedAt(key, 1000 + at);
  }
  // Full to the byte is not over.
  assert.equal(files().length, 4);
  // The first is used again, so that the second is the oldest.
  assert.equal(await cache.find(keys[0]), 25);
  const last = keyOf('c5');
  await cache.put(last, Buffer.alloc(20));
  assert.deepEqual(files().sort(), [keys[0], keys[3], last].map(pathOf).sort());

  const large = keyOf('d6');
  await cache.put(large, Buffer.alloc(95));
  assert.deepEqual(files(), [pathOf(large)]);
});

test('cache: a picture larger than the cache is refused and puts nothing out [FR-P4-085]', async () => {
  const cache = pageCache({ directory, bytes: 100 });
  await cache.put(keyOf('a1'), Buffer.alloc(50));
  await assert.rejects(
    cache.put(keyOf('b2'), Buffer.alloc(101)),
    (error) => error instanceof CacheError && error.message === 'page.cache.too_large',
  );
  assert.deepEqual(files(), [pathOf(keyOf('a1'))]);
  await cache.put(keyOf('b2'), Buffer.alloc(100));
});

test('cache: a directory that was taken away is made again, and clearing leaves an empty one [FR-P4-085]', async () => {
  const cache = pageCache({ directory, bytes: 1000 });
  const key = keyOf('ab');
  await cache.put(key, Buffer.from('one'));
  rmSync(directory, { recursive: true });
  assert.equal(await cache.find(key), null);
  assert.equal(await cache.open(key), null);
  await cache.put(key, Buffer.from('two'));
  assert.equal(readFileSync(pathOf(key), 'utf8'), 'two');
  await cache.clear();
  assert.deepEqual(readdirSync(directory), []);
  rmSync(directory, { recursive: true });
  await cache.clear();
});

test('cache: a link or a directory under the name of a picture is no picture [FR-P4-085]', async () => {
  const cache = pageCache({ directory, bytes: 1000 });
  const outside = join(folder, 'outside');
  writeFileSync(outside, 'something else');
  const [link, inner] = [keyOf('a1'), keyOf('a2')];
  mkdirSync(join(directory, 'a1'));
  mkdirSync(join(directory, 'a2', `${inner}.png`), { recursive: true });
  symlinkSync(outside, pathOf(link));
  for (const key of [link, inner]) {
    assert.equal(await cache.find(key), null);
    assert.equal(await cache.open(key), null);
  }
  // It is put out by the new one, and what it led to stays as it was.
  await cache.put(link, Buffer.from('a picture'));
  assert.ok(lstatSync(pathOf(link)).isFile());
  assert.equal(readFileSync(outside, 'utf8'), 'something else');
});

test('cache: a picture that cannot be written leaves nothing half written [FR-P4-085]', async () => {
  const cache = pageCache({ directory, bytes: 1000 });
  const key = keyOf('a1');
  mkdirSync(pathOf(key), { recursive: true });
  await assert.rejects(cache.put(key, Buffer.from('a picture')));
  assert.deepEqual(files(), []);
});
