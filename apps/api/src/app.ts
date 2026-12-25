import { randomUUID } from 'node:crypto';
import type { Logger } from '@rcm/logger';
import fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** The name of the route in the log, as `health.read`. */
    op?: string;
  }
}

/** The interface server, not yet listening. It logs by `log` alone, never by Fastify's logger. */
export function createApp(log: Logger, build: string): FastifyInstance {
  const app = fastify({
    logger: false,
    // An identifier that the caller sends could hold anything.
    requestIdHeader: false,
    genReqId: () => randomUUID(),
    // An address that cannot be read comes here, past the hooks and the handlers below.
    frameworkErrors: (_error, request, reply) => {
      // Its type is that of a route not yet known.
      const answer = reply as FastifyReply;
      answer.code(404).send(notFound);
      logRequest(request, answer);
    },
  });

  app.addHook('onResponse', (request, reply, done) => {
    logRequest(request, reply);
    done();
  });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send(notFound));
  app.setErrorHandler((error, request, reply) => {
    const status = callersMistake(error);
    if (status !== null) return reply.code(status).send({ error: 'bad_request' });
    log.error('error.unhandled', error, { op: nameOf(request), request: request.id });
    return reply.code(500).send({ error: 'internal', reference: request.id });
  });

  app.get('/healthz', { config: { op: 'health.read' } }, () => ({ status: 'ok', build }));
  return app;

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

const nameOf = (request: FastifyRequest): string =>
  request.routeOptions.config.op ?? 'request.unmatched';

/**
 * The status of a request that Fastify itself refused, such as one with a malformed body.
 * An error of our own code is our failure, whatever status it carries.
 */
function callersMistake(error: unknown): number | null {
  const { code, statusCode } = Object(error) as { code?: unknown; statusCode?: unknown };
  const isFastifys = typeof code === 'string' && code.startsWith('FST_ERR_');
  return isFastifys && typeof statusCode === 'number' && statusCode < 500 ? statusCode : null;
}
