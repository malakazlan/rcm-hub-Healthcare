import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomFillSync } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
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
    {
      syncFolder: () => {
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
});

const unfinished = [3, 'root: a run before this one did not finish\n'];
/** The files of a folder: their names, modes, owners, further names and what is in them. */
const listed = (folder: string): unknown[] =>
  readdirSync(folder)
    .sort()
    .map((name) => {
      const path = join(folder, name);
      const { ino, uid, mode, nlink, mtimeMs } = lstatSync(path);
      const text = lstatSync(path).isFile() ? readFileSync(path, 'latin1') : '';
      return [name, ino, uid, mode, nlink, mtimeMs, text];
    });

test('key root: what a killed run left is told apart from a root that is there, and is left as it is [LD-190]', () => {
  /** A folder with a root that is right, and what is done to it. */
  const folderWith = (change: (path: string, folder: string) => void): string => {
    const folder = newFolder();
    assert.equal(make(folder)[0], 0);
    change(join(folder, 'root.key'), folder);
    return folder;
  };
  const beside = '.root.key.0123456789abcdef';
  const states: Record<string, [folder: string, owner?: number]> = {
    'killed before the root had its name': [
      folderWith((path, folder) => {
        renameSync(path, join(folder, beside));
      }),
    ],
    'killed before the root had its owner': [
      folderWith((path, folder) => {
        linkSync(path, join(folder, beside));
      }),
      owner + 1,
    ],
    'killed before its other name was gone': [
      folderWith((path, folder) => {
        linkSync(path, join(folder, beside));
      }),
    ],
    'a root of another owner alone': [folderWith(() => undefined), owner + 1],
    'a root with a second name elsewhere': [
      folderWith((path) => {
        linkSync(path, join(newFolder(), 'elsewhere'));
      }),
    ],
    'a root that others may read': [
      folderWith((path) => {
        chmodSync(path, 0o440);
      }),
    ],
    'a root that its owner may write': [
      folderWith((path) => {
        chmodSync(path, 0o600);
      }),
    ],
    'a link that leads nowhere': [
      folderWith((path) => {
        rmSync(path);
        symlinkSync('/nowhere/else', path);
      }),
    ],
    'a pipe, right in all but its kind': [
      folderWith((path) => {
        rmSync(path);
        assert.equal(spawnSync('mkfifo', ['-m', '400', path]).status, 0);
      }),
    ],
    'a link to a folder': [
      folderWith((path) => {
        rmSync(path);
        symlinkSync(shop.folder, path);
      }),
    ],
  };
  for (const [state, [folder, asOwner = owner]] of Object.entries(states)) {
    const before = listed(folder);
    let isAsked = false;
    const random = (): void => {
      isAsked = true;
    };
    assert.deepEqual(make(folder, { owner: asOwner, random }), unfinished, state);
    assert.deepEqual(listed(folder), before, state);
    assert.ok(!isAsked, state);
  }
  // The control: the same root, and nothing done to it.
  assert.deepEqual(make(folderWith(() => undefined)), [1, 'root: there already\n']);

  // One that another run is about to finish: it has its name already, and still the other.
  const folder = newFolder();
  const late = make(folder, {
    write: (file, bytes) => {
      writeFileSync(join(folder, beside), 'the other', { mode: 0o400 });
      linkSync(join(folder, beside), join(folder, 'root.key'));
      return writeSync(file, bytes);
    },
  });
  assert.deepEqual(late, unfinished);
  assert.deepEqual(readdirSync(folder).sort(), [beside, 'root.key']);
});

test('key root: it is on the disk under its one name, for its owner, before it is said to be made [LD-190]', () => {
  const folder = newFolder();
  const path = join(folder, 'root.key');
  const steps: string[] = [];
  const isNamed = (): boolean => readdirSync(folder).includes('root.key');
  const options: RootOptions = {
    sync: () => steps.push(`the file, ${isNamed() ? 'named' : 'without its name'}`),
    own: () => steps.push('its owner'),
    syncFolder: (of) => {
      steps.push(`the folder ${String(of === folder)} ${readdirSync(folder).join()}`);
    },
  };
  assert.deepEqual(make(folder, options), [0, 'root: made\n']);
  assert.deepEqual(steps, [
    'the file, without its name',
    'its owner',
    'the file, named',
    'the folder true root.key',
  ]);
  assert.equal(lstatSync(path).nlink, 1);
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
