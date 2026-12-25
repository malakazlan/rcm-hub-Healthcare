import { spawn, type ChildProcess } from 'node:child_process';
import { once, type EventEmitter } from 'node:events';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';

export interface Program {
  /** Stands before each line that the program writes. */
  name: string;
  /** What Node is started with: the file, then its arguments. */
  args: string[];
}

export interface Result {
  /** Of the first program that failed, or 0. A program that we ended did not fail. */
  status: number;
  /** True when a stop signal ended the run. */
  stopped: boolean;
}

export interface Surroundings {
  cwd: string;
  /** Where the stop signals arrive: `process`, or a stand-in for a test. */
  signals: EventEmitter;
  write: (line: string) => void;
}

const stopSignals = ['SIGINT', 'SIGTERM'];
const patienceMs = 5000;

/** Runs the programs until one of them ends or a stop signal comes, then ends the others. */
export async function runTogether(
  programs: Program[],
  { cwd, signals, write }: Surroundings,
): Promise<Result> {
  const width = Math.max(...programs.map(({ name }) => name.length));
  let stopping = false;
  let status = 0;
  let stopped = false;
  const children: ChildProcess[] = [];

  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    for (const child of children) end(child);
  };
  const onSignal = (): void => {
    stopped = true;
    stop();
  };
  for (const signal of stopSignals) signals.on(signal, onSignal);

  await Promise.all(
    programs.map(async ({ name, args }) => {
      const child = spawn(process.execPath, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
      children.push(child);
      const put = (line: string): void => {
        write(`${name.padEnd(width)} | ${line}\n`);
      };
      put(`process ${String(child.pid)}`);
      const written = [child.stdout, child.stderr].map((stream) => eachLine(stream, put));
      const [code] = (await once(child, 'exit')) as [number | null];
      if (!stopping) status = code ?? 1;
      stop();
      await Promise.all(written);
    }),
  );
  for (const signal of stopSignals) signals.off(signal, onSignal);
  return { status, stopped };
}

/** Asks the program to end, and ends it by force when it does not. */
function end(child: ChildProcess): void {
  child.kill();
  const timer = setTimeout(() => child.kill('SIGKILL'), patienceMs);
  child.once('exit', () => {
    clearTimeout(timer);
  });
  if (child.exitCode !== null || child.signalCode !== null) clearTimeout(timer);
}

async function eachLine(stream: Readable, put: (line: string) => void): Promise<void> {
  for await (const line of createInterface({ input: stream })) put(line);
}
