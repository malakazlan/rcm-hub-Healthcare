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

/**
 * What the server is told of its resolver: a setting of the right form, whose files hold no
 * certificate, and the address that is used in its place.
 */
export const resolvedBy = (address: string): Record<string, string> => ({
  RCM_RESOLVE_DATABASE_URL:
    'postgres://rcm_resolve@localhost/rcm?sslmode=verify-full' +
    '&sslrootcert=/dev/null&sslcert=/dev/null&sslkey=/dev/null',
  TEST_RESOLVER: address,
});

/** How a server is given its port: the tests of this helper give their own. */
export interface Launching {
  portOf?: () => Promise<number>;
}

/** Starts the seeded server as a process of its own. */
export async function launchServer(
  t: TestContext,
  env: Record<string, string> = {},
  { portOf = freePort }: Launching = {},
): Promise<LaunchedServer> {
  const port = await portOf();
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

/**
 * A free port is asked for, given back, and only then taken by the server: in between,
 * another process can take it. That is no failure of the server, so it is started again.
 */
const tries = 5;

/** Starts the seeded server and waits until it answers. */
export async function runServer(
  t: TestContext,
  env: Record<string, string> = {},
  launching: Launching = {},
): Promise<RunningServer> {
  for (let attempt = 1; ; attempt += 1) {
    const launched = await launchServer(t, env, launching);
    const started = await startOf(launched);
    if (started === 'started') return answering(launched);
    const lostItsPort = launched.output().includes('"port.taken"');
    if (!lostItsPort || attempt === tries) {
      throw new Error(`the server ended: ${launched.output()}`);
    }
  }
}

/** Waits for the line of the start, or for the end if that comes first. */
async function startOf({ output, ended }: LaunchedServer): Promise<'started' | 'ended'> {
  const end = ended.then(() => 'ended' as const);
  const hasStarted = (): boolean => output().includes('service.start');
  while (!hasStarted()) {
    const pause = new Promise<'waited'>((next) =>
      setTimeout(() => {
        next('waited');
      }, 20),
    );
    // A server that started and ended at once still started.
    if ((await Promise.race([end, pause])) === 'ended') return hasStarted() ? 'started' : 'ended';
  }
  return 'started';
}

function answering(launched: LaunchedServer): RunningServer {
  const address = `http://127.0.0.1:${String(launched.port)}`;
  return {
    ...launched,
    address,
    stop: async () => {
      await fetch(`${address}/stop`, { method: 'POST' });
      return { status: await launched.ended, output: launched.output() };
    },
  };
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
