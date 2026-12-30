import { randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Code, Logger } from '@rcm/logger';
import { limits as ofDrawing, type PageKind } from '@rcm/page-child-contract';
import {
  blanked,
  movedByTurn,
  pictureOf,
  rawPictureHash,
  reduced,
  type Picture,
  type Rectangle,
} from '@rcm/picture';
import type { Proposal, Word } from '@rcm/read-child-contract';
import type { Outcome } from '@rcm/sandbox';
import type { ClearFiles } from './clear-files.ts';
import { drawnFile, runDraw, type DrawPorts } from './draw-child.ts';
import { sealToStore, type FileServicePorts, type Sealed } from './file-service.ts';
import type { Why } from './keys.ts';
import { runOrient, runRead, type ReadChildPorts } from './read-child.ts';
import { underLease, type Halves } from './step-halves.ts';

type Turn = 0 | 90 | 180 | 270;

/** A page as `files.read_begin` tells of it. */
export interface PageRow {
  id: string;
  /** Its place in the file, from 1. */
  number: number;
  /** The size that it was surveyed at, before any turn of ours. */
  width: number;
  height: number;
  turn: Turn;
  tilt: number;
  mask_state: string;
  version: number;
  /** Whether a version of the text has it already. */
  has_text: boolean;
  /** What is masked of it, in the picture as it lies after its turn. */
  masks: (Rectangle | 'whole')[];
}

/** The words of one page: a sealed object, and what the row beside it says. */
export interface TextOfPage {
  id: string;
  object: Sealed;
  rawPictureHash: Uint8Array;
  notRead: Rectangle[];
  /** Null for a page of ink without a word. */
  confidence: number | null;
  words: number;
}
export interface PageRead {
  page: PageRow;
  turn: Turn;
  drawingVersion: string;
  outcome: 'read' | 'blank' | 'proposed';
  text: TextOfPage | null;
  proposals: Proposal[];
}

export interface ReadingPorts extends FileServicePorts, DrawPorts, ReadChildPorts {
  /** The version of the child that reads, as this release has it. */
  readerVersion: string;
  logger: Logger;
}

/** One document on its way through the children. */
export interface Reading {
  ports: ReadingPorts;
  halves: Halves;
  files: ClearFiles;
  kind: PageKind;
  owner: { firm: string; practice: string; actor: Why['actor'] };
  /** Takes note of an object at once: when the reading fails later it is one to discard. */
  onSealed: (object: Sealed) => void;
}

/** A child of ours did not do its work, which says nothing of the document. */
export class ReadingFailed extends Error {
  readonly code: Code;
  readonly reason: string;
  constructor(code: Code, reason: string) {
    super(code);
    this.code = code;
    this.reason = reason;
  }
}

/** From this confidence of the engine on a page is turned as it says. */
const sureOfTurn = 5;
/** A word that was read with less than this is marked as doubtful. */
const leastSure = 0.6;
/** A page with less ink than this, and without a word, is blank. */
const leastInk = 0.001;

/** What the reading found of every page that is to be read, in their order. */
export async function readPages(work: Reading, pages: readonly PageRow[]): Promise<PageRead[]> {
  const read: PageRead[] = [];
  for (const group of groupsOf(pages)) {
    const drawingVersion = await draw(work, group);
    for (const page of group) read.push(await readPage(work, page, drawingVersion));
  }
  return read;
}

/** The pages in their order, as many together as the child draws at once. */
function groupsOf(pages: readonly PageRow[]): PageRow[][] {
  const groups: PageRow[][] = [];
  let points = 0;
  for (const page of pages) {
    const own = page.width * page.height;
    const group = groups.at(-1);
    if (
      group === undefined ||
      group.length === ofDrawing.drawPages ||
      points + own > ofDrawing.drawMegapixels * 1_000_000
    ) {
      groups.push([page]);
      points = own;
    } else {
      group.push(page);
      points += own;
    }
  }
  return groups;
}

/** Draws these pages into the directory of the run, and says with which version. */
async function draw(work: Reading, pages: readonly PageRow[]): Promise<string> {
  const { ports, files, kind } = work;
  const folder = await files.folder('pages');
  const asked = pages.map(({ number, turn, tilt }) => ({ number, turn, tilt }));
  const answer = answerOf(
    await underLease(work, () => runDraw(ports, files.file, kind, asked, folder)),
  );
  const isAsKnown = pages.every(({ width, height, turn }, at) => {
    const page = answer.pages[at];
    const [across, down] = isOnItsSide(turn) ? [height, width] : [width, height];
    return page?.width === across && page.height === down;
  });
  if (!isAsKnown) throw new ReadingFailed('page.size_differs', 'other_size');
  return answer.drawingVersion;
}

const isOnItsSide = (turn: Turn): boolean => turn === 90 || turn === 270;

/** The answer of a child that did its work. */
function answerOf<T extends { outcome: string; reason?: string }>(
  run: Outcome<T>,
): Exclude<T, { outcome: 'refused' }> {
  if (!run.ok) throw new ReadingFailed('file.read.failed', run.reason);
  const { answer } = run;
  if (answer.outcome === 'refused') {
    throw new ReadingFailed('file.read.failed', answer.reason ?? 'refused');
  }
  return answer as Exclude<T, { outcome: 'refused' }>;
}

/** Reads one page that is drawn. Nobody sees a point of it that is masked, the child neither. */
async function readPage(work: Reading, page: PageRow, drawnBy: string): Promise<PageRead> {
  const { files, ports } = work;
  const [pages, pictures] = [await files.folder('pages'), await files.folder('pic')];
  const drawn = drawnFile(pages, page.number);
  const path = join(pictures, `${String(page.number)}.raw`);
  let [turn, drawingVersion] = [page.turn, drawnBy];
  let picture = await maskedPicture(page, turn, page.masks, drawn);
  await writePicture(path, picture);

  if (turn === 0 && !page.has_text) {
    const { width, height } = picture;
    const found = answerOf(await underLease(work, () => runOrient(ports, { path, width, height })));
    checkReader(ports, found.readerVersion);
    if (found.outcome === 'oriented' && found.turn !== 0 && found.confidence >= sureOfTurn) {
      ({ turn } = found);
      drawingVersion = await draw(work, [{ ...page, turn }]);
      // They were marked on the page as it lay before.
      const moved = page.masks.map((mask) =>
        mask === 'whole' ? mask : movedByTurn(mask, found.turn, width, height),
      );
      picture = await maskedPicture(page, turn, moved, drawn);
      await writePicture(path, picture);
    }
  }

  const { width, height } = picture;
  const found = answerOf(await underLease(work, () => runRead(ports, { path, width, height })));
  checkReader(ports, found.readerVersion);
  await rm(drawn);
  await rm(path);

  const read = { page, turn, drawingVersion, text: null, proposals: [] };
  if (found.outcome === 'proposed') {
    return { ...read, outcome: 'proposed', proposals: found.proposals };
  }
  if (found.words.length === 0 && found.inkShare < leastInk) return { ...read, outcome: 'blank' };
  const object = await underLease(work, async () => {
    const sealed = await sealToStore(ports, work.owner, textOf(found.words));
    work.onSealed(sealed);
    return sealed;
  });
  const text: TextOfPage = {
    ...{ id: randomUUID(), object, notRead: found.notRead, words: found.words.length },
    rawPictureHash: rawPictureHash(reduced(picture)),
    confidence: confidenceOf(found.words),
  };
  return { ...read, outcome: 'read', text };
}

/** The drawn page, white where it is masked. */
async function maskedPicture(
  { width, height }: PageRow,
  turn: Turn,
  masks: PageRow['masks'],
  drawn: string,
): Promise<Picture> {
  const size = isOnItsSide(turn) ? { width: height, height: width } : { width, height };
  const whole = { left: 0, top: 0, ...size };
  return blanked(
    pictureOf({ ...size, channels: 3 }, await readFile(drawn)),
    masks.map((mask) => (mask === 'whole' ? whole : mask)),
  );
}

const writePicture = (path: string, { points }: Picture): Promise<void> =>
  writeFile(path, points, { mode: 0o600 });

/** Another version of the child, of its engine or of a model can read other words. */
function checkReader({ readerVersion }: ReadingPorts, answered: string): void {
  if (answered !== readerVersion) throw new ReadingFailed('file.read.reader_version', 'other');
}

/** The words as they are kept: JSON in one form, whatever form the child gave it. */
async function* textOf(words: readonly Word[]): AsyncGenerator<Uint8Array> {
  const kept = words.map(({ number, text, box, confidence, line }) => ({
    ...{ number, text },
    box: { left: box.left, top: box.top, width: box.width, height: box.height },
    confidence,
    line: { block: line.block, paragraph: line.paragraph, line: line.line },
    doubtful: confidence < leastSure,
  }));
  yield await Promise.resolve(Buffer.from(JSON.stringify(kept)));
}

/** The mean of the words by their length, with three decimals. */
function confidenceOf(words: readonly Word[]): number | null {
  if (words.length === 0) return null;
  let [letters, sum] = [0, 0];
  for (const { text, confidence } of words) {
    const length = Array.from(text).length;
    letters += length;
    // In thousandths, which are whole: no sum of them is rounded.
    sum += length * Math.round(confidence * 1_000);
  }
  return Math.round(sum / letters) / 1_000;
}
