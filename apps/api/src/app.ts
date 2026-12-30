import { randomUUID } from 'node:crypto';
import { BlockList, isIP, isIPv6, type Socket } from 'node:net';
import type { Logger } from '@rcm/logger';
import fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { downloadRoute } from './download-route.ts';
import { operationRoute, type Operations } from './operation-route.ts';
import { pageRoute, type PageOptions } from './page-route.ts';
import { markAnswer, proofRoute, sessionGate, type SessionSettings } from './session-gate.ts';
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
  /**
   * With it, the interface is for a page of our own with the cookie of a session and its proof,
   * and nothing else says who calls.
   */
  sessions?: SessionSettings | null;
  /** How many proxies of ours stand before the server, which say whose request it is. */
  proxyHops?: number;
  /** The directory of the downloads. Without one there is no route by which a file leaves. */
  downloads?: string | null;
  /** What the pictures of pages are drawn with. Without it there is no route to one. */
  pages?: PageOptions['pages'] | null;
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
    sessions = null,
    proxyHops = 0,
    downloads = null,
    pages = null,
    timeLimit = 10_000,
  }: AppOptions = {},
): FastifyInstance {
  // Left out, the question would be passed by, and a body read for whoever has a cookie.
  if (sessions !== null && operations !== undefined && operations.stillLive === undefined) {
    throw new Error('with sessions on, something has to say whether a session is live');
  }
  const app = fastify({
    logger: false,
    trustProxy: (address, hop) => hop < proxyHops && (hop > 0 || isInside(address)),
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
      if (isGated(request)) markAnswer(answer);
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
  app.addHook('onRequest', (request, reply, next) => {
    // Before its body: no gate stands where no route is, and nobody is to be read there.
    if (request.is404 && isGated(request)) {
      markAnswer(reply);
      reply.code(404).send(notFound);
    } else next();
  });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send(notFound));
  app.setErrorHandler((error, request, reply) => {
    if (isGated(request)) markAnswer(reply);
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
    void app.register((routes, _options, done) => {
      let behind = operations;
      if (sessions !== null) {
        const gate = sessionGate(sessions);
        // Hooks of its own scope: they run before and after what each route in it asks itself.
        routes.addHook('onRequest', gate.onRequest);
        routes.addHook('preParsing', gate.preParsing);
        void routes.register(proofRoute(gate));
        behind = { ...operations, tokenOf: gate.tokenOf, isProven: gate.isProven };
      }
      void routes.register(operationRoute(behind));
      if (uploads) void routes.register(uploadRoute(behind));
      if (downloads !== null) {
        void routes.register(downloadRoute({ ...behind, directory: downloads, log }));
      }
      if (pages !== null) void routes.register(pageRoute({ ...behind, pages, log }));
      done();
    });
  }
  return app;

  /** Whether it is under the path of the interface, whichever route it finds there, or none. */
  function isGated(request: FastifyRequest): boolean {
    return sessions !== null && request.url.startsWith('/api/');
  }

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

/** The networks that a proxy of ours can be on. Nobody outside has an address of one. */
const inside = new BlockList();
for (const [network, prefix] of [
  ['127.0.0.0', 8],
  ['10.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
] as const) {
  inside.addSubnet(network, prefix);
}
inside.addAddress('::1', 'ipv6');
inside.addSubnet('fc00::', 7, 'ipv6');
/** One that is gone has no address, whatever the type says. */
const isInside = (address: string): boolean =>
  isIP(address) !== 0 && inside.check(address, isIPv6(address) ? 'ipv6' : 'ipv4');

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
