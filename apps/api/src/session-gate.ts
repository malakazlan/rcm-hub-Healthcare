import { createHash, createHmac, timingSafeEqual, type KeyObject } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sentAs, told } from './answering.ts';

/** What turns sessions on: our origin, as a browser writes it, and what proofs are made with. */
export interface SessionSettings {
  origin: string;
  secret: KeyObject;
}

/** How a session travels: in a cookie of this name, beside a proof that no other site can read. */
const cookieName = '__Host-sid';
/** 32 bytes in base64url: the form of a token and of a proof. */
const form = /^[A-Za-z0-9_-]{43}$/;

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

  return {
    proofOf,
    tokenOf: (request: FastifyRequest): string | undefined =>
      tokenIn(sentAs(request, 'cookie')) ?? undefined,
    /** Whether the request has the proof of its own token. */
    isProven: (request: FastifyRequest): boolean => {
      const [proof = '', ...more] = sentAs(request, 'x-request-proof');
      return (
        more.length === 0 &&
        form.test(proof) &&
        timingSafeEqual(Buffer.from(proof), Buffer.from(proofOf(request.sessionToken)))
      );
    },
    /** Before anything that a route asks itself. */
    onRequest: (request: FastifyRequest, reply: FastifyReply, next: () => void): void => {
      markAnswer(reply);
      if (isFromOurPage(request)) next();
      else reply.send(told(reply, { answer: 'refused' }));
    },
  };
}
export type SessionGate = ReturnType<typeof sessionGate>;

/** `GET /api/session/proof`: the proof of the session of the cookie, for a page of our own. */
export const proofRoute =
  ({ tokenOf, proofOf }: SessionGate) =>
  (app: FastifyInstance, _options: unknown, done: () => void): void => {
    app.all('/api/session/proof', {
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
