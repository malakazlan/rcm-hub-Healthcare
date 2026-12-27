import { constants } from 'node:crypto';
import { once } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:https';
import type { Socket } from 'node:net';
import type { TLSSocket } from 'node:tls';
import type { Recorder } from '@rcm/logger';
import { bytesOf } from './answer.ts';
import type { Identities } from './identities.ts';
import type { KeyService, Response } from './service.ts';
import type { DoorFiles } from './settings.ts';

/** The most bytes that a request has, and how many callers are connected at once. */
const longest = 4096;
const mostConnections = 64;

export interface DoorOptions {
  files: DoorFiles;
  service: KeyService;
  /** Whose names are let in. What each may have is for the service to say. */
  identities: Identities;
  /** Writes the line of a refusal, or throws. */
  log: Recorder;
  /**
   * How long a request has to arrive and an answer to be taken, in milliseconds; a
   * handshake and the headers have half of it.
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
      handshakeTimeout: timeLimit / 2,
      requestTimeout: timeLimit,
      headersTimeout: timeLimit / 2,
      keepAliveTimeout: timeLimit,
      // Node looks for what is over its time this often, and else every 30 seconds.
      connectionsCheckingInterval: timeLimit / 10,
      maxHeaderSize: 2 * longest,
    },
    (request, response) => void take(request, response),
  );
  server.maxConnections = mostConnections;
  server.on('secureConnection', (socket) => {
    connections.set(socket, identityOf(socket));
    socket.once('close', () => connections.delete(socket));
  });
  server.on('tlsClientError', () => {
    // Nothing can be answered, so a line that cannot be written changes nothing.
    recorded('not_allowed');
  });
  server.on('checkExpectation', (request: IncomingMessage, response: ServerResponse) => {
    if (begin(request, response)) refuse(response, 400);
  });
  server.on('clientError', (error: NodeJS.ErrnoException, socket: Socket) => {
    const endWait = waiting.get(socket);
    if (endWait !== undefined) {
      endWait();
      return;
    }
    // One whose handshake failed, which is told of above; one that ended while it was idle;
    // or one that sent more while a call of it runs.
    const isOurs = connections.has(socket) && error.code !== 'ECONNRESET';
    if (!isOurs || calls.has(socket) || !socket.writable) {
      return void socket.destroy();
    }
    if (!recorded('bad_request', { status: 400 })) return void socket.destroy();
    const answer = JSON.stringify({ ok: false, reason: 'bad_request' });
    socket.write(
      `HTTP/1.1 400 Bad Request\r\nConnection: close\r\nCache-Control: no-store\r\n` +
        `Content-Type: application/json\r\nContent-Length: ${String(answer.length)}\r\n\r\n${answer}`,
    );
    socket.destroySoon();
  });

  /** Whether the line of a refusal was written. */
  function recorded(answer: string, more: { identity?: string; status?: number } = {}): boolean {
    try {
      log('warn', 'keys.refused', { ...more, answer });
      return true;
    } catch {
      return false;
    }
  }
  const refusal = (
    reason: 'bad_request' | 'not_allowed',
    more: { identity?: string; status?: number },
  ): Response => (recorded(reason, more) ? { ok: false, reason } : unavailable);

  /** Notes the call of a connection. One that comes before the last was answered is not heard. */
  function begin({ socket }: IncomingMessage, response: ServerResponse): boolean {
    const earlier = calls.get(socket);
    if (earlier !== undefined) {
      earlier.once('close', () => {
        socket.destroySoon();
      });
      return false;
    }
    if (isStopping) {
      socket.destroy();
      return false;
    }
    calls.set(socket, response);
    response.once('close', () => {
      calls.delete(socket);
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
    const cut = setTimeout(() => response.destroy(), timeLimit);
    const over = (): void => {
      clearTimeout(cut);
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
    response.end(bytes);
  }

  /** The body, or the status that refuses it: it is too long, or does not come to its end. */
  function bodyOf(request: IncomingMessage): Promise<Buffer | number> {
    const { promise, resolve } = Promise.withResolvers<Buffer | number>();
    const chunks: Buffer[] = [];
    let length = 0;
    const cut = (): void => {
      resolve(400);
    };
    waiting.set(request.socket, cut);
    request.on('error', cut);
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

  async function take(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (!begin(request, response)) return;
    const identity = connections.get(request.socket);
    if (identity === undefined || !Object.hasOwn(identities, identity)) {
      send(response, 200, bytesOf(refusal('not_allowed', {})), true);
      return;
    }
    const body = refusalOf(request) ?? (await bodyOf(request));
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
