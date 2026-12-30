import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import {
  archive,
  inPlace,
  limits,
  nests,
  processesWith,
  readAnswer,
} from '../test-support/children.ts';
import { jailCommand, nsjailSandbox, sandboxFor, type Child, type Outcome } from './index.ts';

const root = join(import.meta.dirname, '../../..');
const config = join(root, 'deploy/sandbox/file-child.cfg');
const nsjail = process.env.RCM_NSJAIL ?? '';

/** Why the tests of the walls do not run here, or false where they do. */
const skip = whySkipped();

function whySkipped(): string | false {
  if (nsjail === '') return 'not applicable: sandbox shape plain';
  const { status } = spawnSync('unshare', ['--user', '--net', 'true']);
  return status === 0 ? false : 'not applicable: this host lets no user make a name space';
}

const request = { version: 1, declaredSize: 4 };
const violation = 128 + 31; // ended by SIGSYS, the signal of a call that the policy refuses

test('sandbox: the command of the jail holds the limits of the run and the directories of the child [SR-P4-005]', () => {
  const command = jailCommand(
    { nsjail: '/opt/nsjail', config: '/etc/child.cfg', node: '/opt/node' },
    { input: '/run/1/in', output: '/run/1/out' },
    { program: ['node', '--flag', '/app/main.ts'], code: ['/app', '/lib/zod'] },
    { seconds: 30, memoryBytes: 1024 ** 3 + 1, outputBytes: 5, answerBytes: 1, processes: 64 },
  );
  assert.deepEqual(command, [
    '/opt/nsjail',
    ...['--config', '/etc/child.cfg'],
    ...['--time_limit', '31', '--rlimit_cpu', '1921'],
    ...['--rlimit_as', '1025', '--rlimit_fsize', '1', '--rlimit_nproc', '64'],
    ...['--bindmount_ro', '/run/1/in:/in', '--bindmount', '/run/1/out:/out'],
    ...['--bindmount_ro', '/opt/node:/usr/bin/node'],
    ...['--bindmount_ro', '/app:/app', '--bindmount_ro', '/lib/zod:/lib/zod'],
    ...['--', '/usr/bin/node', '--flag', '/app/main.ts', '/in', '/out'],
  ]);
  // A colon parts the two paths of a mount: a path that holds one could mount another.
  assert.throws(
    () =>
      jailCommand(
        { nsjail: 'n', config: 'c', node: '/node' },
        { input: '/in', output: '/out' },
        { program: ['node'], code: ['/app:/etc'] },
        limits,
      ),
    { message: 'sandbox.path' },
  );
});

test('sandbox: the configuration of the jail holds its walls [SR-P4-002] [SR-P4-003] [SR-P4-004]', () => {
  const text = readFileSync(config, 'utf8').replaceAll(/^#.*$/gm, '');
  for (const line of [
    'mode: ONCE',
    ...['net', 'user', 'ns', 'pid', 'ipc', 'uts', 'cgroup'].map((name) => `clone_new${name}: true`),
    'iface_no_lo: true',
    'keep_caps: false',
    'disable_no_new_privs: false',
    'keep_env: false',
    'mount_proc: false',
    'rlimit_core: 0',
    'cwd: "/out"',
    'seccomp_string: "DEFAULT KILL_PROCESS"',
    'seccomp_string: "ERRNO(38) { clone3, io_uring_setup }"',
    'seccomp_string: "  clone { (clone_flags & NEW_NAMESPACES) == 0 },"',
    'seccomp_string: "#define NEW_NAMESPACES 0x7e020080"',
  ]) {
    assert.ok(text.split('\n').includes(line), line);
  }
  // No setting is there twice, where the last would count.
  const settings = [...text.matchAll(/^([a-z_]+):/gm)].map(([, name]) => name);
  const once = settings.filter((name) => name !== 'seccomp_string');
  assert.deepEqual([...new Set(once)], once);
  assert.doesNotMatch(
    text,
    /^(?:cap|envar|pass_fd|user_net|macvlan\w*|iface_own|disable_rl|seccomp_log|persona_\w+|exec_bin)\b/m,
  );

  const mounts = [...text.matchAll(/^mount \{\n([^}]*)\}/gm)].map(([, body = '']) => body);
  assert.deepEqual(
    mounts.map((body) => /src: "([^"]+)"\n {2}dst: "([^"]+)"/.exec(body)?.slice(1).join(' > ')),
    [
      '/usr/lib > /usr/lib',
      '/lib > /lib',
      '/lib64 > /lib64',
      '/dev/null > /dev/null',
      '/dev/urandom > /dev/urandom',
    ],
  );
  assert.deepEqual(
    mounts.filter((body) => body.includes('rw: true')).map((body) => /"([^"]+)"/.exec(body)?.[1]),
    ['/dev/null'],
  );

  const policy = [...text.matchAll(/^seccomp_string: "(.*)"$/gm)].map(([, part]) => part).join(' ');
  for (const call of [
    ...['socket', 'socketpair', 'connect', 'bind', 'accept', 'accept4', 'listen', 'sendto'],
    ...['sendmsg', 'recvmsg', 'unshare', 'setns', 'mount', 'umount2', 'pivot_root', 'chroot'],
    ...['ptrace', 'process_vm_readv', 'bpf', 'keyctl', 'add_key', 'io_uring_enter', 'fork'],
    ...['vfork', 'memfd_create', 'execveat', 'kill', 'tkill', 'symlink', 'link', 'mknod', 'chmod'],
  ]) {
    assert.doesNotMatch(policy, new RegExp(`\\b${call}\\b`), call);
  }
  // Every call that is allowed, by hand: one more is one more way out.
  const [, allowed = '', after] = /ALLOW \{(.*)\} (.*)$/.exec(policy) ?? [];
  assert.equal(after, 'DEFAULT KILL_PROCESS');
  assert.deepEqual(
    allowed.split(',').map((call) => call.trim()),
    [
      'clone { (clone_flags & NEW_NAMESPACES) == 0 }',
      ...['execve', 'exit', 'exit_group', 'arch_prctl', 'prctl', 'prlimit64', 'capget'],
      ...['newuname', 'sysinfo', 'getpid', 'gettid', 'getuid', 'geteuid', 'getgid', 'getegid'],
      ...['getcwd', 'getrandom', 'ioctl', 'fcntl', 'brk', 'mmap', 'munmap', 'mprotect', 'madvise'],
      ...['futex', 'set_robust_list', 'set_tid_address', 'rseq', 'sched_getaffinity'],
      ...['sched_yield', 'sched_getparam', 'sched_getscheduler', 'clock_nanosleep'],
      ...['rt_sigaction', 'rt_sigprocmask', 'rt_sigreturn', 'tgkill', 'restart_syscall'],
      ...['clock_gettime', 'epoll_create1', 'epoll_ctl', 'epoll_pwait', 'eventfd2', 'pipe2'],
      ...['access', 'openat', 'close', 'read', 'pread64', 'readlink', 'write', 'newfstat'],
      ...['newfstatat', 'statx', 'getdents64', 'mkdir', 'rename', 'rmdir', 'unlink'],
    ],
  );
});

test('sandbox: without nsjail only a developer gets a sandbox, the plain one [SR-P4-007]', () =>
  inPlace(async ({ root: runs, input, child }) => {
    const before = process.env.RCM_NSJAIL;
    try {
      delete process.env.RCM_NSJAIL;
      for (const profile of ['start', 'real'] as const) {
        assert.throws(() => sandboxFor(profile, runs), { message: 'sandbox.nsjail_missing' });
      }
      const outcome = await sandboxFor('dev', runs).run(
        child(`answer(existsSync('/proc/self'))`),
        { input: { path: input, request }, limits },
        readAnswer,
      );
      assert.equal(outcome.ok && outcome.answer, true);

      // A name that leads to no program is a fault, and no reason to go without the walls.
      process.env.RCM_NSJAIL = join(runs, 'none');
      for (const profile of ['dev', 'start'] as const) {
        assert.throws(() => sandboxFor(profile, runs), { message: 'sandbox.nsjail_missing' });
      }
      // With a program there, it is the one that is started.
      process.env.RCM_NSJAIL = '/bin/false';
      const jailed = await sandboxFor('start', runs).run(
        child('answer(1)'),
        { input: { path: input, request }, limits },
        readAnswer,
      );
      assert.equal(!jailed.ok && jailed.exitCode, 1);
    } finally {
      if (before === undefined) delete process.env.RCM_NSJAIL;
      else process.env.RCM_NSJAIL = before;
    }
  }));

/** The jail without its list of calls, to see the other walls behind it. */
const withoutPolicy = (runs: string): string => {
  const path = join(dirname(runs), 'open.cfg');
  writeFileSync(path, readFileSync(config, 'utf8').replaceAll(/^seccomp_string.*$/gm, ''));
  return path;
};

test(
  'sandbox: under nsjail a child that opens a socket gets no route; on the plain shape the test says not applicable [SR-P4-002]',
  { skip },
  () =>
    inPlace(async ({ root: runs, input, child }) => {
      let visitors = 0;
      const server = createServer((socket) => {
        visitors += 1;
        socket.destroy();
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const { port } = server.address() as AddressInfo;
        const calls = child(`
          const visit = (host, port) => new Promise((resolve) => {
            const socket = connect({ host, port });
            socket.on('connect', () => resolve('connected'));
            socket.on('error', (error) => resolve(error.code));
          });
          answer([await visit('127.0.0.1', ${String(port)}), await visit('1.1.1.1', 443)]);
        `);
        const run = { input: { path: input, request }, limits };
        const open = nsjailSandbox({ root: runs, nsjail, config: withoutPolicy(runs) });
        const routed = await open.run(calls, run, readAnswer);
        assert.deepEqual(routed.ok && routed.answer, ['ENETUNREACH', 'ENETUNREACH']);

        // With the list of calls the child does not get so far: the call for a socket ends it.
        const shut = await nsjailSandbox({ root: runs, nsjail, config }).run(
          calls,
          run,
          readAnswer,
        );
        assert.equal(!shut.ok && shut.exitCode, violation);
      } finally {
        server.close();
      }
      assert.equal(visitors, 0);
    }),
);

test(
  'sandbox: under nsjail the child sees its input, its output and its program [SR-P4-003] [SR-P4-004]',
  { skip },
  () =>
    inPlace(async ({ root: runs, input, child }) => {
      const looks = child(`
        answer({
          paths: [input, output],
          root: readdirSync('/').sort(),
          tries: ['/etc/passwd', '/proc/self/environ', ${JSON.stringify(input)}].map((path) =>
            attempt(() => readFileSync(path))),
          runs: attempt(() => readdirSync(${JSON.stringify(runs)})),
          written: ['/in/file', '/in/other', '/other', '/usr/lib/other'].map((path) =>
            attempt(() => writeFileSync(path, 'x'))),
          env: process.env,
          user: [process.getuid(), process.getgid(), process.pid],
          before: readdirSync(output).length,
        });
      `);
      const outcome = await nsjailSandbox({ root: runs, nsjail, config }).run(
        looks,
        { input: { path: input, request }, limits },
        readAnswer,
      );
      assert.ok(outcome.ok, JSON.stringify(outcome));
      const {
        root: seen,
        written,
        ...rest
      } = outcome.answer as { root: string[]; written: string[] };
      assert.deepEqual(rest, {
        paths: ['/in', '/out'],
        tries: ['ENOENT', 'ENOENT', 'ENOENT'],
        runs: 'ENOENT',
        env: {},
        user: [65_534, 65_534, 1],
        // The file is made before the directory is read.
        before: 0,
      });
      const program = dirname(input).split('/')[1];
      assert.deepEqual(seen, ['dev', 'in', 'lib', 'lib64', 'out', program, 'usr'].sort());
      assert.ok(
        written.every((code) => ['EROFS', 'EACCES'].includes(code)),
        written.join(),
      );
      assert.equal(readFileSync(input, 'utf8'), 'a,b\n');
      assert.deepEqual(readdirSync(runs), []);
    }),
);

test(
  'sandbox: under nsjail a child makes no name space and starts no program of the machine [SR-P4-002] [SR-P4-004]',
  { skip },
  () =>
    inPlace(async ({ root: runs, input, child }) => {
      const run = { input: { path: input, request }, limits };
      const sandbox = nsjailSandbox({ root: runs, nsjail, config });
      const unshare = realpathSync('/usr/bin/unshare');
      const outcome = await sandbox.run(
        { program: [unshare, '--user', '/usr/bin/node'], code: [unshare] },
        run,
        readAnswer,
      );
      assert.equal(!outcome.ok && outcome.exitCode, violation);
      const starts = await sandbox.run(
        child(`spawn('/usr/bin/node', ['-v']); setInterval(() => {}, 1000);`),
        run,
        readAnswer,
      );
      assert.equal(!starts.ok && starts.exitCode, violation);
    }),
);

test(
  'sandbox: under nsjail the limits hold and nothing of a run goes on after it [SR-P4-001] [SR-P4-005] [ST-P4-010]',
  { skip },
  () =>
    inPlace(async ({ root: runs, input, child }) => {
      const sandbox = nsjailSandbox({ root: runs, nsjail, config });
      const run = (text: string, own: object): Promise<Outcome<unknown>> =>
        sandbox.run(
          child(text),
          { input: { path: input, request }, limits: { ...limits, ...own } },
          readAnswer,
        );
      const loops = await run('answer(1); for (;;);', { seconds: 1 });
      assert.equal(!loops.ok && loops.reason, 'timed_out');
      assert.ok(loops.elapsedMs < 2_000, String(loops.elapsedMs));
      assert.deepEqual(processesWith(dirname(runs)), []);
      assert.deepEqual(readdirSync(runs), []);

      // Four at once use up more time of the processors than the clock has shown.
      const busy = await run(
        `const { Worker } = await import('node:worker_threads');
         for (let at = 0; at < 4; at += 1) new Worker('for (;;);', { eval: true });
         setInterval(() => {}, 1000);`,
        { seconds: 2, memoryBytes: 16 * 1024 ** 3 },
      );
      assert.equal(!busy.ok && busy.reason, 'timed_out', JSON.stringify(busy));
      assert.ok(busy.elapsedMs >= 2_000);

      assert.ok((await run(nests, {})).ok);
      assert.deepEqual(readdirSync(runs), []);

      const memory = { memoryBytes: 2 * 1024 ** 3 };
      const bytes = await run('const all = []; for (;;) all.push(Buffer.alloc(5e7, 1));', memory);
      assert.equal(!bytes.ok && bytes.reason, 'crashed');
      const file = await run(`writeFileSync(output + '/x', Buffer.alloc(2e6)); answer(1);`, {});
      assert.equal(!file.ok && file.reason, 'crashed');
      assert.deepEqual(readdirSync(runs), []);
    }),
);

test('sandbox: under nsjail the first child answers [SR-P4-007]', { skip }, () =>
  inPlace(async ({ root: runs, input }) => {
    const worker = join(root, 'workers/file-check');
    const contract = join(root, 'packages/file-child-contract');
    const zod = realpathSync(join(contract, 'node_modules/zod'));
    assert.ok(existsSync(zod));
    const child: Child = {
      program: [
        ...['node', '--disable-wasm-trap-handler', '--disable-proto=throw'],
        join(worker, 'src/main.ts'),
      ],
      code: [worker, contract, zod],
    };
    const answerTo = async (bytes: Buffer): Promise<unknown> => {
      writeFileSync(input, bytes);
      const outcome = await nsjailSandbox({ root: runs, nsjail, config }).run(
        child,
        {
          input: { path: input, request: { version: 1, declaredSize: bytes.length } },
          limits: { ...limits, memoryBytes: 8 * 1024 ** 3 },
        },
        readAnswer,
      );
      assert.ok(outcome.ok, JSON.stringify(outcome));
      return outcome.answer;
    };
    assert.deepEqual(await answerTo(Buffer.from('a,b\n')), {
      version: 1,
      outcome: 'accepted',
      size: 4,
      kind: 'csv',
    });
    // It writes the entries of an archive, and takes them back when it refuses the archive.
    const entry = { name: 'n', size: 4, kind: 'csv', method: 'stored', packedSize: 4 };
    const taken = archive(['a,b\n', 'c,d\n']);
    assert.deepEqual(await answerTo(taken), {
      version: 1,
      outcome: 'accepted',
      size: taken.length,
      kind: 'zip',
      entries: [
        { number: 1, ...entry, start: 31 },
        { number: 2, ...entry, start: 66 },
      ],
    });
    assert.deepEqual(await answerTo(archive(['a,b\n', '#!/bin/sh\n'])), {
      version: 1,
      outcome: 'refused',
      reason: 'not_a_kind',
    });
  }),
);
