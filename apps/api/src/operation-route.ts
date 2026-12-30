import type { Call, Dispatcher } from '@rcm/dispatcher';
import fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { sentWith, told } from './answering.ts';
import { asksForSession, clearedCookie, type StillLive } from './session-gate.ts';

/** What runs an operation, and what says whose call it is. */
export interface Operations {
  dispatch: Dispatcher['dispatch'];
  /** The token of the session, the one thing here that says who calls. */
  tokenOf?: ((request: FastifyRequest) => string | undefined) | undefined;
  /** Whether it has the proof of its token. Without this none is asked for, as in the tests. */
  isProven?: (request: FastifyRequest) => boolean;
  /** What says before the body of a call is read whether its session is live. */
  stillLive?: StillLive;
}

/** The largest body of a call, in bytes. */
const bodyLimit = 1_048_576;
const jsonType = /^application\/json(?:[ \t]*;[ \t]*charset=(?:utf-8|"utf-8"))?$/i;

/**
 * `POST /api/op/<name>`, the one way to an operation over HTTP but for the bytes of an
 * upload, which `upload-route.ts` takes. It says what the dispatcher answered, in the status
 * and the words of the list of answers, and adds nothing. The parser of its bodies is for
 * this route alone.
 */
export const operationRoute =
  ({ dispatch, tokenOf, isProven, stillLive }: Operations) =>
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
    // other, as PROPFIND, finds no route (404). What the hook refuses is refused before its
    // body is read: nobody makes the server parse one without a token.
    app.all<{ Params: { name: string } }>(
      '/api/op/:name(^.+$)',
      {
        bodyLimit,
        config: { op: 'op.call' },
        onRequest: [
          (request, reply, next) => {
            reply.header('cache-control', 'no-store');
            request.sessionToken = tokenOf?.(request) ?? '';
            if (request.method !== 'POST') {
              reply.code(405).header('allow', 'POST').send({ error: 'method_not_allowed' });
            } else if (request.sessionToken === '') {
              reply.send(told(reply, { answer: 'signed_out' }));
            } else if (isProven?.(request) === false) {
              reply.send(told(reply, { answer: 'proof_stale' }));
            } else next();
          },
          asksForSession(stillLive, ({ params }) => (params as { name: string }).name),
          (request, reply, next) => {
            if (jsonType.test(request.headers['content-type'] ?? '')) next();
            else reply.code(415).send({ error: 'bad_request' });
          },
        ],
      },
      async (request, reply) => {
        const result = await dispatch(callOf(request));
        if (request.params.name === 'session.sign_out' && result.answer === 'ok') {
          reply.header('set-cookie', clearedCookie);
        }
        return told(reply, result);
      },
    );
    done();
  };

function callOf(request: FastifyRequest<{ Params: { name: string } }>): Call {
  const { params, body: input, sessionToken: token } = request;
  return { name: params.name, caller: 'session', token, input, ...sentWith(request) };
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
