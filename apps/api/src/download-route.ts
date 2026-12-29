import { createHash, randomUUID } from 'node:crypto';
import { open, rm, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import type { Call, Result } from '@rcm/dispatcher';
import { FileServiceError } from '@rcm/file-service';
import type { Logger } from '@rcm/logger';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sentWith, told, uuidForm } from './answering.ts';
import type { Operations } from './operation-route.ts';

export interface DownloadOptions extends Operations {
  /** Where a file stands while it is verified: closed to others, and apart from the store. */
  directory: string;
  log: Logger;
}

/** What `file.download.take` gives of a document whose ticket it took. */
interface Taken {
  outcome: 'taken';
  part: string;
  object: string;
  name: string;
  content_type: string;
  reference: string;
  hash_short: string;
  bytes: AsyncIterable<Uint8Array>;
}

/** A refusal, which names its document and object where their bytes are not the ticket's. */
type Refused = { outcome: 'refused' } | { outcome: 'refused'; part: string; object: string };

const uuid = uuidForm.source.slice(1, -1);
const op = 'file.download';
export const downloadPath = `/api/download/:practice(^(?:firm|${uuid})$)/:ticket(^[A-Za-z0-9_-]{43}$)`;

/** The disk of the downloads failed, or is full. The cause names a path and is not kept. */
class NoRoom extends Error {}
async function onDisk<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch {
    throw new NoRoom('the directory of the downloads takes no file');
  }
}

/**
 * `GET /api/download/<practice, or firm>/<ticket>`: the one way by which a document leaves. It
 * uses the ticket up, writes the clear bytes to a file of its own, and sends them only when all
 * of them were read as they were stored and the event of the download is written.
 */
export const downloadRoute =
  ({ dispatch, tokenOf, directory, log }: DownloadOptions) =>
  (app: FastifyInstance, _options: unknown, done: () => void): void => {
    app.decorateRequest('sessionToken', '');
    app.all<{ Params: { practice: string; ticket: string } }>(
      downloadPath,
      {
        config: { op },
        onRequest: (request: FastifyRequest, reply, next) => {
          reply.headers({
            'cache-control': 'no-store',
            'content-security-policy': "default-src 'none'; sandbox",
            'referrer-policy': 'no-referrer',
            'x-content-type-options': 'nosniff',
          });
          request.sessionToken = tokenOf?.(request) ?? '';
          if (request.method !== 'GET') {
            reply.code(405).header('allow', 'GET').send({ error: 'method_not_allowed' });
          } else if (request.sessionToken === '') {
            reply.send(told(reply, { answer: 'signed_out' }));
          } else next();
        },
      },
      async (request, reply) => {
        const { ticket } = request.params;
        const practice = request.params.practice === 'firm' ? null : request.params.practice;
        /** Each call is one of its own: a ticket that comes twice is refused by its row. */
        const run = (name: string, caller: Call['caller'], input: unknown): Promise<Result> =>
          dispatch({
            ...{ name, caller, input, token: request.sessionToken },
            ...{ ...sentWith(request), key: randomUUID() },
          });

        const taking = await run('file.download.take', 'session', { practice, ticket });
        const taken = outputOf(taking);
        if (taken === null) return told(reply, taking);
        /** Nothing of changed bytes is sent, whether or not the object could be withheld. */
        const withheld = async (part: string, object: string) => {
          const asked = { practice, part, object };
          let answer = await run('file.download.withhold', 'machine', asked);
          if (answer.answer === 'busy') {
            answer = await run('file.download.withhold', 'machine', asked);
          }
          if (answer.answer !== 'ok') {
            const error = new Error('changed bytes are still in service');
            log.error('download.not_withheld', error, { op, answer: answer.answer });
          }
          return told(reply, { answer: 'not_found' });
        };
        // Used, late, of another person or of nobody: the event says which, and the answer not.
        if (taken.outcome !== 'taken') {
          if ('object' in taken) return withheld(taken.part, taken.object);
          return told(reply, { answer: 'not_found' });
        }
        const { part, object, name, content_type, reference, hash_short, bytes } = taken;

        let file: FileHandle | undefined;
        let isSent = false;
        try {
          file = await nameless(directory, ticket);
          const size = await written(file, bytes);
          const sending = { practice, part, reference, hash_short, size };
          const sent = await run('file.download.send', 'machine', sending);
          if (sent.answer !== 'ok') return told(reply, sent);
          isSent = true;
          return await sendFile(reply, file, { name, content_type, size });
        } catch (error) {
          if (error instanceof FileServiceError && error.reason === 'integrity') {
            return await withheld(part, object);
          }
          const isOfStore =
            error instanceof FileServiceError && error.reason === 'store_unavailable';
          if (!(error instanceof NoRoom) && !isOfStore) throw error;
          log.warn('download.storage_unavailable', { op });
          return told(reply, { answer: 'busy' });
        } finally {
          // What is sent is closed by its stream.
          if (!isSent) await file?.close();
        }
      },
    );
    done();
  };

/** What an operation gave, or null when it refused or ran before. */
const outputOf = (result: Result): Taken | Refused | null =>
  result.answer === 'ok' && 'output' in result ? (result.output as Taken | Refused) : null;

/**
 * A new file that loses its name at once: whatever becomes of this process, nothing of a
 * document stays behind in the directory.
 */
async function nameless(directory: string, ticket: string): Promise<FileHandle> {
  const path = join(directory, createHash('sha256').update(ticket).digest('hex'));
  const file = await onDisk(() => open(path, 'wx+', 0o600));
  try {
    await onDisk(() => rm(path));
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

/** Writes all of it, and says how much that was. The reading fails unless all of it is right. */
async function written(file: FileHandle, bytes: AsyncIterable<Uint8Array>): Promise<number> {
  let size = 0;
  for await (const piece of bytes) {
    await onDisk(() => file.writeFile(piece));
    size += piece.length;
  }
  return size;
}

const sendFile = (
  reply: FastifyReply,
  file: FileHandle,
  { name, content_type, size }: Pick<Taken, 'name' | 'content_type'> & { size: number },
): FastifyReply =>
  reply
    .headers({
      'content-disposition': `attachment; filename="${name}"`,
      'content-length': size,
      'content-type': content_type,
    })
    .send(file.createReadStream({ start: 0 }));
