import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

export interface LaunchedServer {
  port: number;
  /** All it wrote so far, on either stream. */
  output: () => string;
  /** Its status, when it has ended and all it wrote was read. */
  ended: Promise<number | null>;
  /** Sends a real signal, which on Windows ends a process at once. */
  signal: () => void;
  /** Closes the reading end of its log: the next line it writes fails. */
  stopReading: () => void;
}

export interface RunningServer extends LaunchedServer {
  address: string;
  /** Asks the server to stop, waits for its end, and gives all it wrote and its status. */
  stop: () => Promise<{ status: number | null; output: string }>;
}

/** Starts the seeded server as a process of its own. */
export async function launchServer(
  t: TestContext,
  env: Record<string, string> = {},
): Promise<LaunchedServer> {
  const port = await freePort();
  const child = spawn(process.execPath, [join(import.meta.dirname, 'seeded-server.ts')], {
    env: { ...process.env, PORT: String(port), BUILD: 'abc1234', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => child.kill('SIGKILL'));
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
  const ended = once(child, 'close').then(([status]) => status as number | null);
  return {
    port,
    output: () => output,
    ended,
    signal: () => void child.kill('SIGTERM'),
    stopReading: () => void child.stdout.destroy(),
  };
}

/** Starts the seeded server and waits until it answers. */
export async function runServer(
  t: TestContext,
  env: Record<string, string> = {},
): Promise<RunningServer> {
  const launched = await launchServer(t, env);
  const { port, output, ended } = launched;
  const early = ended.then(() => {
    throw new Error(`the server ended: ${output()}`);
  });
  // It ends in every test, and only before its start does anybody ask.
  early.catch(() => undefined);
  while (!output().includes('service.start')) {
    await Promise.race([early, new Promise((next) => setTimeout(next, 20))]);
  }
  const address = `http://127.0.0.1:${String(port)}`;
  return {
    ...launched,
    address,
    stop: async () => {
      await fetch(`${address}/stop`, { method: 'POST' });
      return { status: await ended, output: output() };
    },
  };
}

export async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, 'close');
  return port;
}
