import { spawn } from 'node:child_process';
import { once } from 'node:events';
import type { TestContext } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';

/** A program that runs beside a test, as a process of its own. */
export interface Program {
  pid: number;
  /** All it wrote so far, on either stream. */
  output: () => string;
  /** Its status, or the name of the signal that ended it, once all it wrote was read. */
  ended: Promise<number | string | null>;
  isOver: () => boolean;
  signal: (name: NodeJS.Signals) => void;
}

/**
 * Runs a file of ours with these settings and none of the test's own beside `PATH`. It is
 * ended with the test, and the test waits until it is gone.
 */
export function startProgram(
  t: TestContext,
  file: string,
  env: Readonly<Record<string, string | undefined>>,
): Program {
  const child = spawn(process.execPath, [file], {
    env: { PATH: process.env.PATH, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk: Buffer) => (output += chunk.toString()));
  }
  // A test run that is cut off ends without the end of its tests.
  const atExit = (): void => void child.kill('SIGKILL');
  process.once('exit', atExit);
  let isOver = false;
  const ended = once(child, 'close').then(([status, signal]) => {
    isOver = true;
    process.removeListener('exit', atExit);
    return (status ?? signal) as number | string | null;
  });
  t.after(async () => {
    child.kill('SIGKILL');
    await ended;
  });
  return {
    pid: child.pid ?? 0,
    output: () => output,
    ended,
    isOver: () => isOver,
    signal: (name) => void child.kill(name),
  };
}

/** Asks again and again until it is so, or fails with what was waited for. */
export async function waitFor(
  what: string,
  isSo: () => boolean | Promise<boolean>,
  seconds = 20,
): Promise<void> {
  const deadline = performance.now() + seconds * 1000;
  while (!(await isSo())) {
    if (performance.now() > deadline) throw new Error(`${what}: not within ${String(seconds)} s`);
    await pause(25);
  }
}
