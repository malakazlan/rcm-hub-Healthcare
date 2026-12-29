import { readFileSync } from 'node:fs';
import { connect, createSecureContext, type SecureContext, type TLSSocket } from 'node:tls';
import { exchange, longestBody, longestHead } from './exchange.ts';
import { NoAnswer, silent, silentBy } from './no-answer.ts';

/** How many connections there are at once: the door ends others when a process has more. */
const mostConnections = 16;
const mostWaiting = 64;
/** In milliseconds: a call in all, its connection, and the rest of one between two calls. */
const callLimit = 2000;
const connectLimit = 1000;
const idleLimit = 5000;

export interface ConnectionOptions {
  host: string;
  port: number;
  serverName: string;
  /** The paths of the three files. */
  certificate: string;
  key: string;
  authority: string;
}

export interface Connections {
  /**
   * Sends one request and gives what `read` makes of the body of its answer, or throws a
   * `NoAnswer`. One that may be repeated is sent a second time when its connection was gone.
   */
  call: <Answer>(
    request: string,
    read: (body: Buffer) => Answer,
    mayRepeat: boolean,
  ) => Promise<Answer>;
  /** Ends every connection and every call. */
  close: () => void;
}

interface Line {
  socket: TLSSocket;
  /** Where its answers are gathered. */
  bytes: Buffer;
}
/** Takes a connection that is free, or the place to make one. */
type Waiter = (line: Line | undefined) => void;

export function connectionsTo(options: ConnectionOptions): Connections {
  const { host, port, serverName } = options;
  /** One for each socket that is not closed, and for each that is about to be made. */
  let places = 0;
  const waiting: Waiter[] = [];
  const idle = new Map<Line, NodeJS.Timeout>();
  const sockets = new Set<TLSSocket>();
  const running = new Set<AbortController>();

  /** Gives the place of a connection that is gone to whoever waits. */
  const leave = (): void => {
    const next = waiting.shift();
    if (next === undefined) places -= 1;
    else next(undefined);
  };
  /** Gives a connection that did its call to whoever waits, or keeps it for a while. */
  const rest = (line: Line): void => {
    if (line.socket.destroyed) return;
    const next = waiting.shift();
    if (next !== undefined) {
      next(line);
      return;
    }
    const end = (): void => {
      line.socket.destroy();
    };
    // What comes unasked would pass for the answer to the next call.
    line.socket.once('data', end);
    idle.set(line, setTimeout(end, idleLimit));
  };
  const wake = (line: Line): void => {
    clearTimeout(idle.get(line));
    idle.delete(line);
    line.socket.removeAllListeners('data');
  };

  /** A connection that is free, or the place to make one. */
  function free(signal: AbortSignal): Promise<Line | undefined> {
    const [line] = [...idle.keys()].slice(-1);
    if (line !== undefined) {
      wake(line);
      return Promise.resolve(line);
    }
    if (places < mostConnections) {
      places += 1;
      return Promise.resolve(undefined);
    }
    if (waiting.length >= mostWaiting) return Promise.reject(silent('busy'));
    const { promise, resolve, reject } = Promise.withResolvers<Line | undefined>();
    const take: Waiter = (given) => {
      signal.removeEventListener('abort', giveUp);
      resolve(given);
    };
    const giveUp = (): void => {
      waiting.splice(waiting.indexOf(take), 1);
      reject(silent('late'));
    };
    waiting.push(take);
    signal.addEventListener('abort', giveUp);
    return promise;
  }

  /** Read for every connection, so that a new set is taken without a restart. */
  function secrets(): SecureContext {
    const key = readFileSync(options.key);
    try {
      return createSecureContext({
        cert: readFileSync(options.certificate),
        key,
        // With an authority given, those of the runtime are not believed.
        ca: readFileSync(options.authority),
        minVersion: 'TLSv1.3',
      });
    } finally {
      key.fill(0);
    }
  }

  /** Makes a connection on a place that was given. */
  async function made(signal: AbortSignal): Promise<Line> {
    if (signal.aborted) {
      leave();
      throw silent('late');
    }
    let secureContext: SecureContext;
    try {
      secureContext = secrets();
    } catch {
      leave();
      // The error of the runtime holds a path.
      throw silent('files');
    }
    const socket = connect({
      ...{ host, port, servername: serverName, secureContext },
      // Said here, so that no variable of the environment can say otherwise.
      rejectUnauthorized: true,
    });
    const line = { socket, bytes: Buffer.alloc(longestHead + longestBody) };
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.once('close', () => {
      sockets.delete(socket);
      wake(line);
      leave();
    });
    const { promise, resolve, reject } = Promise.withResolvers<undefined>();
    const late = (): void => {
      reject(silent('late'));
    };
    const timer = setTimeout(late, connectLimit);
    signal.addEventListener('abort', late);
    socket.once('error', (error) => {
      reject(silentBy(error));
    });
    socket.once('close', () => {
      reject(silent('away'));
    });
    socket.once('secureConnect', () => {
      resolve(undefined);
    });
    try {
      await promise;
      return line;
    } catch (error) {
      socket.destroy();
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', late);
    }
  }

  async function attempt<Answer>(
    request: string,
    read: (body: Buffer) => Answer,
    signal: AbortSignal,
  ): Promise<Answer> {
    const line = (await free(signal)) ?? (await made(signal));
    try {
      const { answer, isKept } = await exchange(line.socket, line.bytes, request, signal, read);
      if (isKept) rest(line);
      else line.socket.destroy();
      return answer;
    } catch (error) {
      line.socket.destroy();
      throw error;
    }
  }

  return {
    async call(request, read, mayRepeat) {
      const over = new AbortController();
      const timer = setTimeout(() => {
        over.abort();
      }, callLimit);
      running.add(over);
      try {
        return await attempt(request, read, over.signal).catch((error: unknown) => {
          const isGone = error instanceof NoAnswer && error.isUnanswered;
          if (!mayRepeat || !isGone || over.signal.aborted) throw error;
          return attempt(request, read, over.signal);
        });
      } finally {
        clearTimeout(timer);
        running.delete(over);
      }
    },
    close() {
      for (const over of running) over.abort();
      for (const socket of sockets) socket.destroy();
    },
  };
}
