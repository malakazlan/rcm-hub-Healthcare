import { randomUUID } from 'node:crypto';
import type { Socket } from 'node:net';
import type { Logger } from '@rcm/logger';
import fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { downloadRoute } from './download-route.ts';
import { operationRoute, type Operations } from './operation-route.ts';
import { uploadRoute } from './upload-route.ts';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** The name of the route in the log, as `health.read`. */
    op?: string;
  }
}

export interface AppOptions {
  /** Whether its database answers; without one, it is never ready. */
  isReady?: () => Promise<boolean>;
  /** What runs an operation. Without it there is no route to one. */
  operations?: Operations;
  /** Whether the bytes of an upload have their route beside that of the operations. */
  uploads?: boolean;
  /** The directory of the downloads. Without one there is no route by which a file leaves. */
  downloads?: string | null;
  /** How long a request has to arrive, in milliseconds; its headers have half of it. */
  timeLimit?: number | undefined;
}

/**
 * The interface server, not yet listening. It logs by `log` alone, never by Fastify's
 * logger.
 */
export function createApp(
  log: Logger,
  build: string,
  {
    isReady = () => Promise.resolve(false),
    operations,
    uploads = true,
    downloads = null,
    timeLimit = 10_000,
  }: AppOptions = {},
): FastifyInstance {
  const app = fastify({
    logger: false,
    requestTimeout: timeLimit,
    // As long as a connection is kept for a next request.
    keepAliveTimeout: timeLimit,
    http: {
      headersTimeout: timeLimit / 2,
      // Node looks for what is over its time this often, and else every 30 seconds.
      connectionsCheckingInterval: timeLimit / 10,
    },
    // An identifier that the caller sends could hold anything.
    requestIdHeader: false,
    genReqId: () => randomUUID(),
    // An address that cannot be read comes here, past the hooks and the handlers below.
    frameworkErrors: (_error, request, reply) => {
      // Its type is that of a route not yet known.
      const answer = reply as FastifyReply;
      if (isUnread(request)) answer.header('connection', 'close');
      answer.code(404).send(notFound);
      logRequest(request, answer);
    },
  });

  // Closing waits for every connection that is not known to be idle. Two kinds would hold
  // it for nothing: one that has asked for nothing yet, as a browser opens ahead of time,
  // and one that is kept for a next request after the answer to a running one.
  const unused = new Set<Socket>();
  app.server.on('connection', (socket) => {
    unused.add(socket);
    socket.once('close', () => unused.delete(socket));
  });
  app.server.on('request', ({ socket }) => unused.delete(socket));
  let isClosing = false;
  app.addHook('preClose', (done) => {
    isClosing = true;
    for (const socket of unused) socket.destroy();
    done();
  });
  app.addHook('onSend', (request, reply, _payload, done) => {
    // Nor is one kept whose request was answered before all of its body was there.
    if (isClosing || isUnread(request)) reply.header('connection', 'close');
    done();
  });
  app.addHook('onResponse', (request, reply, done) => {
    logRequest(request, reply);
    done();
  });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send(notFound));
  app.setErrorHandler((error, request, reply) => {
    const status = callersMistake(error, request);
    if (status !== null) return reply.code(status).send({ error: 'bad_request' });
    log.error('error.unhandled', error, { op: nameOf(request), request: request.id });
    return reply.code(500).send({ error: 'internal', reference: request.id });
  });

  app.get('/healthz', { config: { op: 'health.read' } }, () => ({ status: 'ok', build }));
  // One word and no reason: who asks here is not known.
  app.get('/readyz', { config: { op: 'readiness.read' } }, async (_request, reply) => {
    const ready = await isReady();
    reply.code(ready ? 200 : 503).header('cache-control', 'no-store');
    return { status: ready ? 'ready' : 'unavailable' };
  });
  if (operations !== undefined) {
    void app.register(operationRoute(operations));
    if (uploads) void app.register(uploadRoute(operations));
    if (downloads !== null) {
      void app.register(downloadRoute({ ...operations, directory: downloads, log }));
    }
  }
  return app;

  /** Never the address, which can hold a ticket: a route is told by its name (SR-P3-025). */
  function logRequest(request: FastifyRequest, reply: FastifyReply): void {
    log.info('request.done', {
      op: nameOf(request),
      request: request.id,
      status: reply.statusCode,
      ms: Math.round(reply.elapsedTime * 10) / 10,
    });
  }
}

const notFound = { error: 'not_found' };

/** Whether a part of its body was not read yet. */
const isUnread = ({ raw, headers }: FastifyRequest): boolean =>
  !raw.complete &&
  (headers['transfer-encoding'] !== undefined || Number(headers['content-length'] ?? 0) > 0);

const nameOf = (request: FastifyRequest): string =>
  request.routeOptions.config.op ?? 'request.unmatched';

/**
 * The status of a request that Fastify itself refused, such as one with a malformed body, or
 * that ended before all of it was there. An error of our own code is our failure, whatever
 * status it carries.
 */
function callersMistake(error: unknown, { raw }: FastifyRequest): number | null {
  // The very error with which the request broke off; one of ours can have the same code.
  if (error !== null && error === raw.errored) return 400;
  const { code, statusCode } = Object(error) as { code?: unknown; statusCode?: unknown };
  const isFastifys = typeof code === 'string' && code.startsWith('FST_ERR_');
  return isFastifys && typeof statusCode === 'number' && statusCode < 500 ? statusCode : null;
}
