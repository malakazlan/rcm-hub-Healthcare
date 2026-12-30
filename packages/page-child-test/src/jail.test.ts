import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { names, type Request } from '@rcm/page-child-contract';
import { rawPictureHash } from '@rcm/picture';
import {
  jailCommand,
  nsjailSandbox,
  sandboxFor,
  type Child,
  type Limits,
  type Outcome,
} from '@rcm/sandbox';
import {
  faxed,
  jpeg,
  pageDrawChild,
  pdf,
  png,
  runLimits,
  slowPage,
  stream,
  textPage,
  tiff,
  withPageChild,
  workerFolder,
  type Place,
} from './index.ts';

const configs = join(import.meta.dirname, '../../../deploy/sandbox');
const config = join(configs, 'python-child.cfg');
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
const jailed = (root: string) => nsjailSandbox({ root, nsjail, config });

test('python child: the jail starts the Python it is given, and gives it no Node [SR-P4-003]', () => {
  const child = pageDrawChild();
  const [interpreter = '', ...words] = child.program;
  assert.equal(interpreter, join(workerFolder, '.venv/bin/python3'));
  assert.deepEqual(words, ['-I', '-S', '-B', join(workerFolder, 'page_draw')]);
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

test('python child: its jail has the walls of the first child, and a list of calls of its own [SR-P4-002] [SR-P4-003] [SR-P4-004]', () => {
  const settings = (name: string): string[] =>
    readFileSync(join(configs, name), 'utf8')
      .split('\n')
      .filter((line) => !/^(?:#.*)?$/.test(line));
  const isPolicy = (line: string): boolean => line.startsWith('seccomp_string: ');
  // Every wall is held by the test of the first file: the other one is the same line by line.
  assert.deepEqual(
    settings('python-child.cfg').filter((line) => !isPolicy(line)),
    settings('file-child.cfg')
      .filter((line) => !isPolicy(line))
      .map((line) => line.replace('"file-child"', '"python-child"')),
  );

  const policy = settings('python-child.cfg')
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
  for (const call of [
    ...['socket', 'socketpair', 'connect', 'bind', 'accept', 'accept4', 'listen', 'sendto'],
    ...['sendmsg', 'recvmsg', 'unshare', 'setns', 'mount', 'umount2', 'pivot_root', 'chroot'],
    ...['ptrace', 'process_vm_readv', 'bpf', 'keyctl', 'add_key', 'io_uring_enter', 'fork'],
    ...['io_uring_setup', 'vfork', 'clone', 'clone3', 'memfd_create', 'execveat', 'kill'],
    ...['tkill', 'symlink', 'link', 'mknod', 'chmod', 'unlink'],
  ]) {
    assert.ok(!calls.includes(call), call);
  }
});

test('python child: the sandbox of a runtime is the jail of that runtime [SR-P4-007]', () =>
  withPageChild(async ({ folder, root, input }) => {
    const before = process.env.RCM_NSJAIL;
    writeFileSync(input, 'x');
    // In the place of nsjail, a program that ends with a code for the file it is told to read.
    const told = join(folder, 'told');
    writeFileSync(told, '#!/bin/sh\ncase "$2" in */python-child.cfg) exit 7;; esac\nexit 8\n');
    chmodSync(told, 0o700);
    const run = { input: { path: input, request: {} }, limits };
    const code = async (runtime?: 'node' | 'python'): Promise<number | false> => {
      const outcome = await sandboxFor('start', root, runtime).run(pageDrawChild(), run, () =>
        Promise.resolve(null),
      );
      return !outcome.ok && (outcome.exitCode ?? 0);
    };
    try {
      process.env.RCM_NSJAIL = told;
      assert.deepEqual([await code('python'), await code('node'), await code()], [7, 8, 8]);
      delete process.env.RCM_NSJAIL;
      assert.throws(() => sandboxFor('start', root, 'python'), {
        message: 'sandbox.nsjail_missing',
      });
    } finally {
      if (before === undefined) delete process.env.RCM_NSJAIL;
      else process.env.RCM_NSJAIL = before;
    }
  }));

/** A child of this text in place of the one that draws, with what that one is given. */
function probe(folder: string, text: string): Child {
  const { program, code } = pageDrawChild();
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

test(
  'python child under nsjail: a socket gets no route, no other file is seen, the environment is empty; on the plain shape the wall tests say not applicable [SR-P4-002, SR-P4-003, SR-P4-004]',
  { skip },
  () =>
    withPageChild(async ({ folder, root, input }) => {
      writeFileSync(input, 'x');
      const run = { input: { path: input, request: {} }, limits };
      let visitors = 0;
      const server = createServer((socket) => {
        visitors += 1;
        socket.destroy();
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const { port } = server.address() as AddressInfo;
        const visits = probe(
          folder,
          `import socket
answer([attempt(lambda: socket.create_connection(place, 2))
  for place in [('127.0.0.1', ${String(port)}), ('1.1.1.1', 443)]])`,
        );
        // Without the list of calls, to see the wall behind it.
        const open = join(folder, 'open.cfg');
        writeFileSync(open, readFileSync(config, 'utf8').replaceAll(/^seccomp_string.*$/gm, ''));
        const routed = await nsjailSandbox({ root, nsjail, config: open }).run(
          visits,
          run,
          readAnswer,
        );
        assert.deepEqual(routed.ok && routed.answer, ['ENETUNREACH', 'ENETUNREACH']);
        const shut = await jailed(root).run(visits, run, readAnswer);
        assert.equal(!shut.ok && shut.exitCode, violation);
      } finally {
        server.close();
      }
      assert.equal(visitors, 0);

      const looks = probe(
        folder,
        `answer({
  'paths': [source, output],
  'tries': [attempt(lambda: open(path)) for path in
    ['/etc/passwd', '/proc/self/environ', '/usr/bin/node', ${JSON.stringify(input)}]],
  'written': [attempt(lambda: open(path, 'w')) for path in
    ['/in/file', '/in/other', '/other', sys.argv[0]]],
  'env': dict(os.environ),
  'user': [os.stat(output).st_uid, os.stat(output).st_gid, os.getpid()],
})`,
      );
      const outcome = await jailed(root).run(looks, run, readAnswer);
      assert.ok(outcome.ok, JSON.stringify(outcome));
      const { written, ...rest } = outcome.answer as { written: string[] };
      assert.deepEqual(rest, {
        paths: ['/in', '/out'],
        tries: ['ENOENT', 'ENOENT', 'ENOENT', 'ENOENT'],
        // Python itself takes the letters of the system from where there are none.
        env: { LC_CTYPE: 'C.UTF-8' },
        user: [65_534, 65_534, 1],
      });
      assert.ok(
        written.every((code) => ['EROFS', 'EACCES'].includes(code)),
        written.join(),
      );
      assert.deepEqual(readdirSync(root), []);

      // It starts no other program and makes no process, and cannot take a memory file.
      for (const act of [`os.execv('/in/file', ['x'])`, 'os.fork()', `os.memfd_create('x')`]) {
        const ended = await jailed(root).run(probe(folder, act), run, readAnswer);
        assert.ok(!ended.ok, act);
        assert.ok([violation, 1].includes(ended.exitCode ?? 0), act);
        if (!act.includes('execv')) assert.equal(ended.exitCode, violation, act);
      }
    }),
);

const one = (own: object = {}) => ({ number: 1, turn: 0 as const, tilt: 0, ...own });
const draws = (kind: Request['kind'], own?: object): Request => ({
  ...{ version: 1, mode: 'draw', kind },
  pages: [one(own)],
});
const layers = (own?: object): Request => ({
  ...{ version: 1, mode: 'layer', kind: 'pdf' },
  pages: [one(own)],
});
const surveys = (kind: Request['kind']): Request => ({ version: 1, mode: 'survey', kind });

/** A file of each kind, with what each part of the child is needed for. */
function files(): [Buffer, Request][] {
  const text = pdf({
    pages: [
      {
        content: 'BT /F 9 Tf 9 90 Td (Hi) Tj ET 0 0 1 RG 0 0 m 30 90 72 20 60 144 c S',
        more: '/Resources<</Font<</F<</Type/Font/Subtype/Type1/BaseFont/LiberationSerif>>>>>>/Annots[6 0 R]',
      },
    ],
    catalogue: '/AcroForm<</Fields[6 0 R]>>',
    objects: [
      stream(Buffer.from('0 0 9 9 re f'), '/Type/XObject/Subtype/Form/BBox[0 0 9 9]'),
      '<</Type/Annot/Subtype/Widget/FT/Tx/T(a)/F 4/Rect[1 1 10 10]/AP<</N 5 0 R>>>>',
    ],
  });
  const lines = Array.from({ length: 201 }, (_, at) => {
    return { text: 'a '.repeat(100), x: 10, y: 3_590 - at * 3, size: 2 };
  });
  const crowded = pdf({ pages: [textPage(lines, { box: '0 0 3600 3600' })] });
  const photo = jpeg({ blocks: [[[90, 100, 110]]] });
  const cover = png({ width: 1, height: 1, colourType: 6, rows: [[1, 2, 3, 4]] });
  const scan = tiff([{ width: 8, height: 1, data: Buffer.of(0x55) }, faxed]);
  const kinds: [Buffer, Request['kind']][] = [
    [text, 'pdf'],
    [cover, 'png'],
    [photo, 'jpeg'],
    [scan, 'tiff'],
  ];
  return [
    ...kinds.flatMap(([bytes, kind]): [Buffer, Request][] => [
      [bytes, surveys(kind)],
      [bytes, draws(kind)],
      [bytes, draws(kind, { turn: 90, tilt: 2.5 })],
      ...(kind === 'tiff' ? [[bytes, draws(kind, { number: 2 })] as [Buffer, Request]] : []),
      // A refusal.
      [bytes.subarray(0, 40), surveys(kind)],
    ]),
    [Buffer.alloc(3), surveys('pdf')],
    // The words of a page, of one that is turned and tilted, and of one that has too many.
    [text, layers()],
    [text, layers({ turn: 90, tilt: 2.5 })],
    [crowded, layers()],
    [cover, { ...layers(), kind: 'png' }],
  ];
}

test(
  'python child under nsjail: it draws the same points and tells the same words as on the plain shape, and its limits hold [SR-P4-005] [SR-P4-007] [ADR-009]',
  { skip },
  () =>
    withPageChild(async (plain) => {
      await withPageChild(async (inJail) => {
        const seen = async ({ ask }: Place, own: Partial<Limits>): Promise<string[]> => {
          const all: string[] = [];
          for (const [bytes, request] of files()) {
            const outcome = await ask(bytes, request, own);
            assert.ok(outcome.ok, JSON.stringify([request, outcome]));
            const { text, pictures, layers: words } = outcome.answer;
            const hashes = pictures.map((one) => Buffer.from(rawPictureHash(one)).toString('hex'));
            all.push(`${text} ${hashes.join()} ${JSON.stringify(words)}`);
          }
          return all;
        };
        assert.deepEqual(await seen(inJail, { processes: 4 }), await seen(plain, {}));

        const large = pdf({ pages: [{ box: '0 0 3600 3600' }] });
        const run = (own: Partial<Limits>, bytes = large): Promise<Outcome<unknown>> =>
          inJail.ask(bytes, draws('pdf'), { processes: 4, ...own });
        assert.ok((await run({})).ok);
        const small = await run({ memoryBytes: 256 * 1024 ** 2 });
        assert.equal(!small.ok && small.reason, 'memory', JSON.stringify(small));
        const late = await run({ seconds: 1 }, pdf({ pages: [slowPage] }));
        assert.equal(!late.ok && late.reason, 'timed_out');
        assert.deepEqual(readdirSync(inJail.root), []);
      }, jailed);
    }),
);
