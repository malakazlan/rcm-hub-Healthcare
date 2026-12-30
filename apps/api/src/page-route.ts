import { createHash, randomUUID } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import type { Call, Result } from '@rcm/dispatcher';
import { drawnPage, keptPage, type PagePorts, type PageView } from '@rcm/file-service';
import type { Logger } from '@rcm/logger';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sentWith, told, uuidForm } from './answering.ts';
import type { Operations } from './operation-route.ts';

export interface PageOptions extends Operations {
  pages: PagePorts;
  log: Logger;
}

const uuid = uuidForm.source.slice(1, -1);
const op = 'page.image';
export const pagePath = `/api/page/:practice(^(?:firm|${uuid})$)/:page(^${uuid}$)`;

/**
 * `GET /api/page/<practice, or firm>/<page>`: the one way by which a page is seen, as a picture of our
 * own making and never as a byte of the file. `page.image` says whether and from what, with
 * its event written; the picture is drawn after it, outside of any transaction.
 */
export const pageRoute =
  ({ dispatch, tokenOf, pages, log }: PageOptions) =>
  (app: FastifyInstance, _options: unknown, done: () => void): void => {
    const { cache } = pages;
    app.decorateRequest('sessionToken', '');
    app.all<{ Params: { practice: string; page: string } }>(
      pagePath,
      {
        config: { op },
        onRequest: (request: FastifyRequest, reply, next) => {
          reply.headers({
            'cache-control': 'no-store',
            'content-security-policy': "default-src 'none'; sandbox",
            'cross-origin-resource-policy': 'same-origin',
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
        const { page } = request.params;
        const practice = request.params.practice === 'firm' ? null : request.params.practice;
        const run = (name: string, caller: Call['caller'], input: unknown): Promise<Result> =>
          dispatch({
            ...{ name, caller, input, token: request.sessionToken },
            ...{ ...sentWith(request), key: randomUUID() },
          });

        const asked = await run('page.image', 'session', { practice, page });
        const view = outputOf(asked);
        if (view === null) return told(reply, asked);
        const { cache_key, image_hash, size } = view;
        if (view.from === 'cache') {
          const file = await cached(await cache.open(cache_key), size, image_hash);
          if (file !== null)
            return ofPicture(reply, size).send(file.createReadStream({ start: 0 }));
          // Put out since it was found, or not the picture that was put in: the next call has another.
          log.warn('page.cache_differs', { op });
          await cache.drop(cache_key);
          return told(reply, { answer: 'busy' });
        }

        const [drawing, kept] = [view.drawing?.(), view.kept?.()];
        const made = drawing
          ? await drawnPage({ pages, logger: log }, drawing)
          : kept && (await keptPage(log, kept, image_hash));
        if (made === undefined) throw new Error('a page has no picture and no way to one');
        if ('answer' in made) return told(reply, made);
        const { image } = made;
        try {
          await cache.put(cache_key, image);
        } catch {
          // The error names a path. The next call draws again.
          log.warn('page.cache_full', { op });
        }
        if (drawing?.keep) {
          // It is kept from the cache: what is shown of a masked page is what is kept of it.
          const { version } = drawing.keep;
          const hash = createHash('sha256').update(image).digest('hex');
          const input = { practice, page, version, image_hash: hash };
          const keeping = await run('page.keep', 'machine', input);
          if (keeping.answer !== 'ok') return told(reply, keeping);
        }
        return ofPicture(reply, image.length).send(
          Buffer.from(image.buffer, image.byteOffset, image.length),
        );
      },
    );
    done();
  };

/** What `page.image` gave, or null when it refused. */
const outputOf = (result: Result): PageView | null =>
  result.answer === 'ok' && 'output' in result ? (result.output as PageView) : null;

/** The picture of the cache when it is as large as it was found and, of a kept one, the same. */
async function cached(
  file: FileHandle | null,
  size: number | undefined,
  imageHash: string | undefined,
): Promise<FileHandle | null> {
  if (file === null) return null;
  const isRight =
    (await file.stat()).size === size &&
    (imageHash === undefined || (await hashOf(file)) === imageHash);
  if (isRight) return file;
  await file.close();
  return null;
}

async function hashOf(file: FileHandle): Promise<string> {
  const hash = createHash('sha256');
  const pieces = file.createReadStream({ start: 0, autoClose: false });
  for await (const piece of pieces) hash.update(piece as Uint8Array);
  return hash.digest('hex');
}

const ofPicture = (reply: FastifyReply, size: number | undefined): FastifyReply =>
  reply.headers({
    'content-disposition': 'inline',
    'content-length': size,
    'content-type': 'image/png',
  });
