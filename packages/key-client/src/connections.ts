import { readFileSync } from 'node:fs';
import { connect, createSecureContext, type SecureContext, type TLSSocket } from 'node:tls';
import { exchange, longestBody, longestHead } from './exchange.ts';
import { NoAnswer, silent, silentBy } from './no-answer.ts';

/** How many connections there are at once: the door ends others when a process has more. */
const mostConnections = 16;
const mostWaiting = 64;
/** In milliseconds: a call in all, and its connection. */
const callLimit = 2000;
const connectLimit = 1000;

export interface ConnectionOptions {
  host: string;
  port: number;
  serverName: string;
  /** The paths of the three files. */
  certificate: string;
  key: string;
  authority: string;
}

/** One request with a name of its own, and what reads the body of the answer to it. */
export interface Try<Answer> {
  request: string;
  read: (body: Buffer) => Answer;
}

export interface Connections {
  /**
   * Sends one request over a connection of its own, and gives what `read` makes of the body of
   * its answer or throws a `NoAnswer`. One that may be repeated is made and sent a second time,
   * over another connection, when its own was gone.
   */
  call: <Answer>(next: () => Try<Answer>, mayRepeat: boolean) => Promise<Answer>;
  /** Ends every connection and every call. */
  close: () => void;
}

export function connectionsTo(options: ConnectionOptions): Connections {
  const { host, port, serverName } = options;
  /** One for each socket that is not closed, and for each that is about to be made. */
  let places = 0;
  /** Each takes the place that it is given. */
  const waiting: (() => void)[] = [];
  const sockets = new Set<TLSSocket>();
  const running = new Set<AbortController>();

  /** Gives the place of a connection that is gone to whoever waits. */
  const leave = (): void => {
    const next = waiting.shift();
    if (next === undefined) places -= 1;
    else next();
  };
  /** Settles when there is a place for one connection more. */
  function place(signal: AbortSignal): Promise<void> {
    if (places < mostConnections) {
      places += 1;
      return Promise.resolve();
    }
    if (waiting.length >= mostWaiting) return Promise.reject(silent('busy'));
    const { promise, resolve, reject } = Promise.withResolvers<undefined>();
    const take = (): void => {
      signal.removeEventListener('abort', giveUp);
      resolve(undefined);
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
  async function made(signal: AbortSignal): Promise<TLSSocket> {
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
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.once('close', () => {
      sockets.delete(socket);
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
      return socket;
    } catch (error) {
      socket.destroy();
      throw error;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', late);
    }
  }

  async function attempt<Answer>(
    { request, read }: Try<Answer>,
    signal: AbortSignal,
  ): Promise<Answer> {
    await place(signal);
    const socket = await made(signal);
    try {
      const bytes = Buffer.alloc(longestHead + longestBody);
      return await exchange(socket, bytes, request, signal, read);
    } finally {
      // Never a second call: what comes late would pass for its answer.
      socket.destroy();
    }
  }

  return {
    async call(next, mayRepeat) {
      const over = new AbortController();
      const timer = setTimeout(() => {
        over.abort();
      }, callLimit);
      running.add(over);
      try {
        return await attempt(next(), over.signal).catch((error: unknown) => {
          const isGone = error instanceof NoAnswer && error.isUnanswered;
          if (!mayRepeat || !isGone || over.signal.aborted) throw error;
          return attempt(next(), over.signal);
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
