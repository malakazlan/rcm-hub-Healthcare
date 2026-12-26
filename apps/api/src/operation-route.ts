import { isIP } from 'node:net';
import { answers } from '@rcm/contract-answers';
import type { Call, Dispatcher, Result } from '@rcm/dispatcher';
import fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';

declare module 'fastify' {
  interface FastifyRequest {
    /** The token of a call to an operation, and an empty text everywhere else. */
    sessionToken: string;
  }
}

/** What runs an operation, and what says whose call it is. */
export interface Operations {
  dispatch: Dispatcher['dispatch'];
  /** The token of the session, the one thing here that says who calls. */
  tokenOf?: ((request: FastifyRequest) => string | undefined) | undefined;
}

/** The largest body of a call, in bytes. */
const bodyLimit = 1_048_576;
const jsonType = /^application\/json(?:[ \t]*;[ \t]*charset=(?:utf-8|"utf-8"))?$/i;
/** The one form of a client key, which the dispatcher asks for. */
const keyForm = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * `POST /api/op/<name>`, the one way to an operation over HTTP. It says what the
 * dispatcher answered, in the status and the words of the list of answers, and adds
 * nothing. The parser of its bodies is for this route alone.
 */
export const operationRoute =
  ({ dispatch, tokenOf }: Operations) =>
  (app: FastifyInstance, _options: unknown, done: () => void): void => {
    const parse = app.getDefaultJsonParser('error', 'error');
    app.addContentTypeParser<Buffer>(
      'application/json',
      { parseAs: 'buffer' },
      (request, bytes, parsed) => {
        const malformed = new fastify.errorCodes.FST_ERR_CTP_INVALID_JSON_BODY();
        let text: string;
        try {
          // Fastify would put another sign in the place of what is no UTF-8.
          text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        } catch {
          parsed(malformed);
          return;
        }
        void parse(request, text, (error, body: unknown) => {
          const found = error === null ? flawOf(text) : null;
          if (found === 'name twice') parsed(malformed);
          // The input is none, which no operation takes.
          else parsed(error, found === null ? body : null);
        });
      },
    );

    app.decorateRequest('sessionToken', '');
    // Every method that Fastify knows, so that those it does not take are told so (405); any
    // other, as PROPFIND, finds no route (404). What the hook refuses is
    // refused before its body is read: nobody makes the server parse one without a session.
    app.all<{ Params: { name: string } }>(
      '/api/op/:name(^.+$)',
      {
        bodyLimit,
        config: { op: 'op.call' },
        onRequest: (request, reply, next) => {
          reply.header('cache-control', 'no-store');
          request.sessionToken = tokenOf?.(request) ?? '';
          if (request.method !== 'POST') {
            reply.code(405).header('allow', 'POST').send({ error: 'method_not_allowed' });
          } else if (request.sessionToken === '') {
            reply.send(told(reply, { answer: 'signed_out' }));
          } else if (!jsonType.test(request.headers['content-type'] ?? '')) {
            reply.code(415).send({ error: 'bad_request' });
          } else next();
        },
      },
      async (request, reply) => told(reply, await dispatch(callOf(request))),
    );
    done();
  };

function callOf(request: FastifyRequest<{ Params: { name: string } }>): Call {
  const { params, body, sessionToken: token } = request;
  // No other value is the input of an operation, not even a list, which is an object too.
  const input = typeof body === 'object' && !Array.isArray(body) ? body : null;
  return { name: params.name, caller: 'session', token, input, ...sentWith(request) };
}

/** The client key and the address of a call, each only when it has its form. */
function sentWith({ raw, ip }: FastifyRequest): Pick<Call, 'key' | 'origin'> {
  // As they were sent: Node joins two headers of one name to one text.
  const keys = raw.rawHeaders.filter(
    (_, at) => at % 2 === 1 && raw.rawHeaders[at - 1]?.toLowerCase() === 'idempotency-key',
  );
  const [key = '', ...more] = keys;
  return {
    ...(more.length === 0 && keyForm.test(key) && { key }),
    // The database takes no address with a zone, which names a port of this computer.
    ...(isIP(ip) !== 0 && !ip.includes('%') && { origin: { sourceAddress: ip } }),
  };
}

/** Sets the status and the headers of an answer, and gives its body. */
function told(reply: FastifyReply, result: Result): object {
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

/**
 * What JSON lets through and no input may hold: an object that names a field twice, of which
 * the last would count, unseen by whoever reads the first; or a text that the database would
 * refuse or not give back as it was, with U+0000 or half of a pair in it.
 */
function flawOf(json: string): 'name twice' | 'text' | null {
  const open: (Set<string> | null)[] = [];
  let last = '';
  for (const [token] of json.matchAll(/"(?:[^"\\]+|\\.)*"|[{}[\]:]/g)) {
    if (token === '{') open.push(new Set());
    else if (token === '[') open.push(null);
    else if (token === '}' || token === ']') open.pop();
    else if (token === ':') {
      // What stands before a colon is a name, which can be written in more than one way.
      const names = open.at(-1);
      if (names?.has(last)) return 'name twice';
      names?.add(last);
    } else {
      last = JSON.parse(token) as string;
      if (!last.isWellFormed() || last.includes('\0')) return 'text';
    }
  }
  return null;
}
