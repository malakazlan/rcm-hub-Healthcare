import assert from 'node:assert/strict';
import { isUtf8 } from 'node:buffer';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  openSync,
  closeSync,
  readFileSync,
  readdirSync,
  watch,
  type FSWatcher,
} from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { inPlace, limits, nests, processesWith, readAnswer } from '../test-support/children.ts';
import { plainSandbox, type Outcome } from './index.ts';

const request = { version: 1, declaredSize: 4 };

/** The outcome without its time. */
const plainly = <T>(outcome: Outcome<T>): object => {
  assert.ok(outcome.elapsedMs >= 0);
  return Object.fromEntries(Object.entries(outcome).filter(([name]) => name !== 'elapsedMs'));
};

test('sandbox: two runs share no directory and no process, and the output directory of a run is empty before it [SR-P4-001]', () =>
  inPlace(async ({ root, input, child }) => {
    const sandbox = plainSandbox({ root });
    const asks = child(`
      const before = readdirSync(output);
      writeFileSync(output + '/kept', 'x');
      answer({ before, output, pid: process.pid, input: readdirSync(input).sort(),
        file: readFileSync(input + '/file', 'utf8'),
        request: JSON.parse(readFileSync(input + '/request.json', 'utf8')) });
    `);
    interface Seen {
      output: string;
      pid: number;
    }
    const seen: Seen[] = [];
    for (let run = 0; run < 2; run += 1) {
      const outcome = await sandbox.run(
        asks,
        { input: { path: input, request }, limits },
        readAnswer,
      );
      assert.ok(outcome.ok);
      const { output, pid, ...rest } = outcome.answer as Seen;
      assert.deepEqual(rest, {
        before: [],
        input: ['file', 'request.json'],
        file: 'a,b\n',
        request,
      });
      seen.push({ output, pid });
      // Nothing of the run is left, whatever came of it.
      assert.deepEqual(readdirSync(root), []);
    }
    assert.notEqual(seen[0]?.output, seen[1]?.output);
    assert.notEqual(seen[0]?.pid, seen[1]?.pid);
    assert.equal(readFileSync(input, 'utf8'), 'a,b\n');
  }));

test('sandbox: the input cannot be written, and under nsjail no other file is seen [SR-P4-003]', () =>
  inPlace(async ({ root, input, child }) => {
    const tries = child(`
      answer([
        attempt(() => writeFileSync(input + '/file', 'x')),
        attempt(() => writeFileSync(input + '/request.json', 'x')),
        attempt(() => writeFileSync(input + '/other', 'x')),
        readFileSync(input + '/file', 'utf8'),
      ]);
    `);
    const outcome = await plainSandbox({ root }).run(
      tries,
      { input: { path: input, request }, limits },
      readAnswer,
    );
    assert.deepEqual(plainly(outcome), {
      ok: true,
      answer: ['EACCES', 'EACCES', 'EACCES', 'a,b\n'],
    });
    assert.equal(readFileSync(input, 'utf8'), 'a,b\n');
  }));

test("sandbox: the child's environment is empty and it inherits no descriptor [SR-P4-004]", () =>
  inPlace(async ({ root, input, child }) => {
    const looks = child(`
      const open = readdirSync('/proc/self/fd').sort((one, other) => one - other).map((fd) => attempt(() => readlinkSync('/proc/self/fd/' + fd)));
      const status = readFileSync('/proc/self/status', 'utf8');
      answer({ output, env: process.env, open, first: open.slice(0, 3),
        rights: /^CapEff:\\s*(\\w+)/m.exec(status)[1], gain: /^NoNewPrivs:\\s*(\\d)/m.exec(status)[1] });
    `);
    const held = openSync(input, 'r');
    process.env.RCM_TEST_OF_THE_SANDBOX = 'seen';
    try {
      const outcome = await plainSandbox({ root }).run(
        looks,
        { input: { path: input, request }, limits },
        readAnswer,
      );
      assert.ok(outcome.ok);
      const { open, output, ...rest } = outcome.answer as { open: string[]; output: string };
      assert.deepEqual(rest, {
        env: {},
        first: ['/dev/null', '/dev/null', join(output, '../errors')],
        // No right of an administrator, even when one started it, and no way to gain one.
        rights: '0000000000000000',
        gain: '1',
      });
      // The others are the ones Node makes for itself: no file, and no socket.
      const others = open.filter(
        (target, at) =>
          at > 2 && !/^(?:\/dev\/null$|pipe:|anon_inode:|ENOENT$|\/proc\/\d+\/fd$)/.test(target),
      );
      assert.deepEqual(others, []);
    } finally {
      closeSync(held);
      delete process.env.RCM_TEST_OF_THE_SANDBOX;
    }
  }));

test('sandbox: a child that loops is killed at the time limit, one that allocates is ended at the memory limit, and the run says which [SR-P4-005]', () =>
  inPlace(async ({ root, input, child }) => {
    const sandbox = plainSandbox({ root });
    const run = (text: string, own: object = {}): Promise<Outcome<unknown>> =>
      sandbox.run(
        child(text),
        { input: { path: input, request }, limits: { ...limits, ...own } },
        readAnswer,
      );
    for (const text of [
      'answer(1); for (;;);',
      'answer(1); setInterval(() => {}, 1000);',
      // One it starts itself goes with it.
      `if (process.argv.length < 5) { answer(1);
         spawn(process.execPath, [...process.argv.slice(1), 'again'], { stdio: 'ignore' }); }
       setInterval(() => {}, 1000);`,
    ]) {
      const outcome = await run(text, { seconds: 1 });
      assert.deepEqual(plainly(outcome), { ok: false, reason: 'timed_out' });
      assert.ok(outcome.elapsedMs >= 1_000 && outcome.elapsedMs < 2_000, String(outcome.elapsedMs));
      assert.deepEqual(processesWith(root.replace(/runs$/, 'code')), []);
      assert.deepEqual(readdirSync(root), []);
    }

    // The engine takes more than 1 GiB of addresses before the first line of a child, and one
    // that does not get them ends by a signal too: so each says that its first line has run.
    const memoryBytes = 2 * 1024 ** 3;
    const filling = async (name: string, what: string): Promise<Outcome<unknown>> => {
      const begun = `${input}-${name}`;
      const text = `closeSync(openSync(${JSON.stringify(begun)}, 'wx'));
        const all = []; for (;;) all.push(${what});`;
      const outcome = await run(text, { memoryBytes });
      assert.ok(existsSync(begun), `the child of ${name} never began`);
      return outcome;
    };
    // Beyond what the engine may hold it ends by a signal.
    const heap = await filling('heap', 'new Array(1000).fill({})');
    assert.equal(!heap.ok && heap.reason, 'memory');
    // Room for bytes is refused to it, and it ends by itself. Each piece is large, so that much
    // room is left when one is refused: with little left, the engine itself may find none for
    // its own needs and end by a signal instead.
    const bytes = await filling('bytes', 'Buffer.alloc(5e8, 1)');
    assert.equal(!bytes.ok && bytes.reason, 'crashed');
    assert.equal(!bytes.ok && bytes.exitCode, 1);
    // A file longer than its limit.
    const file = await run(`writeFileSync(output + '/x', Buffer.alloc(2e6)); answer(1);`);
    assert.equal(!file.ok && file.reason, 'crashed');
  }));

test('sandbox: a child that writes no answer, a malformed one, one over the bound or one with an unknown word fails the run [SR-P4-007]', () =>
  inPlace(async ({ root, input, child }) => {
    const sandbox = plainSandbox({ root });
    let reads = 0;
    const read = async (outputDir: string): Promise<unknown> => {
      reads += 1;
      const answer = await readAnswer(outputDir);
      if (answer !== 'known') throw new Error('an unknown word');
      return answer;
    };
    const cases: [string, object, number][] = [
      [`answer('known')`, { ok: true, answer: 'known' }, 1],
      ['', { ok: false, reason: 'no_answer' }, 0],
      ['answer({})', { ok: false, reason: 'answer_malformed' }, 1],
      [`answer('unknown')`, { ok: false, reason: 'answer_malformed' }, 1],
      [`writeFileSync(output + '/answer.json', '[')`, { ok: false, reason: 'answer_malformed' }, 1],
      [
        `writeFileSync(output + '/answer.json', '['.repeat(65537))`,
        { ok: false, reason: 'answer_too_large' },
        0,
      ],
      // A pipe holds whoever opens it, and a link leads elsewhere: neither is opened.
      [
        `spawn('/usr/bin/mkfifo', [output + '/answer.json'])`,
        { ok: false, reason: 'answer_malformed' },
        0,
      ],
      [
        `const { symlinkSync } = await import('node:fs'); symlinkSync(input + '/file', output + '/answer.json')`,
        { ok: false, reason: 'answer_malformed' },
        0,
      ],
      // Its answer counts for nothing when it did not end well.
      [`answer('known'); process.exit(1)`, { ok: false, reason: 'crashed', exitCode: 1 }, 0],
      [`answer('known'); process.exit(2)`, { ok: false, reason: 'crashed', exitCode: 2 }, 0],
    ];
    for (const [text, expected, times] of cases) {
      reads = 0;
      const outcome = await sandbox.run(
        child(text),
        { input: { path: input, request }, limits },
        read,
      );
      assert.deepEqual(plainly(outcome), expected, text);
      assert.equal(reads, times, text);
      assert.deepEqual(readdirSync(root), [], text);
    }
  }));

test('sandbox: a child killed half-way leaves nothing the runner reads as an answer [ST-P4-010]', () =>
  inPlace(async ({ root, input, child }) => {
    const half = child(`
      writeFileSync(output + '/entry', 'x');
      answer({ whole: true });
      process.kill(process.pid, 'SIGTERM');
      setInterval(() => {}, 1000);
    `);
    const outcome = await plainSandbox({ root }).run(
      half,
      { input: { path: input, request }, limits },
      () => Promise.reject(new Error('the output of a killed child was read')),
    );
    assert.deepEqual(plainly(outcome), { ok: false, reason: 'crashed', signal: 'SIGTERM' });
    assert.deepEqual(readdirSync(root), []);
  }));

test('sandbox: what a child leaves is removed, also what it closed to others [ST-P4-010]', () =>
  inPlace(async ({ root, input, child }) => {
    const hides = child(`
      const { chmodSync, mkdirSync } = await import('node:fs');
      mkdirSync(output + '/a/b', { recursive: true });
      writeFileSync(output + '/a/b/c', 'x');
      // A name of bytes that are no text.
      writeFileSync(Buffer.concat([Buffer.from(output + '/a/'), Buffer.from([0xff, 0xfe])]), 'x');
      chmodSync(output + '/a/b', 0);
      chmodSync(output + '/a', 0);
      answer(1);
    `);
    const run = { input: { path: input, request }, limits };
    assert.ok((await plainSandbox({ root }).run(hides, run, readAnswer)).ok);
    assert.deepEqual(readdirSync(root), []);
  }));

test('sandbox: directories deeper than a path may be long are removed, and the input before them [ST-P4-010]', () =>
  inPlace(async ({ root, input, child }) => {
    const run = { input: { path: input, request }, limits };
    const gone: string[] = [];
    let watcher: FSWatcher | undefined;
    const outcome = await plainSandbox({ root }).run(child(nests), run, () => {
      // Named from here, the deepest one is out of reach.
      const [folder = ''] = readdirSync(root);
      watcher = watch(join(root, folder), (_, name) => {
        // The directory of the run says its own changes under its own name.
        if (name !== null && name !== folder) gone.push(name);
      });
      const path = join(root, folder, 'out', ...Array<string>(20).fill('d'.repeat(200)));
      assert.throws(() => readdirSync(join(path, 'd'.repeat(60))), { code: 'ENAMETOOLONG' });
      return Promise.resolve('read');
    });
    assert.deepEqual(plainly(outcome), { ok: true, answer: 'read' });
    assert.deepEqual(readdirSync(root), []);
    while (!gone.includes('out')) await setTimeout(5);
    watcher?.close();
    // The received file goes with its directory, before anything of the child is touched.
    const first = gone.findIndex((name) => name !== 'in');
    assert.ok(first > 0 && !gone.includes('in', first), gone.join());
  }));

test('sandbox: what cannot be started is said without a path and without a word of the child [SR-P4-007]', () =>
  inPlace(async ({ root, input, child }) => {
    const run = { input: { path: `${input}-none`, request }, limits };
    const outcome = await plainSandbox({ root }).run(child('answer(1)'), run, readAnswer);
    assert.deepEqual(plainly(outcome), { ok: false, reason: 'refused_to_start' });
    assert.deepEqual(readdirSync(root), []);
    assert.throws(() => plainSandbox({ root, prlimit: '/none' }), {
      message: 'sandbox.prlimit_missing',
    });

    const loud = child(`process.stderr.write('zebra'.repeat(1000)); process.exitCode = 1;`);
    const loudly = await plainSandbox({ root }).run(
      loud,
      { input: { path: input, request }, limits },
      readAnswer,
    );
    // How much it said, up to a bound, and none of it.
    assert.deepEqual(plainly(loudly), {
      ok: false,
      reason: 'crashed',
      exitCode: 1,
      errorBytes: 4_096,
    });
  }));

test('sandbox: the first child answers through the plain shape [SR-P4-007]', () =>
  inPlace(async ({ root, input }) => {
    const main = join(import.meta.dirname, '../../../workers/file-check/src/main.ts');
    const outcome = await plainSandbox({ root }).run(
      { program: ['node', '--disable-wasm-trap-handler', '--disable-proto=throw', main], code: [] },
      { input: { path: input, request }, limits: { ...limits, memoryBytes: 8 * 1024 ** 3 } },
      readAnswer,
    );
    assert.deepEqual(plainly(outcome), {
      ok: true,
      answer: { version: 1, outcome: 'accepted', size: 4, kind: 'csv' },
    });
  }));

test('sandbox: no file of this package is anything but text [SR-P4-001]', () => {
  const folder = join(import.meta.dirname, '..');
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], {
    cwd: folder,
    encoding: 'utf8',
  });
  const paths = files.split('\n').filter((path) => path !== '');
  assert.ok(paths.includes('src/plain.test.ts'));
  for (const path of paths) assert.ok(isUtf8(readFileSync(join(folder, path))), path);
});
