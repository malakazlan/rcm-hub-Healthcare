import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import promises, { open, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { after, test } from 'node:test';
import * as index from './index.ts';
import { directoryStore, ObjectStoreError, type ObjectStore } from './index.ts';
import { inside } from './store.ts';

const parent = mkdtempSync(join(tmpdir(), 'rcm-objects-'));
after(() => {
  rmSync(parent, { recursive: true, force: true });
});

let made = 0;
/** A store on a directory of its own. */
function fresh(): { root: string; store: ObjectStore } {
  made += 1;
  const root = join(parent, `root-${String(made)}`);
  mkdirSync(root);
  return { root, store: directoryStore(root) };
}

const uuid = 'ab000000-0000-4000-8000-000000000001';
const location = `ab/${uuid}`;
const partial = `ab/.${uuid}.put`;
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

/** The texts as a source, one chunk each. */
async function* chunks(...texts: string[]): AsyncGenerator<Uint8Array> {
  for (const text of texts) yield await Promise.resolve(utf8(text));
}
async function* cutAfter(text: string, error: Error): AsyncGenerator<Uint8Array> {
  yield await Promise.resolve(utf8(text));
  throw error;
}
async function read(source: AsyncIterable<Uint8Array>): Promise<string> {
  const parts: Uint8Array[] = [];
  for await (const part of source) parts.push(part);
  return Buffer.concat(parts).toString('utf8');
}
/** The act ends in an error of the store, which says its reason and names no location. */
async function refused(act: () => unknown, reason: string, code: string | null = null) {
  try {
    await act();
  } catch (error) {
    assert.ok(error instanceof ObjectStoreError, String(error));
    assert.deepEqual([error.reason, error.code], [reason, code]);
    assert.ok(!`${error.message} ${JSON.stringify(error)}`.includes(uuid));
    assert.equal(error.cause, undefined);
    return;
  }
  assert.fail(`nothing was refused as ${reason}`);
}

test('object store: a location is written once, and an absent one is deleted without a word [ADR-029]', async () => {
  const { root, store } = fresh();
  assert.deepEqual(await store.put(location, chunks('first ', 'bytes')), { size: 11 });
  assert.equal(readFileSync(join(root, 'ab', uuid), 'utf8'), 'first bytes');
  assert.equal(await read(store.get(location)), 'first bytes');
  assert.deepEqual(await store.head(location), { size: 11 });

  // A second put reads nothing of its source and leaves the first bytes.
  let isRead = false;
  const second = (async function* () {
    isRead = true;
    yield* chunks('other');
  })();
  await refused(() => store.put(location, second), 'exists');
  assert.equal(isRead, false);
  assert.equal(await read(store.get(location)), 'first bytes');
  assert.deepEqual(readdirSync(join(root, 'ab')), [uuid]);

  await store.delete(location);
  await store.delete(location);
  await store.delete('cd/cd000000-0000-4000-8000-000000000001');
  assert.equal(await store.head(location), null);
  await refused(() => read(store.get(location)), 'not_found');
  await refused(() => read(store.get('cd/cd000000-0000-4000-8000-000000000001')), 'not_found');
  assert.ok(existsSync(join(root, 'ab')), 'the directory stays');

  // An object of no bytes is an object.
  assert.deepEqual(await store.put(location, chunks()), { size: 0 });
  assert.deepEqual(await store.head(location), { size: 0 });
  assert.equal(await read(store.get(location)), '');
});

test('object store: of two puts at once on one location one is taken [ADR-029]', async () => {
  const { store } = fresh();
  const results = await Promise.allSettled([
    store.put(location, chunks('one')),
    store.put(location, chunks('two')),
  ]);
  assert.deepEqual(results.map(({ status }) => status).sort(), ['fulfilled', 'rejected']);
  const won = results.findIndex(({ status }) => status === 'fulfilled');
  assert.equal(await read(store.get(location)), ['one', 'two'][won]);
});

test('object store: a put that was cut keeps its location taken, and nobody lists it [ADR-029]', async () => {
  const { root, store } = fresh();
  mkdirSync(join(root, 'ab'));
  writeFileSync(join(root, partial), 'half');
  await refused(() => store.put(location, chunks('whole')), 'exists');
  assert.equal(readFileSync(join(root, partial), 'utf8'), 'half');
  assert.deepEqual(await store.list(), []);
  assert.equal(await store.head(location), null);
  await refused(() => read(store.get(location)), 'not_found');
});

test('object store: a source that fails leaves nothing, and its own error is thrown on [ADR-029]', async () => {
  const { root, store } = fresh();
  const error = new Error('the source ended');
  await assert.rejects(store.put(location, cutAfter('half', error)), (thrown) => thrown === error);
  assert.deepEqual(readdirSync(join(root, 'ab')), []);
  assert.deepEqual(await store.put(location, chunks('whole')), { size: 5 });
});

test('object store: the list holds the locations, sorted, and nothing else [ADR-029]', async () => {
  const { root, store } = fresh();
  const all = [
    'ab/ab000000-0000-4000-8000-000000000001',
    'ab/ab000000-0000-4000-8000-000000000002',
    'ac/ac000000-0000-4000-8000-000000000001',
    'cd/cd000000-0000-4000-8000-000000000001',
  ];
  for (const one of all.toReversed()) await store.put(one, chunks('x'));
  writeFileSync(join(root, 'ab', '.ab000000-0000-4000-8000-000000000003.put'), 'half');
  writeFileSync(join(root, 'ab', 'note'), 'no object');
  writeFileSync(join(root, 'ae'), 'no directory');
  mkdirSync(join(root, 'lost+found'));
  assert.deepEqual(await store.list(), all);
  assert.deepEqual(await store.list(''), all);
  assert.deepEqual(await store.list('a'), all.slice(0, 3));
  assert.deepEqual(await store.list('ab'), all.slice(0, 2));
  assert.deepEqual(await store.list('ef'), []);
  for (const prefix of ['abc', 'AB', '..', 'ab/', '/', 'g']) {
    await refused(() => store.list(prefix), 'bad_location');
  }
});

test('object store: what is no location of ours is refused before the disk is touched [FR-P4-020]', async () => {
  const { root, store } = fresh();
  // With the root gone every call to the disk would say so instead.
  rmSync(root, { recursive: true });
  for (const wrong of [
    '',
    uuid,
    `../${uuid}`,
    '../../etc/passwd',
    `/ab/${uuid}`,
    join(root, 'ab', uuid),
    `ab/cd/${uuid}`,
    `ab/${uuid}/x`,
    `ab/../ab/${uuid}`,
    `AB/${uuid.toUpperCase()}`,
    `ab/${uuid.toUpperCase()}`,
    `ab\\${uuid}`,
    `ab/${uuid}\n`,
    `ab/${uuid}\0`,
    partial,
    `ab/${uuid.replaceAll('-', '')}`,
    [location] as unknown as string,
  ]) {
    await refused(() => store.put(wrong, chunks('x')), 'bad_location');
    await refused(() => read(store.get(wrong)), 'bad_location');
    await refused(() => store.head(wrong), 'bad_location');
    await refused(() => store.delete(wrong), 'bad_location');
  }
  // A right one does reach the disk.
  await refused(() => store.put(location, chunks('x')), 'io', 'ENOENT');
});

test('object store: a path outside the root is refused, a neighbour with the same start too [FR-P4-020]', () => {
  const root = join(parent, 'objects');
  assert.equal(inside(root, location), join(root, 'ab', uuid));
  assert.equal(inside(sep, location), join(sep, 'ab', uuid));
  for (const wrong of ['../objects-other/x', '..', '.', '', 'ab/../../x']) {
    assert.throws(
      () => inside(root, wrong),
      (error) => error instanceof ObjectStoreError && error.reason === 'bad_location',
      wrong,
    );
  }
});

test('object store: the root is an absolute path of a directory that is there [ADR-029]', async () => {
  const file = join(parent, 'file');
  writeFileSync(file, 'x');
  for (const root of ['', '.', 'objects', join(parent, 'absent'), file, join(file, 'x')]) {
    await refused(() => directoryStore(root), 'bad_root');
  }
  assert.deepEqual(Object.keys(index).sort(), ['ObjectStoreError', 'directoryStore']);
});

test('object store: a put is on disk before it answers [ADR-029]', async (t) => {
  const { root, store } = fresh();
  const steps: string[] = [];
  const probe = await open(root);
  const handles = Object.getPrototypeOf(probe) as FileHandle;
  await probe.close();
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called with its handle below
  const { sync } = handles;
  const { rename } = promises;
  /** What the handle is of, by its number on the disk. */
  const nameOf = async (handle: FileHandle): Promise<string> => {
    const { ino } = await handle.stat();
    return (
      ['.', 'ab', partial, location].find(
        (path) => existsSync(join(root, path)) && statSync(join(root, path)).ino === ino,
      ) ?? 'another'
    );
  };
  t.mock.method(handles, 'sync', async function (this: FileHandle) {
    steps.push(`sync ${await nameOf(this)} of ${String((await this.stat()).size > 0)}`);
    await sync.call(this);
    steps.push('synced');
  });
  t.mock.method(promises, 'rename', async (from: string, to: string) => {
    steps.push('rename');
    await rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    await store.put(location, chunks('whole'));
    steps.push('answered');
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  const directories =
    process.platform === 'win32' ? [] : ['sync ab of true', 'synced', 'sync . of true', 'synced'];
  assert.deepEqual(steps, [
    `sync ${partial} of true`,
    'synced',
    'rename',
    ...directories,
    'answered',
  ]);
});

test('object store: a put whose sync fails says so and leaves nothing [ADR-029]', async (t) => {
  const { root, store } = fresh();
  const probe = await open(root);
  const handles = Object.getPrototypeOf(probe) as FileHandle;
  await probe.close();
  // The first is of the file, the second of its directory, when the object has its name.
  for (const failing of process.platform === 'win32' ? [1] : [1, 2, 3]) {
    let calls = 0;
    const mocked = t.mock.method(handles, 'sync', () => {
      calls += 1;
      return calls === failing
        ? Promise.reject(Object.assign(new Error(`failed at ${location}`), { code: 'EIO' }))
        : Promise.resolve();
    });
    await refused(() => store.put(location, chunks('whole')), 'io', 'EIO');
    mocked.mock.restore();
    assert.deepEqual(readdirSync(join(root, 'ab')), [], String(failing));
  }
});

test(
  'object store: no symlink is followed [FR-P4-020]',
  { skip: process.platform === 'win32' && 'a symlink needs a right of its own on Windows' },
  async () => {
    const { root, store } = fresh();
    const elsewhere = join(parent, 'elsewhere');
    writeFileSync(elsewhere, 'not of the store');
    mkdirSync(join(root, 'ab'));
    symlinkSync(elsewhere, join(root, location));
    await refused(() => read(store.get(location)), 'io', 'ELOOP');
    await refused(() => store.head(location), 'io', 'ELOOP');
    await refused(() => store.delete(location), 'io', 'ELOOP');
    await refused(() => store.put(location, chunks('x')), 'io', 'ELOOP');
    assert.deepEqual(await store.list(), []);

    // Nor one in the place of the directory above it.
    const outside = join(parent, 'outside');
    mkdirSync(outside);
    const other = 'cd000000-0000-4000-8000-000000000001';
    writeFileSync(join(outside, other), 'not of the store');
    symlinkSync(outside, join(root, 'cd'));
    await refused(() => read(store.get(`cd/${other}`)), 'io', 'ELOOP');
    await refused(() => store.head(`cd/${other}`), 'io', 'ELOOP');
    await refused(() => store.delete(`cd/${other}`), 'io', 'ELOOP');
    const absent = 'cd000000-0000-4000-8000-000000000002';
    await refused(() => store.put(`cd/${absent}`, chunks('x')), 'io', 'ELOOP');
    assert.deepEqual(await store.list(), []);
    assert.deepEqual(readdirSync(outside), [other]);
    assert.equal(readFileSync(elsewhere, 'utf8'), 'not of the store');
  },
);

test('object store: a directory at a location is no object [ADR-029]', async () => {
  const { root, store } = fresh();
  mkdirSync(join(root, location), { recursive: true });
  await refused(() => read(store.get(location)), 'io');
  await refused(() => store.head(location), 'io');
  await refused(() => store.delete(location), 'io');
  assert.ok(existsSync(join(root, location)));
});
