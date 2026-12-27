import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes, type KeyObject } from 'node:crypto';
import {
  chmodSync,
  chownSync,
  closeSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { inspect } from 'node:util';
import { rootFromFile } from './index.ts';
import { bytesOf, rootsIn } from './root.ts';
import { wiped } from './test-support/bench.ts';
import { formsOf } from './test-support/secrets.ts';

/** A folder of the test, removed with it, and a function that writes a file into it. */
function folder(t: TestContext): (name: string, text: string | Buffer, mode?: number) => string {
  const made = mkdtempSync(join(tmpdir(), 'key-store-'));
  t.after(() => {
    rmSync(made, { recursive: true, force: true });
  });
  return (name, text, mode = 0o600) => {
    const path = join(made, name);
    writeFileSync(path, text);
    // Not left to the creation, which the mask of the process bounds.
    chmodSync(path, mode);
    return path;
  };
}

const bytes = (key: KeyObject | undefined): string | undefined => key?.export().toString('hex');

/** The one text of a refusal, and nowhere in it a byte of the file. */
function refused(path: string, reason: string, keys: Buffer[] = []): void {
  assert.throws(
    () => rootFromFile(path),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.name, 'RootFileError');
      assert.equal(error.message, `the root file ${path}: ${reason}`);
      const said = inspect(error, { depth: null, showHidden: true });
      for (const form of keys.flatMap(formsOf)) assert.ok(!said.includes(form));
      return true;
    },
  );
}

test('key store: the root is read from a file by version [ADR-021]', (t) => {
  const write = folder(t);
  const [one, two, last] = [randomBytes(32), randomBytes(32), randomBytes(32)];
  const text = [
    '# roots, invented for a test',
    `2 ${two.toString('hex')}`,
    '',
    `1 ${one.toString('hex').toUpperCase()}`,
    '  ',
    `65535 ${last.toString('hex')}`,
  ].join('\n');
  // With and without an end to its last line.
  for (const [name, whole] of [
    ['with', `${text}\n`],
    ['without', text],
  ] as const) {
    const { keys, newest } = rootFromFile(write(name, whole));
    assert.equal(newest, 65_535);
    for (const [version, key] of [
      [1, one],
      [2, two],
      [65_535, last],
    ] as const) {
      const found = keys(version);
      assert.equal(found?.type, 'secret');
      assert.equal(bytes(found), key.toString('hex'));
    }
    for (const version of [0, 3, 65_534, 65_536, -1, 1.5, NaN]) {
      assert.equal(keys(version), undefined, String(version));
    }
  }
  const single = rootFromFile(write('single', `7 ${one.toString('hex')}`, 0o400));
  assert.equal(single.newest, 7);
});

test('key store: a root file that others can reach is refused [ADR-021]', (t) => {
  const write = folder(t);
  const key = randomBytes(32);
  const text = `1 ${key.toString('hex')}\n`;
  const path = write('root', text);
  const open = 'its mode gives more than its owner may have (0600)';

  for (const mode of [0o640, 0o620, 0o610, 0o604, 0o602, 0o601, 0o644, 0o666, 0o700, 0o4600]) {
    chmodSync(path, mode);
    refused(path, open, [key]);
  }
  chmodSync(path, 0o600);
  assert.equal(rootFromFile(path).newest, 1);

  refused(`${path}-nowhere`, 'it is not there');
  symlinkSync(path, `${path}-link`);
  refused(`${path}-link`, 'it is not a regular file', [key]);
  mkdirSync(`${path}-folder`, { mode: 0o700 });
  refused(`${path}-folder`, 'it is not a regular file');
  refused(`${path}/under`, 'it is not there');

  // Of another user: made so by the superuser, or found by anybody else.
  const others = process.geteuid?.() === 0 ? write('others', text) : '/etc/passwd';
  if (others !== '/etc/passwd') chownSync(others, 65_534, 65_534);
  refused(others, 'it belongs to another user', [key]);
});

test('key store: a root file that is swapped while it is opened is refused [ADR-021]', (t) => {
  const write = folder(t);
  const key = randomBytes(32);
  const text = `1 ${key.toString('hex')}\n`;
  const [path, other] = [write('root', text), write('other', text)];
  const seen = lstatSync(path);
  const read = bytesOf(path, seen);
  assert.ok(read.length >= text.length && Buffer.from(read).toString('latin1').startsWith(text));

  const swapped = {
    name: 'RootFileError',
    message: `the root file ${path}: it changed while it was opened`,
  };
  // Another file under its name, one that was opened up, and a link: each since it was seen.
  chmodSync(path, 0o644);
  assert.throws(() => bytesOf(path, seen), swapped);
  renameSync(other, path);
  assert.throws(() => bytesOf(path, seen), swapped);
  rmSync(path);
  symlinkSync(write('third', text), path);
  assert.throws(() => bytesOf(path, seen), swapped);
  rmSync(path);
  assert.throws(() => bytesOf(path, seen), swapped);
});

/** Whether this process has the file open: the system lists what it has open as links. */
const isOpen = (path: string): boolean =>
  readdirSync('/proc/self/fd').some((file) => {
    try {
      return readlinkSync(`/proc/self/fd/${file}`) === path;
    } catch {
      // The list itself was open while it was read.
      return false;
    }
  });

test('key store: a root file is closed and its bytes are nought, also when it is refused [ADR-021]', async (t) => {
  const write = folder(t);
  const key = randomBytes(32);
  const line = `1 ${key.toString('hex')}\n#`;
  const path = write('root', line);
  const held = openSync(path, 'r');
  assert.ok(isOpen(path));
  closeSync(held);
  rootFromFile(path);
  assert.ok(!isOpen(path));

  const seen = lstatSync(path);
  chmodSync(path, 0o644);
  assert.throws(() => bytesOf(path, seen), { name: 'RootFileError' });
  assert.ok(!isOpen(path));

  // One that is too long was read before that was known.
  const long = write('long', line.padEnd(65_537, '.'));
  const contents = await wiped(() => {
    refused(long, 'it is longer than 64 KiB', [key]);
  }, 65_537);
  assert.deepEqual(
    contents.map((bytes) => bytes.toString('latin1')),
    [line.padEnd(65_537, '.')],
  );
  assert.ok(!isOpen(long));
});

test('key store: a pipe in the place of the root file is not waited for [ADR-021]', (t) => {
  const write = folder(t);
  const seen = write('root', '# seen');
  const pipe = `${seen}-pipe`;
  assert.equal(spawnSync('mkfifo', ['-m', '600', pipe], { timeout: 20_000 }).status, 0);
  refused(pipe, 'it is not a regular file');

  // Put there after the file was seen. In a process of its own: to wait in `open` stops
  // everything, a time limit of a test as well.
  const program = `
    import { lstatSync } from 'node:fs';
    import { bytesOf } from ${JSON.stringify(new URL('root.ts', import.meta.url).href)};
    try { bytesOf(process.argv[2], lstatSync(process.argv[1])); }
    catch (error) { process.stdout.write(error.message); }`;
  const { signal, stdout } = spawnSync(
    process.execPath,
    ['--input-type=module', '--eval', program, seen, pipe],
    { encoding: 'utf8', timeout: 20_000 },
  );
  assert.equal(signal, null, 'it waited');
  assert.equal(stdout, `the root file ${pipe}: it changed while it was opened`);
});

test('key store: a root file of another form is refused, and nothing of it is said [ADR-021]', (t) => {
  const write = folder(t);
  const key = randomBytes(32);
  const other = randomBytes(32);
  const hex = key.toString('hex');
  const form = (line: number): string =>
    `line ${String(line)} is not a version from 1 to 65535 and 64 hexadecimal characters`;

  for (const line of [
    hex,
    `1${hex}`,
    `1  ${hex}`,
    `1\t${hex}`,
    ` 1 ${hex}`,
    `1 ${hex} `,
    `1 ${hex}\r`,
    `1 ${hex} # the first`,
    `0 ${hex}`,
    `01 ${hex}`,
    `65536 ${hex}`,
    `100000 ${hex}`,
    `-1 ${hex}`,
    `1.5 ${hex}`,
    `x ${hex}`,
    ` ${hex}`,
    `1 ${hex.slice(1)}`,
    `1 ${hex}0`,
    `1 ${hex.slice(1)}g`,
    `1 ${hex.slice(1)}/`,
    `1 ${hex.slice(1)}:`,
    `1 ${hex.slice(1)}@`,
    `1 ${hex.slice(1)}G`,
    `1 ${hex.slice(1)}\``,
    '1',
    '1 ',
  ]) {
    refused(write('root', `# one\n${line}\n`), form(2), [key]);
    refused(write('root', `9 ${other.toString('hex')}\n${line}`), form(2), [key, other]);
  }

  refused(
    write('root', `1 ${hex}\n2 ${other.toString('hex')}\n1 ${other.toString('hex')}\n`),
    'line 3 names a version a second time',
    [key, other],
  );
  refused(write('root', `1 ${'0'.repeat(64)}\n`), 'line 1 is a key of nothing but noughts');
  // Of a byte its first half is enough, and its second.
  for (const byte of ['10', '01']) {
    const few = `${byte}${'00'.repeat(31)}`;
    assert.equal(bytes(rootFromFile(write('root', `1 ${few}\n`)).keys(1)), few);
  }
  for (const text of ['', '\n\n', '# none\n']) {
    refused(write('root', text), 'it holds no root');
  }

  const longest = 65_536;
  const line = `1 ${hex}\n#`;
  const padded = (length: number): string => line.padEnd(length, '.');
  assert.equal(rootFromFile(write('root', padded(longest))).newest, 1);
  refused(write('root', padded(longest + 1)), 'it is longer than 64 KiB', [key]);
});

test('key store: the bytes of the root file are nought after it was read [ADR-021]', () => {
  const key = randomBytes(32);
  const line = `1 ${key.toString('hex')}\n`;
  const taken = Buffer.from(line);
  assert.equal(bytes(rootsIn('of a test', taken).keys(1)), key.toString('hex'));
  assert.ok(taken.every((byte) => byte === 0));

  // Whatever became of it.
  for (const text of [`${line}${line}`, `${line}2 what`, '# none']) {
    const refusedBytes = Buffer.from(text);
    assert.throws(() => rootsIn('of a test', refusedBytes), { name: 'RootFileError' });
    assert.ok(refusedBytes.every((byte) => byte === 0));
  }
});
