import { connect, type Socket } from 'node:net';
import { isAbsolute } from 'node:path';

/** An answer of the scanner has at most this many bytes, the one that ends it included. */
const answerLimit = 512;
/** The longest path of a Unix socket. A longer one is cut, and is then the path of another. */
const pathLimit = 107;

export type Heard =
  | { heard: 'words'; words: string; isAfterAll: boolean }
  | { heard: 'too_long' | 'closed' | 'timed_out' | 'no_socket' | 'connect_failed' };

export interface Request {
  socket: string;
  connectLimitMs: number;
  /** From the connection to the end of the answer. */
  timeLimitMs: number;
  /** Sends what comes before the last bytes, and says whether all of it was sent. */
  send?: (socket: Socket) => Promise<boolean>;
  /** The bytes after which the scanner may answer. */
  last: Uint8Array;
}

/**
 * One connection to the scanner: sends the request and hears one answer. Whatever happens ends
 * in one of the closed list, with the connection destroyed.
 */
export function converse({
  socket: path,
  connectLimitMs,
  timeLimitMs,
  send = () => Promise.resolve(true),
  last,
}: Request): Promise<Heard> {
  if (!isAbsolute(path) || Buffer.byteLength(path) > pathLimit) {
    return Promise.resolve({ heard: 'connect_failed' });
  }
  return new Promise((resolve) => {
    let isConnected = false;
    let isAllSent = false;
    let received = Buffer.alloc(0);
    const socket = connect({ path });
    // Only the first call counts: a promise is settled once.
    const settle = (heard: Heard): void => {
      clearTimeout(timer);
      socket.destroy();
      resolve(heard);
    };
    const isOver = (): void => {
      settle({ heard: 'timed_out' });
    };
    let timer = setTimeout(isOver, connectLimitMs);

    socket.on('connect', () => {
      isConnected = true;
      clearTimeout(timer);
      timer = setTimeout(isOver, timeLimitMs);
      void send(socket).then((wasSent) => {
        if (!wasSent) settle({ heard: 'closed' });
        else {
          // Before the bytes go: an answer that was heard until now did not wait for them.
          isAllSent = true;
          void write(socket, last);
        }
      });
    });
    socket.on('data', (chunk: Buffer) => {
      if (received.length + chunk.length > answerLimit) settle({ heard: 'too_long' });
      else {
        received = Buffer.concat([received, chunk]);
        if (received.includes(0)) words();
      }
    });
    // An answer that its zero byte did not end is not whole.
    socket.on('end', () => {
      settle({ heard: 'closed' });
    });
    socket.on('close', () => {
      settle({ heard: 'closed' });
    });
    socket.on('error', ({ code }: NodeJS.ErrnoException) => {
      if (isConnected) settle({ heard: 'closed' });
      else settle({ heard: code === 'ENOENT' ? 'no_socket' : 'connect_failed' });
    });

    // The last zero byte ends the answer. Any other one stays, and no answer on a list has one.
    function words(): void {
      const text = received.toString('latin1').replace(/\0$/, '');
      settle({ heard: 'words', words: text, isAfterAll: isAllSent });
    }
  });
}

/** Writes these bytes as one piece and waits until the system took them. */
export function write(socket: Socket, ...parts: Uint8Array[]): Promise<boolean> {
  return new Promise((resolve) => {
    socket.cork();
    for (const part of parts.slice(0, -1)) socket.write(part);
    socket.write(parts.at(-1) ?? '', (error) => {
      resolve(!error && !socket.destroyed);
    });
    socket.uncork();
  });
}
