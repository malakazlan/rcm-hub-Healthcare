import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sentWith, told, uuidForm } from './answering.ts';
import type { Operations } from './operation-route.ts';
import { asksForSession } from './session-gate.ts';

/** 8 MiB: the largest chunk, in bytes, which is that of the operation. */
const bodyLimit = 8_388_608;
const operation = 'file.upload.chunk';
const bytesType = 'application/octet-stream';
const uuid = uuidForm.source;

/**
 * `PUT /api/upload/<practice>/<upload>/<offset>`, the way to `file.upload.chunk`, whose bytes
 * no JSON carries: the body is the bytes, and the rest is as at the route of the operations.
 */
export const uploadRoute =
  ({ dispatch, tokenOf, isProven, stillLive }: Operations) =>
  (app: FastifyInstance, _options: unknown, done: () => void): void => {
    app.addContentTypeParser<Buffer>(
      bytesType,
      { parseAs: 'buffer' },
      (_request, bytes, parsed) => {
        parsed(null, bytes);
      },
    );

    app.decorateRequest('sessionToken', '');
    // What the hook refuses is refused before its body is read, as at the other route.
    app.all<{ Params: { practice: string; upload: string; offset: string }; Body: Buffer }>(
      `/api/upload/:practice(${uuid})/:upload(${uuid})/:offset(^\\d{1,9}$)`,
      {
        bodyLimit,
        config: { op: 'upload.chunk' },
        onRequest: [
          (request: FastifyRequest, reply, next) => {
            reply.header('cache-control', 'no-store');
            request.sessionToken = tokenOf?.(request) ?? '';
            if (request.method !== 'PUT') {
              reply.code(405).header('allow', 'PUT').send({ error: 'method_not_allowed' });
            } else if (request.sessionToken === '') {
              reply.send(told(reply, { answer: 'signed_out' }));
            } else if (isProven?.(request) === false) {
              reply.send(told(reply, { answer: 'proof_stale' }));
            } else next();
          },
          asksForSession(stillLive, () => operation),
          (request: FastifyRequest, reply, next) => {
            if (request.headers['content-type'] !== bytesType) {
              reply.code(415).send({ error: 'bad_request' });
            } else if (request.headers['content-encoding'] !== undefined) {
              // Nothing here decodes: the encoded bytes would be taken for those of the file.
              reply.code(415).send({ error: 'bad_request' });
            } else next();
          },
        ],
      },
      async (request, reply) => {
        const { params, body, sessionToken: token } = request;
        const { practice, upload } = params;
        const input = {
          practice,
          upload,
          offset: Number(params.offset),
          // As the operation takes them: its client key stands for an input that is JSON.
          bytes: body.toString('base64'),
        };
        return told(
          reply,
          await dispatch({
            name: operation,
            caller: 'session',
            token,
            input,
            ...sentWith(request),
          }),
        );
      },
    );
    done();
  };
