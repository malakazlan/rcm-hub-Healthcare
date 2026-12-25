import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

export interface RunningServer {
  address: string;
  /** Asks the server to stop, waits for its end, and gives all it wrote and its status. */
  stop: () => Promise<{ status: number | null; output: string }>;
}

/** Starts the seeded server as a process of its own and waits until it answers. */
export async function runServer(t: TestContext): Promise<RunningServer> {
  const port = await freePort();
  const child = spawn(process.execPath, [join(import.meta.dirname, 'seeded-server.ts')], {
    env: { ...process.env, PORT: String(port), BUILD: 'abc1234' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => child.kill());
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
  const ended = once(child, 'close') as Promise<[number | null]>;

  while (!output.includes('service.start')) {
    if (child.exitCode !== null) throw new Error(`the server ended: ${output}`);
    await new Promise((next) => setTimeout(next, 20));
  }
  const address = `http://127.0.0.1:${String(port)}`;
  return {
    address,
    stop: async () => {
      await fetch(`${address}/stop`, { method: 'POST' });
      const [status] = await ended;
      return { status, output };
    },
  };
}

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, 'close');
  return port;
}
