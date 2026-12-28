import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';

export interface Program {
  pid: number;
  /** All it wrote so far, on either stream. */
  output: () => string;
  /** The codes of its lines so far. */
  codes: () => string[];
  /** How it ended: its status, or the name of the signal that ended it. */
  ended: Promise<number | string | null>;
  isOver: () => boolean;
  signal: (name?: NodeJS.Signals) => void;
  /** Closes the reading end of its output: the next line it writes fails. */
  stopReading: () => void;
}

/** Runs one of the programs with the database of a test, or a file of the product as it is. */
export function run(
  t: TestContext,
  env: Record<string, string | undefined>,
  words = [join(import.meta.dirname, 'program.ts')],
): Program {
  const child = spawn(process.execPath, words, {
    env: { ...process.env, NODE_OPTIONS: undefined, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => child.kill('SIGKILL'));
  let output = '';
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk: Buffer) => (output += chunk.toString()));
  }
  let isOver = false;
  const ended = once(child, 'close').then(([status, signal]) => {
    isOver = true;
    return (status ?? signal) as number | string | null;
  });
  return {
    pid: child.pid ?? 0,
    output: () => output,
    codes: () => codesOf(output),
    ended,
    isOver: () => isOver,
    signal: (name = 'SIGTERM') => void child.kill(name),
    stopReading: () => void child.stdout.destroy(),
  };
}

export const codesOf = (output: string): string[] =>
  output
    .split('\n')
    .slice(0, -1)
    .map((line) => (JSON.parse(line) as { code: string }).code);

export async function until(
  what: string,
  isSo: () => boolean | Promise<boolean>,
  seconds = 20,
): Promise<void> {
  const deadline = Date.now() + seconds * 1000;
  while (!(await isSo())) {
    if (Date.now() > deadline) throw new Error(`${what}: not within ${String(seconds)} s`);
    await pause(25);
  }
}

/** The ports this process was given: the system can give one again as soon as it is free. */
const given = new Set<number>();

export async function freePort(): Promise<number> {
  for (;;) {
    const server = createServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    server.close();
    await once(server, 'close');
    if (given.has(port)) continue;
    given.add(port);
    return port;
  }
}
