/** One connection between the taker and a runner: lines in, lines out, and one end. */
import type { Socket } from 'node:net';
import {
  encoded,
  longestLine,
  messageOf,
  type FromRunner,
  type FromTaker,
  type Said,
  type Side,
} from './messages.ts';

/** Why a connection is over: this side ended it, the other did, or what the other sent or left unread. */
export type Closed = 'ended' | 'lost' | 'too_long' | 'too_many' | 'no_message' | 'not_read';

export interface Channel {
  /** Sends one line, or nothing when the connection is over. */
  send: (message: FromRunner | FromTaker) => void;
  /** Sends what was said and closes. */
  end: () => void;
  /** Closes at once. */
  cut: () => void;
}

/** More lines than these in a second are no work, but a peer that is out of order. */
const mostLines = 2000;
const ofTime = 1000;
/** The most bytes that wait for a peer that does not read them. */
const mostUnread = 65_536;
const lineEnd = 0x0a;

/**
 * Reads what the side `from` says on a connection. `onClosed` is called once, and no message
 * comes after it.
 */
export function channelOn<From extends Side>(
  socket: Socket,
  from: From,
  {
    onMessage,
    onClosed,
  }: { onMessage: (message: Said[From]) => void; onClosed: (why: Closed) => void },
): Channel {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let isOver = false;
  /** What came of a line whose end did not. */
  let held: Buffer[] = [];
  let length = 0;
  /** When the last lines came, by the clock that nobody sets. */
  const times: number[] = [];

  const close = (why: Closed): void => {
    if (isOver) return;
    isOver = true;
    held = [];
    // What was said before `end` still goes out.
    if (why === 'ended') socket.end();
    else socket.destroy();
    onClosed(why);
  };

  /** What a line comes to: its message, or why it ends the connection. */
  function read(line: Buffer): Said[From] | Closed {
    const now = performance.now();
    times.push(now);
    if (times.length > mostLines && now - (times.shift() ?? 0) < ofTime) return 'too_many';
    try {
      return messageOf(from, decoder.decode(line)) ?? 'no_message';
    } catch {
      return 'no_message';
    }
  }

  socket.on('data', (chunk: Buffer) => {
    let rest = chunk;
    while (!isOver && rest.length > 0) {
      const at = rest.indexOf(lineEnd);
      const piece = at === -1 ? rest : rest.subarray(0, at);
      length += piece.length;
      if (length > longestLine) {
        close('too_long');
        return;
      }
      held.push(piece);
      if (at === -1) return;
      const found = read(Buffer.concat(held));
      held = [];
      length = 0;
      rest = rest.subarray(at + 1);
      if (typeof found === 'string') close(found);
      else onMessage(found);
    }
  });
  // An error is followed by the close, and says nothing that is not known then.
  socket.on('error', () => undefined);
  for (const event of ['end', 'close'] as const) {
    socket.on(event, () => {
      close('lost');
      if (event === 'end') socket.destroy();
    });
  }

  return {
    send: (message) => {
      if (isOver) return;
      socket.write(encoded(message));
      if (socket.writableLength > mostUnread) close('not_read');
    },
    end: () => {
      close('ended');
    },
    cut: () => {
      if (!isOver) socket.destroy();
      close('ended');
    },
  };
}
