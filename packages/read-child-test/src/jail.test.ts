import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { names } from '@rcm/read-child-contract';
import { jailCommand, nsjailSandbox, sandboxFor, type Child, type Limits } from '@rcm/sandbox';
import {
  answered,
  blank,
  cards,
  clean,
  glyphRow,
  ink,
  readChild,
  runLimits,
  turned,
  verdict,
  withReadChild,
  workerFolder,
  writeLine,
  type Mode,
  type Page,
  type Place,
} from './index.ts';

const configs = join(import.meta.dirname, '../../../deploy/sandbox');
const config = join(configs, 'read-child.cfg');
const nsjail = process.env.RCM_NSJAIL ?? '';

/** Why the tests of the walls do not run here, or false where they do. */
const skip = whySkipped();

function whySkipped(): string | false {
  if (nsjail === '') return 'not applicable: sandbox shape plain';
  const { status } = spawnSync('unshare', ['--user', '--net', 'true']);
  return status === 0 ? false : 'not applicable: this host lets no user make a name space';
}

const violation = 128 + 31; // ended by SIGSYS, the signal of a call that the policy refuses
/** In the jail the user of the child has no other process: these are its own. */
const limits: Limits = { ...runLimits, processes: 4 };
const jail = (root: string) => nsjailSandbox({ root, nsjail, config });

test('read: the jail starts the Python of the child, with its models and no Node [SR-P4-003]', () => {
  const child = readChild();
  const [interpreter = '', ...words] = child.program;
  assert.equal(interpreter, join(workerFolder, '.venv/bin/python3'));
  assert.deepEqual(words, ['-I', '-S', '-B', join(workerFolder, 'page_read')]);
  assert.deepEqual(child.code.slice(1), [
    join(workerFolder, '.venv'),
    join(workerFolder, 'page_read'),
    join(workerFolder, 'models'),
  ]);
  const command = jailCommand(
    { nsjail: '/opt/nsjail', config, node: '/opt/node' },
    { input: '/run/1/in', output: '/run/1/out' },
    child,
    limits,
  );
  assert.deepEqual(command.slice(command.indexOf('--bindmount_ro')), [
    ...['--bindmount_ro', '/run/1/in:/in', '--bindmount', '/run/1/out:/out'],
    ...child.code.flatMap((path) => ['--bindmount_ro', `${path}:${path}`]),
    ...['--', interpreter, ...words, '/in', '/out'],
  ]);
  assert.ok(!command.join(' ').includes('/opt/node'));
});

test('read: its jail has the walls of the first child, and a list of calls of its own [SR-P4-002] [SR-P4-003] [SR-P4-004]', () => {
  const settings = (name: string): string[] =>
    readFileSync(join(configs, name), 'utf8')
      .split('\n')
      .filter((line) => !/^(?:#.*)?$/.test(line));
  const isPolicy = (line: string): boolean => line.startsWith('seccomp_string: ');
  // Every wall is held by the test of the first file: the other one is the same line by line.
  assert.deepEqual(
    settings('read-child.cfg').filter((line) => !isPolicy(line)),
    settings('file-child.cfg')
      .filter((line) => !isPolicy(line))
      .map((line) => line.replace('"file-child"', '"read-child"')),
  );

  const policy = settings('read-child.cfg')
    .filter(isPolicy)
    .map((line) => /^seccomp_string: "(.*)"$/.exec(line)?.[1] ?? '');
  assert.deepEqual(policy.slice(0, 1), ['ALLOW {']);
  assert.deepEqual(policy.slice(-2), ['}', 'DEFAULT KILL_PROCESS']);
  const calls = policy.slice(1, -2).map((line) => line.trim().replace(/,$/, ''));
  // One call a line, each once, and each with its reason in the line above.
  assert.ok(
    calls.every((call) => /^[a-z0-9_]+$/.test(call)),
    calls.join(),
  );
  assert.equal(new Set(calls).size, calls.length);
  const text = readFileSync(config, 'utf8').split('\n');
  for (const call of calls) {
    const at = text.findIndex((line) => line.trim() === `seccomp_string: "  ${call},"`);
    const last = text.findIndex((line) => line.trim() === `seccomp_string: "  ${call}"`);
    assert.match(text[Math.max(at, last) - 1] ?? '', /^# \S.{9,}$/, call);
  }
  // By hand: there is no socket, no name space, no other process, and nothing that makes a
  // directory or a link or takes a file away.
  assert.deepEqual(calls.sort(), [
    ...['access', 'arch_prctl', 'brk', 'clock_gettime', 'close', 'dup2', 'execve', 'exit_group'],
    ...['fcntl', 'futex', 'getdents64', 'getrandom', 'gettid', 'ioctl', 'lseek', 'mmap'],
    ...['mprotect', 'mremap', 'munmap', 'newfstat', 'newfstatat', 'newlstat', 'newstat', 'open'],
    ...['openat', 'pread64', 'prlimit64', 'read', 'readlink', 'readlinkat', 'rename', 'rseq'],
    ...['rt_sigaction', 'sched_getaffinity', 'set_robust_list', 'set_tid_address', 'write'],
  ]);
});

test('read: the sandbox of the runtime of the reading is its jail [SR-P4-007]', () =>
  withReadChild(async ({ folder, root, input }) => {
    const before = process.env.RCM_NSJAIL;
    writeFileSync(input, 'x');
    // In the place of nsjail, a program that ends with a code for the file it is told to read.
    const told = join(folder, 'told');
    writeFileSync(told, '#!/bin/sh\ncase "$2" in */read-child.cfg) exit 7;; esac\nexit 8\n');
    chmodSync(told, 0o700);
    const run = { input: { path: input, request: {} }, limits };
    const code = async (runtime: 'node' | 'python' | 'read'): Promise<number | false> => {
      const outcome = await sandboxFor('start', root, runtime).run(readChild(), run, () =>
        Promise.resolve(null),
      );
      return !outcome.ok && (outcome.exitCode ?? 0);
    };
    try {
      process.env.RCM_NSJAIL = told;
      assert.deepEqual([await code('read'), await code('python'), await code('node')], [7, 8, 8]);
    } finally {
      if (before === undefined) delete process.env.RCM_NSJAIL;
      else process.env.RCM_NSJAIL = before;
    }
  }));

/** A child of this text in place of the one that reads, with what that one is given. */
function probe(folder: string, text: string): Child {
  const { program, code } = readChild();
  const own = join(folder, 'probe');
  mkdirSync(own, { recursive: true });
  const path = join(own, 'probe.py');
  writeFileSync(
    path,
    `import errno, json, os, sys
source, output = sys.argv[1:]
def answer(value):
    with open(output + '/${names.answer}', 'w') as file:
        json.dump(value, file)
def attempt(act):
    try:
        act()
        return 'done'
    except OSError as error:
        return errno.errorcode[error.errno]
${text}`,
  );
  return { program: [...program.slice(0, 4), path], code: [...code, own] };
}
const readAnswer = (outputDir: string): Promise<unknown> =>
  Promise.resolve(JSON.parse(readFileSync(join(outputDir, names.answer), 'utf8')));

/** A picture for each part of the child, and how it is asked for. */
function pictures(): [Page, Mode][] {
  const { page } = clean();
  const card = blank();
  writeLine(card, `PAY WITH ${cards[0]} TODAY`, 200, 400);
  const cheque = blank();
  glyphRow(cheque);
  const marked = clean().page;
  ink(marked, { left: 900, top: 1_500, width: 60, height: 30 });
  // By hand: 1,619 x 2,239 x 3 bytes are 4,039 more than whole blocks of 4,096. Of such a
  // length the memory of the picture is made shorter by a block once it is read.
  const uneven = blank(1_619, 2_239);
  writeLine(uneven, 'PAYMENT FOR CLAIM', 200, 400);
  return [
    [page, 'read'],
    [turned(page), 'orient'],
    [marked, 'read'],
    [uneven, 'read'],
    [uneven, 'orient'],
    [card, 'read'],
    [card, 'undetected'],
    [cheque, 'read'],
    [blank(), 'read'],
    [blank(), 'orient'],
    [blank(1, 1), 'read'],
    // A refusal, and a page that the engine takes for large.
    [{ ...blank(2, 2), points: Buffer.alloc(3) }, 'read'],
    [blank(40_000, 10), 'read'],
    [blank(10_000, 10_000), 'read'],
  ];
}

test(
  "read: the child reads under the jail with no route out, and reads the same with the machine's outgoing traffic blocked by the jail [FR-P4-071]",
  { skip },
  () =>
    withReadChild(async (plain) => {
      await withReadChild(
        async (inJail) => {
          const { input, folder, root } = inJail;
          const seen = async ({ ask }: Place, own: Partial<Limits>): Promise<object[]> => {
            const all: object[] = [];
            for (const [page, mode] of pictures()) {
              const outcome = await ask(page, mode, own);
              assert.ok(outcome.ok, JSON.stringify([mode, page.width, page.height, outcome]));
              all.push(answered(outcome));
            }
            return all;
          };
          assert.deepEqual(await seen(inJail, { processes: 4 }), await seen(plain, {}));

          let visitors = 0;
          const server = createServer((socket) => {
            visitors += 1;
            socket.destroy();
          });
          await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
          try {
            writeFileSync(input, 'x');
            const run = { input: { path: input, request: {} }, limits };
            const { port } = server.address() as AddressInfo;
            const visits = probe(
              folder,
              `import socket
answer([attempt(lambda: socket.create_connection(place, 2))
  for place in [('127.0.0.1', ${String(port)}), ('1.1.1.1', 443)]])`,
            );
            // Without the list of calls, to see the wall behind it.
            const open = join(folder, 'open.cfg');
            const text = readFileSync(config, 'utf8');
            writeFileSync(open, text.replaceAll(/^seccomp_string.*$/gm, ''));
            const routed = await nsjailSandbox({ root, nsjail, config: open }).run(
              visits,
              run,
              readAnswer,
            );
            assert.deepEqual(routed.ok && routed.answer, ['ENETUNREACH', 'ENETUNREACH']);
            const shut = await jail(root).run(visits, run, readAnswer);
            assert.equal(!shut.ok && shut.exitCode, violation);
          } finally {
            server.close();
          }
          assert.equal(visitors, 0);
        },
        { jail },
      );
    }),
);

test('read: the child cannot write its input and sees no other file [SR-P4-003]', { skip }, () =>
  withReadChild(async ({ folder, root, input }) => {
    writeFileSync(input, 'x');
    const run = { input: { path: input, request: {} }, limits };
    const model = join(workerFolder, 'models/eng.traineddata');
    const looks = probe(
      folder,
      `answer({
  'paths': [source, output],
  'tries': [attempt(lambda: open(path)) for path in
    ['/etc/passwd', '/proc/self/environ', '/usr/bin/node', ${JSON.stringify(input)},
     ${JSON.stringify(join(workerFolder, 'pins.json'))}]],
  'written': [attempt(lambda: open(path, 'a')) for path in
    ['/in/file', '/in/request.json', '/in/other', '/other', sys.argv[0], ${JSON.stringify(model)}]],
  'read': attempt(lambda: open(${JSON.stringify(model)})),
  'env': dict(os.environ),
  'user': [os.stat(output).st_uid, os.stat(output).st_gid],
})`,
    );
    const outcome = await jail(root).run(looks, run, readAnswer);
    assert.ok(outcome.ok, JSON.stringify(outcome));
    const { written, ...rest } = outcome.answer as { written: string[] };
    assert.deepEqual(rest, {
      paths: ['/in', '/out'],
      tries: ['ENOENT', 'ENOENT', 'ENOENT', 'ENOENT', 'ENOENT'],
      read: 'done',
      // Python itself takes the letters of the system from where there are none.
      env: { LC_CTYPE: 'C.UTF-8' },
      user: [65_534, 65_534],
    });
    assert.equal(written.length, 6);
    assert.ok(
      written.every((code) => ['EROFS', 'EACCES'].includes(code)),
      written.join(),
    );
    assert.deepEqual(readdirSync(root), []);

    // It starts no other program and makes no process, and cannot take a memory file.
    for (const act of [`os.execv('/in/file', ['x'])`, 'os.fork()', `os.memfd_create('x')`]) {
      const ended = await jail(root).run(probe(folder, act), run, readAnswer);
      assert.ok(!ended.ok, act);
      assert.ok([violation, 1].includes(ended.exitCode ?? 0), act);
      if (!act.includes('execv')) assert.equal(ended.exitCode, violation, act);
    }
  }),
);

test('read: the limits of a run hold in the jail [SR-P4-005]', { skip }, () =>
  withReadChild(
    async ({ ask, root }) => {
      const large = blank(10_000, 10_000);
      const own = { processes: 4 };
      const small = await ask(large, 'read', { ...own, memoryBytes: 256 * 1024 ** 2 });
      assert.equal(verdict(small), 'failed: memory');
      const late = await ask(large, 'read', { ...own, seconds: 1 });
      assert.equal(verdict(late), 'failed: timed_out');
      assert.deepEqual(readdirSync(root), []);
    },
    { jail },
  ),
);
