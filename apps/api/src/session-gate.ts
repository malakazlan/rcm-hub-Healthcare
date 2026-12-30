import { createHash, createHmac, timingSafeEqual, type KeyObject } from 'node:crypto';
import type { Registry } from '@rcm/catalogue';
import type { Resolver } from '@rcm/data';
import type { Logger } from '@rcm/logger';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sentAs, told } from './answering.ts';
import { downloadPath } from './download-route.ts';

/** What turns sessions on: our origin, as a browser writes it, and what proofs are made with. */
export interface SessionSettings {
  origin: string;
  secret: KeyObject;
}

/** How a session travels: in a cookie of this name, beside a proof that no other site can read. */
const cookieName = '__Host-sid';
/** 32 bytes in base64url: the form of a token and of a proof. */
const form = /^[A-Za-z0-9_-]{43}$/;

const proofPath = '/api/session/proof';
/**
 * The routes that ask for no proof, and no other does without: the one that gives it, and the
 * download, which a link opens. A link sends no header, and what the proof would show is shown
 * by the ticket, which another site can read no more than a proof.
 */
export const withoutProof: ReadonlySet<string> = new Set([proofPath, downloadPath]);

/** Takes the cookie away from the browser: with the answer to a sign-out that was done. */
export const clearedCookie = `${cookieName}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`;

/**
 * The origin that a text writes, as a browser would write it, or null. The signs of a host and a
 * port alone: `URL` would repair the rest, or take it for something that was not written.
 */
export function originOf(text: string): string | null {
  if (!/^https?:\/\/[a-z0-9.:[\]-]+$/i.test(text)) return null;
  return URL.canParse(text) ? new URL(text).origin : null;
}

/**
 * The token in the `Cookie` headers of a request, or null: when there is not exactly one cookie
 * of the name, or when it is not written as a browser writes it, `name=value` after `; `.
 */
export function tokenIn(headers: readonly string[]): string | null {
  const [pair = '', ...more] = headers
    .flatMap((header) => header.split(';').map((one, at) => (at > 0 ? one.replace(/^ /, '') : one)))
    .filter((one) => one.split('=', 1)[0]?.trim() === cookieName);
  // With a space beside the name the `=` comes later and is in here, where no token has one.
  const value = pair.slice(cookieName.length + 1);
  return more.length === 0 && form.test(value) ? value : null;
}

/** What every answer of the interface says when sessions are on: no other site may hold it. */
export const markAnswer = (reply: FastifyReply): void => {
  reply.header('cross-origin-resource-policy', 'same-origin').header('cache-control', 'no-store');
};

/**
 * What stands before the routes of the interface. It asks no database and keeps nothing from
 * one request to the next.
 */
export function sessionGate({ origin, secret }: SessionSettings) {
  /** Made of the token alone, so that it is tested before the database is asked anything. */
  const proofOf = (token: string): string =>
    createHmac('sha256', secret)
      .update('rcm.request-proof.v1\0')
      .update(createHash('sha256').update(token).digest())
      .digest('base64url');

  /** As the browser says it; where it does not say it, by the origin that it names instead. */
  const isFromOurPage = (request: FastifyRequest): boolean => {
    const sites = sentAs(request, 'sec-fetch-site');
    if (sites.length > 0) return sites.length === 1 && sites[0] === 'same-origin';
    const [named = '', ...more] = sentAs(request, 'origin');
    return more.length === 0 && originOf(named) === origin;
  };

  /** Whether the request has the proof of its own token. */
  const isProven = (request: FastifyRequest): boolean => {
    const [proof = '', ...more] = sentAs(request, 'x-request-proof');
    return (
      more.length === 0 &&
      form.test(proof) &&
      timingSafeEqual(Buffer.from(proof), Buffer.from(proofOf(request.sessionToken)))
    );
  };

  return {
    proofOf,
    isProven,
    tokenOf: (request: FastifyRequest): string | undefined =>
      tokenIn(sentAs(request, 'cookie')) ?? undefined,
    /** Before anything that a route asks itself. */
    onRequest: (request: FastifyRequest, reply: FastifyReply, next: () => void): void => {
      markAnswer(reply);
      if (isFromOurPage(request)) next();
      else reply.send(told(reply, { answer: 'refused' }));
    },
    /**
     * After all that a route asks before its body: one that forgot the proof does not get past
     * here. A route asks for it itself to say so before it speaks of the type of the body.
     */
    preParsing: (
      request: FastifyRequest,
      reply: FastifyReply,
      _body: unknown,
      next: () => void,
    ): void => {
      if (withoutProof.has(request.routeOptions.url ?? '') || isProven(request)) next();
      else reply.send(told(reply, { answer: 'proof_stale' }));
    },
  };
}
export type SessionGate = ReturnType<typeof sessionGate>;

/** Whether the session of a token is live, asked for a call of this operation. */
export type StillLive = (
  token: string,
  operation: string,
) => Promise<'live' | 'signed_out' | 'busy'>;

/**
 * Asks the database, which keeps the time of the last input. Whether a call is one the entry of
 * its operation says, and never the caller; a name that no operation has is none.
 */
export const stillLive =
  ({ resolve }: Pick<Resolver, 'resolve'>, registry: Registry, log: Logger): StillLive =>
  async (token, operation) => {
    try {
      const found = await resolve(token, registry.find(operation)?.activity ?? false);
      return found === null ? 'signed_out' : 'live';
    } catch (error) {
      // Nobody is let in unasked, and nobody is told to sign in again for a fault of ours.
      log.error('operation.failed', error, { op: 'session.resolve', answer: 'busy' });
      return 'busy';
    }
  };

/**
 * The hook of a route that takes a body: after the gate and before that body is read. What runs
 * asks the opener again, so nothing of this answer is kept. Without a question it lets all pass.
 */
export const asksForSession =
  (look: StillLive | undefined, operationOf: (request: FastifyRequest) => string) =>
  async (request: FastifyRequest, reply: FastifyReply): Promise<unknown> => {
    const said = (await look?.(request.sessionToken, operationOf(request))) ?? 'live';
    return said === 'live' ? undefined : reply.send(told(reply, { answer: said }));
  };

/** `GET /api/session/proof`: the proof of the session of the cookie, for a page of our own. */
export const proofRoute =
  ({ tokenOf, proofOf }: SessionGate) =>
  (app: FastifyInstance, _options: unknown, done: () => void): void => {
    app.all(proofPath, {
      config: { op: 'session.proof' },
      onRequest: (request, reply) => {
        const token = tokenOf(request);
        if (request.method !== 'GET') {
          reply.code(405).header('allow', 'GET').send({ error: 'method_not_allowed' });
        } else if (token === undefined) {
          reply.send(told(reply, { answer: 'signed_out' }));
        } else reply.send({ proof: proofOf(token) });
      },
      handler: () => undefined,
    });
    done();
  };
