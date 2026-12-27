import { spawnSync } from 'node:child_process';
import { appendFileSync, readdirSync, readFileSync } from 'node:fs';

/**
 * Stands on the path under the name of a program: notes how it was called and what ran at
 * that moment, then runs the program itself. A test may have a line of shell run before or
 * after one of its calls.
 */
export interface Settings {
  log: string;
  /** Where it notes how the line of the test ended. */
  hooked: string;
  /** The path on which the program itself is found. */
  path: string;
  hook?: { when: 'before' | 'after'; words: string; line: string };
}

export interface Call {
  program: string;
  args: string[];
  env: Record<string, string>;
  /** The command line of every process of this computer. */
  running: string[];
}

if (import.meta.main) {
  const [settings = '', program = '', ...args] = process.argv.slice(2);
  const { log, hooked, path, hook } = JSON.parse(readFileSync(settings, 'utf8')) as Settings;
  const running = readdirSync('/proc')
    .filter((name) => /^\d+$/.test(name))
    .map((id) => {
      try {
        return readFileSync(`/proc/${id}/cmdline`, 'utf8');
      } catch {
        return ''; // It has ended.
      }
    });
  appendFileSync(log, `${JSON.stringify({ program, args, env: process.env, running })}\n`);

  const env = { ...process.env, PATH: path };
  const runHook = (when: string): void => {
    if (hook?.when !== when || !`${program} ${args.join(' ')}`.includes(hook.words)) return;
    const ended = spawnSync('sh', ['-c', hook.line], {
      env: { ...env, CALLER: String(process.ppid) },
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    appendFileSync(hooked, `${JSON.stringify(ended.status)}\n`);
  };
  runHook('before');
  const { status } = spawnSync(program, args, { env, stdio: 'inherit' });
  runHook('after');
  process.exitCode = status ?? 1;
}
