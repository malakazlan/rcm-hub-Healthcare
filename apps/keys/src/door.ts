import { constants } from 'node:crypto';
import { once } from 'node:events';
import { STATUS_CODES, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer } from 'node:https';
import type { Socket } from 'node:net';
import type { TLSSocket } from 'node:tls';
import type { Recorder } from '@rcm/logger';
import { bytesOf } from './answer.ts';
import type { Identities } from './identities.ts';
import type { KeyService, Response } from './service.ts';
import type { DoorFiles } from './settings.ts';

/** The most bytes that a request has. */
const longest = 4096;
/**
 * How many are connected at once, and how many of them may still be at their handshake, which
 * has this long, in milliseconds. So whoever has no certificate cannot hold every place. A
 * limit: who has one can, against another; a number for each comes with the second identity.
 * And the port is only for the network of the server.
 */
const mostConnections = 64;
const mostHandshakes = 16;
const handshakeLimit = 2000;
/** The least time between two lines of connections that a limit closed, in milliseconds. */
const lineEvery = 1000;

export interface DoorOptions {
  files: DoorFiles;
  service: KeyService;
  /** Whose names are let in. What each may have is for the service to say. */
  identities: Identities;
  /** Writes the line of a refusal, or throws. */
  log: Recorder;
  /**
   * How long a request has to arrive and an answer to be taken, in milliseconds; the headers
   * have half of it.
   */
  timeLimit?: number;
}

export interface Door {
  /** Begins to listen at every address, or at this one. */
  listen: (port: number, host?: string) => Promise<number>;
  /** Takes no more calls, and lets those that run end within the limit. */
  stop: (limit: number) => Promise<void>;
  /** Overwrites every answer that is still held. */
  wipe: () => void;
}

const unavailable: Response = { ok: false, reason: 'unavailable' };

/**
 * The name that a certificate gives its owner, when it is of the family of our processes:
 * `id.` and one word. The names of the pooler's roles, which the same authority signs, have
 * no dot.
 */
function identityOf(socket: TLSSocket): string | undefined {
  // More than one name is a list, whatever the types say.
  const name: unknown = socket.getPeerCertificate().subject.CN;
  return typeof name === 'string' ? /^id\.([a-z_]+)$/.exec(name)?.[1] : undefined;
}

/** The status that refuses a request by its head, before a byte of its body is read. */
function refusalOf({ url, method, headers }: IncomingMessage): number | undefined {
  if (headers.host === undefined) return 400;
  if (url !== '/v1') return 404;
  if (method !== 'POST') return 405;
  if (headers['content-type'] !== 'application/json') return 415;
  return Number(headers['content-length'] ?? 0) > longest ? 413 : undefined;
}

/** The one JSON object that the bytes hold. */
function objectIn(bytes: Buffer): object | undefined {
  try {
    // A mark of the byte order is no part of JSON, and is left for the parser to refuse.
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The way to the service: HTTP over TLS 1.3, for whoever holds a certificate of ours. */
export function keyDoor({
  files,
  service,
  identities,
  log,
  timeLimit = 10_000,
}: DoorOptions): Door {
  /** Every connection whose certificate was taken with the name in it, and the call of each. */
  const connections = new Map<Socket, string | undefined>();
  const calls = new Map<Socket, ServerResponse>();
  /** Ends the wait for a body that will not come. */
  const waiting = new Map<Socket, () => void>();
  /** The connections that are at their handshake, the oldest first, and the end of their time. */
  const handshakes = new Map<Socket, NodeJS.Timeout>();
  /** When a connection that a limit closed was last told of. */
  let toldAt = -Infinity;
  /** The answers that are not yet written. */
  const held = new Set<Buffer>();
  let isStopping = false;
  let drained = (): void => undefined;

  const server = createServer(
    {
      cert: files.certificate,
      key: files.key,
      ca: files.authority,
      requestCert: true,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.3',
      // A session that is taken up again would bring a certificate that has ended meanwhile.
      secureOptions: constants.SSL_OP_NO_TICKET,
      requestTimeout: timeLimit,
      headersTimeout: timeLimit / 2,
      keepAliveTimeout: timeLimit,
      // Node looks for what is over its time this often, and else every 30 seconds.
      connectionsCheckingInterval: timeLimit / 10,
      maxHeaderSize: 2 * longest,
      // It would be refused by an answer of the runtime's own.
      requireHostHeader: false,
    },
    (request, response) => void take(request, response),
  );
  server.maxConnections = mostConnections;
  server.on('connection', (socket: Socket) => {
    const [oldest] = handshakes.keys();
    if (handshakes.size >= mostHandshakes && oldest !== undefined) cut(oldest, 'handshakes');
    // The time of all of it: that of the runtime begins again with every byte.
    const timer = setTimeout(() => {
      cut(socket, 'handshake_late');
    }, handshakeLimit);
    handshakes.set(socket, timer);
    socket.once('close', () => {
      settle(socket);
    });
  });
  server.on('secureConnection', (socket) => {
    connections.set(socket, identityOf(socket));
    socket.once('close', () => connections.delete(socket));
    for (const one of handshakes.keys()) {
      if (one.remotePort === socket.remotePort && one.remoteAddress === socket.remoteAddress) {
        settle(one);
      }
    }
  });
  server.on('drop', () => {
    closed('places');
  });
  // Nothing can be answered, so a line that cannot be written changes nothing.
  server.on('tlsClientError', (error: NodeJS.ErrnoException, socket) => {
    // One that is gone, by itself or by a limit, and not for what its certificate is.
    const hasNoError = (socket.authorizationError as Error | null | undefined) == null;
    if (error.code === 'ECONNRESET' && hasNoError) closed('hung_up');
    else recorded('not_allowed');
  });
  server.on('checkExpectation', (request: IncomingMessage, response: ServerResponse) => {
    void take(request, response, true);
  });
  server.on('connect', (_request: IncomingMessage, socket: Socket) => {
    // The runtime has let go of it, and of its errors.
    socket.on('error', () => undefined);
    refuseRaw(socket, 405);
  });
  server.on('clientError', (error: NodeJS.ErrnoException, socket: Socket) => {
    const endWait = waiting.get(socket);
    if (endWait !== undefined) {
      endWait();
      return;
    }
    // One whose handshake failed, which is told of above, or one that ended while it was idle.
    if (!connections.has(socket) || error.code === 'ECONNRESET') socket.destroy();
    else refuseRaw(socket, 400);
  });

  /** Ends a handshake that a limit does not let go on. */
  function cut(socket: Socket, reason: string): void {
    closed(reason);
    settle(socket);
    socket.destroy();
  }
  /** Forgets a handshake, however it ended. */
  function settle(socket: Socket): void {
    clearTimeout(handshakes.get(socket));
    handshakes.delete(socket);
  }
  /** Tells of a connection that was closed before it could be judged: now and then, not of each. */
  function closed(reason: string): void {
    const now = performance.now();
    if (now - toldAt < lineEvery) return;
    toldAt = now;
    recorded('not_allowed', { reason });
  }

  /** Refuses what the runtime makes no request of, and ends the connection. */
  function refuseRaw(socket: Socket, status: number): void {
    const identity = known(socket);
    // While a call runs, no other answer may go before that of the call.
    if (calls.has(socket) || !socket.writable) return void socket.destroy();
    const answer =
      identity === undefined
        ? refusal('not_allowed', {})
        : refusal('bad_request', { status, identity });
    if (answer === unavailable) return void socket.destroy();
    const said = identity === undefined ? 200 : status;
    const text = JSON.stringify(answer);
    socket.write(
      `HTTP/1.1 ${String(said)} ${STATUS_CODES[said] ?? ''}\r\nConnection: close\r\n` +
        'Cache-Control: no-store\r\nContent-Type: application/json\r\n' +
        `Content-Length: ${String(text.length)}\r\n\r\n${text}`,
    );
    socket.destroySoon();
  }

  interface More {
    identity?: string;
    status?: number;
    reason?: string;
  }
  /** Whether the line of a refusal was written. */
  function recorded(answer: string, more: More = {}): boolean {
    try {
      log('warn', 'keys.refused', { ...more, answer });
      return true;
    } catch {
      return false;
    }
  }
  const refusal = (reason: 'bad_request' | 'not_allowed', more: More): Response =>
    recorded(reason, more) ? { ok: false, reason } : unavailable;

  /** The name that a connection proved, when the table knows it. */
  function known(socket: Socket): string | undefined {
    const identity = connections.get(socket);
    return identity !== undefined && Object.hasOwn(identities, identity) ? identity : undefined;
  }

  /**
   * Notes the call of a connection. One that sends another before that was answered is ended:
   * whatever were kept of the others would grow with their number. An answer that was given to
   * the runtime counts, though the runtime tells a moment later that it was taken.
   */
  function begin({ socket }: IncomingMessage, response: ServerResponse): boolean {
    if (calls.get(socket)?.writableEnded === false || isStopping) {
      socket.destroy();
      return false;
    }
    calls.set(socket, response);
    response.once('close', () => {
      if (calls.get(socket) === response) calls.delete(socket);
      if (calls.size === 0) drained();
    });
    return true;
  }

  function refuse(response: ServerResponse, status: number, identity?: string): void {
    const answer = refusal('bad_request', {
      status,
      ...(identity === undefined ? {} : { identity }),
    });
    // Without its line it is no refusal, but a service that cannot serve.
    send(response, answer === unavailable ? 200 : status, bytesOf(answer), true);
  }

  /** Writes the answer, and overwrites it when it is written or when nobody takes it. */
  function send(response: ServerResponse, status: number, bytes: Buffer, isLast = false): void {
    held.add(bytes);
    const timer = setTimeout(() => response.destroy(), timeLimit);
    const over = (): void => {
      clearTimeout(timer);
      bytes.fill(0);
      held.delete(bytes);
    };
    if (response.destroyed) {
      over();
      return;
    }
    response.once('close', over);
    response.writeHead(status, {
      'Cache-Control': 'no-store',
      'Content-Type': 'application/json',
      'Content-Length': bytes.length,
      ...(isLast || isStopping ? { Connection: 'close' } : {}),
    });
    // The runtime makes one block of what it is given in one turn, the head and the body, and
    // frees that without overwriting it. A body that is written alone it encrypts from ours.
    response.flushHeaders();
    setImmediate(() => {
      // Gone meanwhile, it was overwritten: noughts are no answer.
      if (response.destroyed) return;
      response.write(bytes);
      // After the body has left, and before anything more is read: a caller that has its
      // answer may ask again at once.
      process.nextTick(() => response.end());
    });
  }

  /** The body, or the status that refuses it: it is too long, or does not come to its end. */
  function bodyOf(request: IncomingMessage): Promise<Buffer | number> {
    const { promise, resolve } = Promise.withResolvers<Buffer | number>();
    const chunks: Buffer[] = [];
    let length = 0;
    const breakOff = (): void => {
      resolve(400);
    };
    waiting.set(request.socket, breakOff);
    request.on('error', breakOff);
    request.on('data', (chunk: Buffer) => {
      length += chunk.length;
      if (length > longest) resolve(413);
      else chunks.push(chunk);
    });
    request.on('end', () => {
      resolve(Buffer.concat(chunks));
    });
    return promise.finally(() => waiting.delete(request.socket));
  }

  async function take(
    request: IncomingMessage,
    response: ServerResponse,
    /** Whether it expects what we do not know. */
    isStrange = false,
  ): Promise<void> {
    if (!begin(request, response)) return;
    const identity = known(request.socket);
    if (identity === undefined) {
      send(response, 200, bytesOf(refusal('not_allowed', {})), true);
      return;
    }
    const body = (isStrange ? 400 : refusalOf(request)) ?? (await bodyOf(request));
    const asked = typeof body === 'number' ? undefined : objectIn(body);
    if (asked === undefined) {
      refuse(response, typeof body === 'number' ? body : 400, identity);
      return;
    }
    let bytes: Buffer;
    try {
      bytes = bytesOf(await service.serve(identity, asked));
    } catch {
      // A mistake of ours, which the service has written down. No word of it leaves here.
      bytes = bytesOf(unavailable);
    }
    send(response, 200, bytes);
  }

  const wipe = (): void => {
    for (const bytes of held) bytes.fill(0);
  };

  return {
    wipe,
    async listen(port, host) {
      server.listen({ port, host });
      await once(server, 'listening');
      const address = server.address();
      return typeof address === 'object' && address !== null ? address.port : port;
    },
    async stop(limit) {
      isStopping = true;
      server.close();
      for (const socket of connections.keys()) if (!calls.has(socket)) socket.destroy();
      if (calls.size > 0) {
        const over = Promise.withResolvers<undefined>();
        drained = () => {
          over.resolve(undefined);
        };
        const timer = setTimeout(drained, limit);
        await over.promise;
        clearTimeout(timer);
      }
      for (const socket of connections.keys()) socket.destroy();
      wipe();
    },
  };
}
