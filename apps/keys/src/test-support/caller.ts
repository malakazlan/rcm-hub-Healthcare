import type { IncomingMessage, OutgoingHttpHeaders } from 'node:http';
import { request, type Agent } from 'node:https';
import { connect, type ConnectionOptions, type TLSSocket } from 'node:tls';
import type { Pair } from './certificates.ts';

/** Where a door listens, and whom a caller believes there. */
export interface Place {
  port: number;
  ca: string;
}

export interface Answered {
  status: number;
  headers: IncomingMessage['headers'];
  text: string;
  body: unknown;
}

export interface Asking {
  method?: string;
  path?: string;
  headers?: OutgoingHttpHeaders;
  agent?: Agent;
}

/** One call of an own connection, unless an agent keeps it. */
export async function call(
  { port, ca }: Place,
  pair: Pair | undefined,
  body: string | Buffer,
  { method = 'POST', path = '/v1', headers = {}, agent }: Asking = {},
): Promise<Answered> {
  const { promise, resolve, reject } = Promise.withResolvers<Answered>();
  const asked = request(
    {
      ...{ host: '127.0.0.1', servername: 'localhost', port, ca, ...pair, method, path },
      agent: agent ?? false,
      headers: {
        'Content-Type': 'application/json',
        ...('Transfer-Encoding' in headers ? {} : { 'Content-Length': Buffer.byteLength(body) }),
        ...headers,
      },
    },
    (response) => {
      let text = '';
      response.setEncoding('utf8').on('data', (chunk: string) => (text += chunk));
      response.on('error', reject).on('end', () => {
        const { statusCode = 0, headers: said } = response;
        resolve({ status: statusCode, headers: said, text, body: JSON.parse(text) });
      });
    },
  );
  asked.on('error', reject);
  asked.end(body);
  return promise;
}

/** The `id` of every request here that a test does not give one of its own: 22 letters. */
export const callId = 'a-call-of-the-tests-00';
/** The text of a request, and of the answer to it that says no more than this. */
export const requestOf = (asked: object): string => JSON.stringify({ ...asked, id: callId });
export const answerOf = (answer: object): string => JSON.stringify({ ...answer, id: callId });

export const ask = (place: Place, pair: Pair | undefined, asked: object): Promise<Answered> =>
  call(place, pair, requestOf(asked));

export interface Line {
  socket: TLSSocket;
  /** All that came so far. */
  said: () => string;
  /** Settles when the connection is gone, however it ended. */
  gone: Promise<void>;
}

/** A connection of which a test writes every byte. */
export async function lineTo(
  { port, ca }: Place,
  pair: Pair | undefined,
  // The types of Node do not name the second, which it passes on to the connection.
  options: ConnectionOptions & { allowHalfOpen?: boolean } = {},
): Promise<Line> {
  const socket = connect({
    ...{ host: '127.0.0.1', servername: 'localhost', port, ca, ...pair, ...options },
  });
  let said = '';
  socket.on('data', (chunk: Buffer) => (said += chunk.toString('latin1')));
  // It is cut while it writes.
  socket.on('error', () => undefined);
  const gone = new Promise<void>((resolve) => {
    socket.once('close', () => {
      resolve();
    });
  });
  await Promise.race([new Promise((resolve) => socket.once('secureConnect', resolve)), gone]);
  return { socket, said: () => said, gone };
}

/** The head of a request, as it goes over the line. */
export const head = (length: number, ...more: string[]): string =>
  [
    ...['POST /v1 HTTP/1.1', 'Host: localhost', 'Content-Type: application/json'],
    ...[`Content-Length: ${String(length)}`, ...more],
  ].join('\r\n') + '\r\n\r\n';
export const message = (asked: object): string => {
  const text = requestOf(asked);
  return head(Buffer.byteLength(text)) + text;
};
