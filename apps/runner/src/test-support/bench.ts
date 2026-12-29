import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

/** The folders of one test file. Their names are short: the path of a socket may not be long. */
export function folders(at: string): { make: () => string; remove: () => void } {
  const top = mkdtempSync(join(at, '.t-'));
  let made = 0;
  return {
    make: () => {
      const folder = join(top, String((made += 1)));
      mkdirSync(folder, { mode: 0o700 });
      return folder;
    },
    remove: () => {
      rmSync(top, { recursive: true, force: true });
    },
  };
}

/** The settings of a program that is given the database of a test beside them. */
export function addressIn(folder: string, login: string): string {
  const file = join(folder, 'certificate');
  writeFileSync(file, 'invented');
  return `postgres://${login}@rcm-pooler:6432/rcm?sslmode=verify-full&sslrootcert=${file}&sslcert=${file}&sslkey=${file}`;
}
export const runnerSettings = (
  folder: string,
  word: string,
  database: string,
): Record<string, string> => ({
  RCM_RUNNER_WORD: word,
  RCM_RUNNER_DATABASE_URL: addressIn(folder, `rcm_${word}`),
  RCM_RUNNER_SOCKET: join(folder, 's'),
  RCM_RUNNER_STATE_FILE: join(folder, 'state'),
  TEST_DATABASE: database,
});

/** A connection to a runner by which a test says what it likes, and hears all. */
export interface Peer {
  socket: Socket;
  lines: () => Record<string, unknown>[];
  isOver: () => boolean;
}
export function peerOf(path: string): Peer {
  const socket = connect(path);
  let heard = '';
  let isOver = false;
  socket.on('data', (chunk: Buffer) => (heard += chunk.toString()));
  socket.on('error', () => undefined);
  socket.on('close', () => (isOver = true));
  return {
    socket,
    lines: () =>
      heard
        .split('\n')
        .slice(0, -1)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    isOver: () => isOver,
  };
}

/** A way to a database that a test can cut. */
export async function relayTo(
  t: TestContext,
  address: string,
): Promise<{ url: string; cut: () => void }> {
  const { hostname, port } = new URL(address);
  const sockets: Socket[] = [];
  const server = createServer((from) => {
    const to = connect(Number(port), hostname);
    sockets.push(from, to);
    for (const [one, other] of [
      [from, to],
      [to, from],
    ] as const) {
      one.on('error', () => undefined);
      one.on('close', () => other.destroy());
      one.pipe(other);
    }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = new URL(address);
  url.port = String((server.address() as AddressInfo).port);
  const cut = (): void => {
    server.close();
    for (const socket of sockets) socket.destroy();
  };
  t.after(cut);
  return { url: url.href, cut };
}

/** The codes of the lines that a program logged. */
export const codesOf = (output: string): string[] =>
  output
    .split('\n')
    .slice(0, -1)
    .map((line) => (JSON.parse(line) as { code: string }).code);
