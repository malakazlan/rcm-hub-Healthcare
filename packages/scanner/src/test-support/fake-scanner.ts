import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

/** One connection to the stand-in scanner, and what came over it. */
export interface Connection {
  socket: Socket;
  /** The command with its first letter, without the byte that ends it. */
  command: string;
  /** The length of each frame, the last one of length 0 included. */
  frames: number[];
  content: Buffer;
  /** Settles when the connection is closed, by either side. */
  closed: Promise<void>;
}

export interface Behaviour {
  connected?: (connection: Connection) => void;
  commanded?: (connection: Connection) => void;
  /** The frame of length 0 has come. */
  whole?: (connection: Connection) => void;
}

/** A Unix socket that does what the test says where a scanner would be. */
export async function startFakeScanner(
  t: TestContext,
  behaviour: Behaviour,
): Promise<{ socket: string; connections: Connection[] }> {
  const folder = await mkdtemp(join(tmpdir(), 'rcm-fake-scan-'));
  const socket = join(folder, 'clamd.sock');
  const connections: Connection[] = [];
  const server = createServer((accepted) => {
    const connection: Connection = {
      socket: accepted,
      command: '',
      frames: [],
      content: Buffer.alloc(0),
      closed: new Promise((resolve) => {
        accepted.once('close', () => {
          resolve();
        });
      }),
    };
    connections.push(connection);
    // The client ends a connection as it likes: the test looks at what it answered.
    accepted.on('error', () => undefined);
    accepted.on('data', reader(connection, behaviour));
    behaviour.connected?.(connection);
  });
  t.after(async () => {
    server.close();
    for (const connection of connections) connection.socket.destroy();
    await rm(folder, { recursive: true, force: true });
  });
  server.listen(socket);
  await once(server, 'listening');
  return { socket, connections };
}

/** Cuts what comes into the command and its frames. */
function reader(connection: Connection, behaviour: Behaviour): (chunk: Buffer) => void {
  let waiting = Buffer.alloc(0);
  const contents: Buffer[] = [];
  return (chunk) => {
    waiting = Buffer.concat([waiting, chunk]);
    if (connection.command === '') {
      const end = waiting.indexOf(0);
      if (end === -1) return;
      connection.command = waiting.toString('latin1', 0, end);
      waiting = waiting.subarray(end + 1);
      behaviour.commanded?.(connection);
    }
    while (waiting.length >= 4 && waiting.length >= 4 + waiting.readUInt32BE(0)) {
      const length = waiting.readUInt32BE(0);
      connection.frames.push(length);
      contents.push(waiting.subarray(4, 4 + length));
      waiting = waiting.subarray(4 + length);
      if (length === 0) {
        connection.content = Buffer.concat(contents);
        behaviour.whole?.(connection);
      }
    }
  };
}
