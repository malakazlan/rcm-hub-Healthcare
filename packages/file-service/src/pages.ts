import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { RestrictedKind } from '@rcm/catalogue';
import { DatabaseError } from '@rcm/data';
import { RefusedWith, type HandlerContext, type RefusalAnswer } from '@rcm/dispatcher';
import type { Code, Logger } from '@rcm/logger';
import {
  Answer,
  limits as ofContract,
  names,
  pageFile,
  type PageKind,
  type PageToDraw,
} from '@rcm/page-child-contract';
import { pictureOf, type Picture, type Rectangle } from '@rcm/picture';
import type { Limits } from '@rcm/sandbox';
import { clearFiles, type ClearFiles } from './clear-files.ts';
import { encodedPage } from './encode-page.ts';
import { FileServiceError, type FileServiceReason } from './error.ts';
import { fileService, type FileService } from './file-service.ts';
import type { PagePorts, UploadPorts } from './ports.ts';
import { hasPages } from './survey-child.ts';

/** What the drawing of one page for a viewer may take. */
const drawLimits: Limits = {
  seconds: 10,
  memoryBytes: 2 * 1024 ** 3,
  outputBytes: ofContract.pageBytes,
  answerBytes: ofContract.answer,
  processes: 4,
};
/** So many pages are drawn at once in one process. Each may take the memory above. */
export const mostDrawings = 4;
let drawings = 0;

/** The directory of the clear bytes that pages are drawn from, under that of the runs. */
const ofView = 'view';

/** Removes the originals that a server left in clear when it was killed while it drew. */
export const removeLeftDrawings = (sandboxRoot: string): void => {
  rmSync(join(sandboxRoot, ofView), { recursive: true, force: true });
};

export interface OfPage {
  /** The practice of the document of the page; null for one of the firm. */
  practice: string | null;
  page: string;
}

interface Mask {
  id: string;
  whole_page: boolean;
  /** In points of the corrected picture; null for the whole of it. */
  area: Rectangle | null;
}

/** A page as the gate of its document shows it, with the masks that are in force. */
interface Row {
  practice_id: string | null;
  file_page_number: number;
  /** Before the turn. */
  width: number;
  height: number;
  turn_corrected: PageToDraw['turn'];
  tilt_corrected: string;
  drawing_version: string;
  mask_state: 'none' | 'proposed' | 'in_force';
  masked_image: string | null;
  image_hash: Uint8Array | null;
  unmasked_destroyed_at: Date | null;
  version: number;
  restricted_kind: RestrictedKind | null;
  object: string | null;
  file_kind: string | null;
  masks: Mask[];
  may_confirm: boolean;
}

/** What a page is drawn from, for the one who draws it once the transaction is over. */
export interface Drawing {
  /** The clear bytes of the document. They can be read once. */
  bytes: AsyncIterable<Uint8Array>;
  kind: PageKind;
  page: PageToDraw;
  /** Before the turn. */
  width: number;
  height: number;
  masks: readonly Mask[];
  /** The masked picture is to be kept, for this version of the page. */
  keep: { version: number } | null;
}

/** What `page.image` gives. The two functions are for the route in this process. */
export interface PageView {
  from: 'cache' | 'kept' | 'drawn';
  masked: boolean;
  /** Of what the picture is drawn: its name in the cache. */
  cache_key: string;
  /** The bytes of the picture in the cache. */
  size?: number | undefined;
  /** The SHA-256 of the image that is kept of the page, in hexadecimal letters. */
  image_hash?: string | undefined;
  kept?: (() => AsyncIterable<Uint8Array>) | undefined;
  drawing?: (() => Drawing) | undefined;
}

/** The page under the practice that its caller names. One that is hidden is not there. */
async function pageSeen(
  { practice, page }: OfPage,
  { query }: Pick<HandlerContext, 'query'>,
): Promise<Row> {
  const [row] = await query<Row>(
    `SELECT practice_id, file_page_number, width, height, turn_corrected, tilt_corrected,
            drawing_version, mask_state, masked_image, image_hash, unmasked_destroyed_at, version,
            restricted_kind, object, file_kind, masks, may_confirm
       FROM files.page_open($1)`,
    [page],
  );
  if (row?.practice_id !== practice) throw new RefusedWith('not_found');
  return row;
}

/** The event of an act on a page: one of a document of the firm is named beside what it tells. */
const eventOf = ({ practice, page }: OfPage, detail: Record<string, string | boolean | null>) =>
  practice === null
    ? { detail: { page, ...detail } }
    : { practice, record: { type: 'page', id: page }, detail };

/** Another mask, turn, tilt or version of the child makes another picture, and another key. */
const keyOf = (page: string, row: Row): string =>
  createHash('sha256')
    .update(
      JSON.stringify([
        ...[page, row.drawing_version, row.turn_corrected, row.tilt_corrected],
        row.masks.map(({ id }) => id).sort(),
      ]),
    )
    .digest('hex');

/** The answer to an object that does not give its bytes. Another error is a defect of ours. */
const ofObject: Partial<Record<FileServiceReason, RefusalAnswer>> = {
  keys_unavailable: 'busy',
  store_unavailable: 'busy',
  not_found: 'not_found',
  withheld: 'not_found',
  lost: 'not_found',
  integrity: 'conflict',
};
/** Says so in the log by this code, and gives the answer; or throws the error on. */
function answerTo(error: unknown, logger: Logger, code: Code, op: string): RefusalAnswer {
  const reason = error instanceof FileServiceError ? error.reason : null;
  const answer = reason === null ? undefined : ofObject[reason];
  if (reason === null || answer === undefined) throw error;
  if (reason === 'integrity') logger.error(code, error, { op, reason });
  else logger.warn(code, { op, reason });
  return answer;
}

/** The operations of the pictures of pages. Each runs in the transaction of its act. */
export function pageImages(ports: UploadPorts) {
  const { logger, pages } = ports;
  const files = fileService(ports);

  const opened = async (
    context: HandlerContext,
    object: string,
  ): Promise<Awaited<ReturnType<FileService['openObject']>>> => {
    try {
      return await files.openObject(context, object, { user: context.principal.accountId });
    } catch (error) {
      throw new RefusedWith(answerTo(error, logger, 'page.object_missing', 'page.image'));
    }
  };

  /** Where the picture of the page is to be had from, or a refusal. */
  async function sourceOf(
    { cache }: PagePorts,
    cache_key: string,
    row: Row,
    context: HandlerContext,
  ): Promise<Pick<PageView, 'from' | 'size' | 'kept' | 'drawing'>> {
    const refused = (code: Code): RefusedWith => {
      logger.warn(code, { op: 'page.image' });
      return new RefusedWith('conflict');
    };
    // The file that it was drawn from is gone, and with it what the masks have covered since.
    if (row.unmasked_destroyed_at !== null && row.masked_image === null) {
      throw refused('page.needs_remask');
    }
    // One that is not kept yet is drawn, so that it is.
    const isToKeep = row.mask_state === 'in_force' && row.masked_image === null;
    const size = isToKeep ? null : await cache.find(cache_key);
    if (size !== null) return { from: 'cache', size };
    if (row.masked_image !== null) {
      const bytes = await opened(context, row.masked_image);
      return { from: 'kept', kept: () => bytes };
    }
    const { file_kind: kind, object, width, height, masks, version } = row;
    if (object === null) {
      logger.warn('page.object_missing', { op: 'page.image', reason: 'not_found' });
      throw new RefusedWith('not_found');
    }
    if (kind === null || !hasPages(kind)) throw refused('page.kind_unknown');
    const bytes = await opened(context, object);
    const page: PageToDraw = {
      number: row.file_page_number,
      turn: row.turn_corrected,
      tilt: Number(row.tilt_corrected),
    };
    const keep = isToKeep ? { version } : null;
    return {
      from: 'drawn',
      drawing: () => ({ bytes, kind, page, width, height, masks, keep }),
    };
  }

  return {
    image: async (input: OfPage, context: HandlerContext): Promise<PageView> => {
      if (pages === undefined || pages === null) throw new RefusedWith('not_found');
      const { page } = input;
      const row = await pageSeen(input, context);
      if (row.mask_state === 'proposed' && !row.may_confirm) throw new RefusedWith('refused');
      // Never the bare picture of a page that says it is masked.
      if (row.mask_state === 'in_force' && row.masks.length === 0) {
        throw new Error('a page is masked and no mask of it is in force');
      }
      const cache_key = keyOf(page, row);
      const source = await sourceOf(pages, cache_key, row, context);
      const masked = row.masks.length > 0;
      const { restricted_kind } = row;
      await context.audit(eventOf(input, { masked, from: source.from, restricted_kind }));
      return {
        ...{ ...source, masked, cache_key },
        ...(row.image_hash && { image_hash: Buffer.from(row.image_hash).toString('hex') }),
      };
    },

    /**
     * Keeps the masked picture that the route has just drawn and put into the cache, as the one
     * image of the page (FR-P4-144). Nothing else puts one there under this key.
     */
    keep: async (
      { version, image_hash, ...input }: OfPage & { version: number; image_hash: string },
      context: HandlerContext,
    ): Promise<Record<string, never>> => {
      if (pages === undefined || pages === null) throw new RefusedWith('not_found');
      const { practice, page } = input;
      const row = await pageSeen(input, context);
      // Another has kept it meanwhile, or changed a mask of it: it is drawn again.
      if (row.version !== version) throw new RefusedWith('busy');
      const file = await pages.cache.open(keyOf(page, row));
      if (file === null) throw new RefusedWith('busy');
      const actor = { user: context.principal.accountId };
      let stored: Awaited<ReturnType<FileService['storeObject']>>;
      try {
        const named = { owner: { type: 'page', id: page }, practice, actor };
        stored = await files.storeObject(
          context,
          named,
          file.createReadStream({ start: 0, autoClose: false }),
        );
      } catch (error) {
        throw new RefusedWith(answerTo(error, logger, 'page.object_missing', 'page.keep'));
      } finally {
        await file.close();
      }
      try {
        const { id, contentHash } = stored;
        if (Buffer.from(contentHash).toString('hex') !== image_hash) {
          logger.warn('page.cache_differs', { op: 'page.keep' });
          throw new RefusedWith('busy');
        }
        await context.query('SELECT files.page_keep_masked($1, $2, $3, $4)', [
          ...[page, version, id, contentHash],
        ]);
      } catch (error) {
        // Its row goes with the transaction. What stays, the comparison with the rows lists.
        await ports.store.delete(stored.location).catch(() => undefined);
        const isLate = error instanceof DatabaseError && error.code === '55000';
        throw isLate ? new RefusedWith('busy') : error;
      }
      await context.audit(eventOf(input, {}));
      return {};
    },
  };
}

type Refused = Extract<Answer, { outcome: 'refused' }>;

/** The points of the one page that was asked for, or the refusal of the child. */
const readerOf =
  (number: number) =>
  async (outputDir: string): Promise<Picture | Refused> => {
    const answer = Answer.parse(JSON.parse(await readFile(join(outputDir, names.answer), 'utf8')));
    if (answer.outcome === 'refused') return answer;
    const [page, ...more] = answer.outcome === 'drawn' ? answer.pages : [];
    if (page?.number !== number || more.length > 0) throw new Error('page.other_answer');
    const path = join(outputDir, pageFile(number));
    // Looked at before it is opened: it can be a pipe, a link or longer than is told.
    const found = await lstat(path);
    if (!found.isFile() || found.size !== page.bytes) throw new Error('page.other_file');
    return pictureOf(page, await readFile(path));
  };

type Drawn = { image: Uint8Array } | { answer: RefusalAnswer };
interface DrawPorts {
  pages: PagePorts;
  logger: Logger;
}

/** Draws a page, outside of any transaction, or is busy with those that are being drawn. */
export async function drawnPage(ports: DrawPorts, drawing: Drawing): Promise<Drawn> {
  if (drawings >= mostDrawings) return { answer: 'busy' };
  drawings += 1;
  try {
    return await drawn(ports, drawing);
  } finally {
    drawings -= 1;
  }
}

/** White under its masks before anything else is made of it, as a PNG of our own making. */
async function drawn(
  { pages: { sandbox, sandboxRoot, child }, logger }: DrawPorts,
  { bytes, kind, page, width, height, masks }: Drawing,
): Promise<Drawn> {
  const op = 'page.image';
  let clear: ClearFiles | undefined;
  let picture: Picture;
  try {
    clear = await clearFiles(sandboxRoot, ofView);
    await clear.write(bytes);
    const request = { version: 1, mode: 'draw', kind, pages: [page] };
    const outcome = await sandbox.run(
      child,
      { input: { path: clear.file, request }, limits: drawLimits },
      readerOf(page.number),
    );
    if (!outcome.ok) {
      logger.warn('page.draw_failed', { op, reason: outcome.reason });
      return { answer: 'busy' };
    }
    if ('outcome' in outcome.answer) {
      logger.warn('page.draw_refused', { op, reason: outcome.answer.reason });
      return { answer: 'conflict' };
    }
    picture = outcome.answer;
  } catch (error) {
    // The disk is full or away: the error of the system names a path.
    if ((Object(error) as { syscall?: unknown }).syscall !== undefined) {
      logger.warn('page.draw_failed', { op, reason: 'storage_unavailable' });
      return { answer: 'busy' };
    }
    return { answer: answerTo(error, logger, 'page.object_missing', op) };
  } finally {
    await clear?.remove();
  }
  const isOnItsSide = page.turn === 90 || page.turn === 270;
  const [across, down] = isOnItsSide ? [height, width] : [width, height];
  if (picture.width !== across || picture.height !== down) {
    logger.warn('page.size_differs', { op });
    return { answer: 'conflict' };
  }
  const whole = { left: 0, top: 0, width: across, height: down };
  const areas = masks.map(({ area }) => area ?? whole);
  return { image: await encodedPage({ picture, masks: areas }) };
}

/** The bytes of an image that is kept, when they are those of the row (FR-P4-081). */
export async function keptPage(
  logger: Logger,
  bytes: AsyncIterable<Uint8Array>,
  imageHash: string | undefined,
): Promise<{ image: Uint8Array } | { answer: RefusalAnswer }> {
  const op = 'page.image';
  const pieces: Uint8Array[] = [];
  try {
    for await (const piece of bytes) pieces.push(piece);
  } catch (error) {
    const isChanged = error instanceof FileServiceError && error.reason === 'integrity';
    const code = isChanged ? 'page.kept_image_differs' : 'page.object_missing';
    return { answer: answerTo(error, logger, code, op) };
  }
  const image = Buffer.concat(pieces);
  if (createHash('sha256').update(image).digest('hex') === imageHash) return { image };
  // A defect to be found, which a new picture would hide.
  logger.error('page.kept_image_differs', new FileServiceError('integrity'), { op });
  return { answer: 'conflict' };
}
