import { isIP } from 'node:net';
import { answers } from '@rcm/contract-answers';
import type { Call, Result } from '@rcm/dispatcher';
import type { FastifyReply, FastifyRequest } from 'fastify';

declare module 'fastify' {
  interface FastifyRequest {
    /** The token of a call to an operation, and an empty text everywhere else. */
    sessionToken: string;
  }
}

/** The one form of a client key, which the dispatcher asks for, and of an identifier. */
export const uuidForm = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Every value of a header as it was sent: Node joins two of one name, or drops the second. */
export const sentAs = ({ raw }: FastifyRequest, name: string): string[] =>
  raw.rawHeaders.filter((_, at) => at % 2 === 1 && raw.rawHeaders[at - 1]?.toLowerCase() === name);

/** The client key and the address of a call, each only when it has its form. */
export function sentWith(request: FastifyRequest): Pick<Call, 'key' | 'origin'> {
  const { ip } = request;
  const [key = '', ...more] = sentAs(request, 'idempotency-key');
  return {
    ...(more.length === 0 && uuidForm.test(key) && { key }),
    // The database takes no address with a zone, which names a port of this computer.
    ...(isIP(ip) !== 0 && !ip.includes('%') && { origin: { sourceAddress: ip } }),
  };
}

/** Sets the status and the headers of an answer, and gives its body. */
export function told(reply: FastifyReply, result: Result): object {
  const { status, retry, words } = answers[result.answer];
  reply.code(status);
  if (retry) reply.header('retry-after', '1');
  if (result.answer !== 'ok') {
    const { answer, fields } = result;
    return { answer, words, ...(fields && { fields }) };
  }
  return 'replayed' in result
    ? { answer: 'ok', replayed: true, made: result.made }
    : { answer: 'ok', output: result.output };
}
