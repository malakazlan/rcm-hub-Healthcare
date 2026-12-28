import assert from 'node:assert/strict';
import { randomFillSync } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { rootFromFile } from '@rcm/key-store';
import { makeRoot, place, type RootOptions } from './root-run.ts';
import { workshop } from './test-support/certificates.ts';
import { run } from './test-support/run-program.ts';

const shop = workshop();
after(shop.remove);
let folders = 0;
const newFolder = (): string => {
  folders += 1;
  const folder = join(shop.folder, `root-${String(folders)}`);
  mkdirSync(folder);
  return folder;
};
/** Who runs this test: a file of its own is all that another user than root can make. */
const owner = process.getuid?.() ?? 0;

function make(folder: string, options: RootOptions = {}, words = ['make']): [number, string] {
  let said = '';
  const status = makeRoot(words, (line) => (said += line), { folder, owner, ...options });
  return [status, said];
}

test('key root: it is made once, in the form that the service reads, for its owner alone [LD-190]', () => {
  const folder = newFolder();
  const path = join(folder, 'root.key');
  assert.deepEqual(make(folder), [0, 'root: made\n']);
  assert.deepEqual(readdirSync(folder), ['root.key'], 'nothing else is left');
  const { uid, mode, nlink } = lstatSync(path);
  assert.deepEqual([uid, mode & 0o7777, nlink], [owner, 0o400, 1]);
  const text = readFileSync(path, 'latin1');
  assert.match(text, /^1 [0-9a-f]{64}\n$/);
  const { newest, keys } = rootFromFile(path);
  assert.equal(newest, 1);
  assert.equal(keys(1)?.export().toString('hex'), text.slice(2, 66));

  // A second one would make every key of the database unopenable.
  const makesNone = (): never => {
    throw new Error('Seeded');
  };
  assert.deepEqual(make(folder, { random: makesNone }), [1, 'root: there already\n']);
  assert.equal(readFileSync(path, 'latin1'), text);
  assert.deepEqual(readdirSync(folder), ['root.key']);
  // Each is another.
  const second = newFolder();
  make(second);
  assert.notEqual(readFileSync(join(second, 'root.key'), 'latin1'), text);
});

test('key root: the bytes are those of the random source, and are overwritten after the write [LD-190]', () => {
  const folder = newFolder();
  const held: Uint8Array[] = [];
  let given = '';
  const options: RootOptions = {
    random: (bytes) => {
      randomFillSync(bytes);
      bytes[0] = 0x0f;
      given = Buffer.from(bytes).toString('hex');
      held.push(bytes);
    },
    write: (file, bytes) => {
      held.push(bytes);
      return writeSync(file, bytes);
    },
  };
  assert.equal(make(folder, options)[0], 0);
  assert.equal(readFileSync(join(folder, 'root.key'), 'latin1'), `1 ${given}\n`);
  assert.deepEqual(
    held.map(({ length }) => length),
    [32, 67],
  );
  for (const bytes of held) {
    assert.ok(bytes.every((byte) => byte === 0));
    // The runtime moves a small array of its own heap, and leaves the bytes behind.
    assert.equal(bytes.buffer.byteLength, bytes.length);
  }
  // Also when it fails.
  held.length = 0;
  const fails = (): number => {
    throw new Error('Seeded');
  };
  const other = newFolder();
  const failed = make(other, { ...options, sync: fails });
  assert.deepEqual(failed, [3, 'root: it could not be written\n']);
  assert.equal(held.length, 2);
  for (const bytes of held) assert.ok(bytes.every((byte) => byte === 0));
});

test('key root: it is written whole or not at all, and never over another [LD-190]', () => {
  const failing: RootOptions[] = [
    { write: (file, bytes) => writeSync(file, bytes.subarray(0, 40)) },
    {
      write: () => {
        throw new Error('Seeded');
      },
    },
    {
      sync: () => {
        throw new Error('Seeded');
      },
    },
    // After it has its name: the owner cannot be set.
    {
      own: () => {
        throw new Error('Seeded');
      },
    },
  ];
  for (const options of failing) {
    const folder = newFolder();
    assert.deepEqual(make(folder, options), [3, 'root: it could not be written\n']);
    assert.deepEqual(readdirSync(folder), []);
  }
  assert.deepEqual(make('/nowhere'), [3, 'root: it could not be written\n']);

  // Another run made its own between the look and the name.
  const folder = newFolder();
  const path = join(folder, 'root.key');
  const late = make(folder, {
    write: (file, bytes) => {
      writeFileSync(path, 'the other', { mode: 0o400 });
      return writeSync(file, bytes);
    },
  });
  assert.deepEqual(late, [1, 'root: there already\n']);
  assert.equal(readFileSync(path, 'latin1'), 'the other');
  assert.deepEqual(readdirSync(folder), ['root.key']);

  // Whatever stands under the name, also a link that leads nowhere.
  const linked = newFolder();
  symlinkSync('/nowhere/else', join(linked, 'root.key'));
  assert.deepEqual(make(linked), [1, 'root: there already\n']);
  assert.deepEqual(readdirSync(linked), ['root.key']);
});

test('key root: it takes one word, and has none that shows, replaces or removes a root [LD-190]', async (t) => {
  const folder = newFolder();
  const refusal = [2, 'root: give the one word make\n'];
  for (const words of [
    ...[[], ['Make'], ['show'], ['print'], ['replace'], ['remove'], ['--help'], ['']],
    ...[
      ['make', '--replace'],
      ['make', 'make'],
      ['make', '/elsewhere'],
    ],
  ]) {
    assert.deepEqual(make(folder, {}, words), refusal, words.join(' '));
  }
  assert.deepEqual(readdirSync(folder), []);
  assert.deepEqual(place, { folder: '/run/rcm/root', owner: 1105 });
  // The program itself, which knows no other place.
  assert.ok(!existsSync(place.folder), 'this computer is no container of the product');
  const program = join(import.meta.dirname, 'root.ts');
  for (const [words, expected] of [
    [['show'], refusal],
    [['make'], [3, 'root: it could not be written\n']],
  ] as const) {
    const { ended, output } = run(t, {}, [program, ...words]);
    assert.deepEqual([await ended, output()], expected);
  }
});
