import { chmod, lstat, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import {
  Answer,
  layerFile,
  LayerWords,
  limits,
  names,
  pageFile,
  type LayerWord,
  type PageKind,
  type PageToDraw,
} from '@rcm/page-child-contract';
import type { Child, Limits, Outcome, Sandbox } from '@rcm/sandbox';

export interface DrawPorts {
  /** The sandbox of a child that is written in Python. */
  pythonSandbox: Sandbox;
  /** The program of the child that draws pages. */
  pageDrawChild: Child;
  pageDrawLimits: Limits;
  pageLayerLimits: Limits;
}

/** What the drawing of one group of pages may take. */
export const pageDrawLimits: Limits = {
  seconds: 60,
  memoryBytes: 2 * 1024 ** 3,
  outputBytes: limits.pageBytes,
  answerBytes: limits.answer,
  processes: 4,
};

/** What it may take to tell the words that the file itself has for one group of pages. */
export const pageLayerLimits: Limits = {
  seconds: 60,
  memoryBytes: 1024 ** 3,
  outputBytes: limits.drawPages * limits.layerBytes,
  answerBytes: limits.answer,
  processes: 4,
};

type Drawn = Extract<Answer, { outcome: 'drawn' }>;
type Refused = Extract<Answer, { outcome: 'refused' }>;

/** Where the points of a drawn page are among the clear files. */
export const drawnFile = (folder: string, number: number): string =>
  join(folder, `${String(number)}.raw`);

/** Draws these pages of the file at this path. Their points are in `folder` after it. */
export const runDraw = (
  { pythonSandbox, pageDrawChild, pageDrawLimits: own }: DrawPorts,
  path: string,
  kind: PageKind,
  pages: readonly PageToDraw[],
  folder: string,
): Promise<Outcome<Drawn | Refused>> =>
  pythonSandbox.run(
    pageDrawChild,
    { input: { path, request: { version: 1, mode: 'draw', kind, pages } }, limits: own },
    async (outputDir) => {
      const answer = Answer.parse(
        JSON.parse(await readFile(join(outputDir, names.answer), 'utf8')),
      );
      if (answer.outcome === 'refused') return answer;
      if (
        answer.outcome !== 'drawn' ||
        answer.pages.length !== pages.length ||
        !answer.pages.every(({ number }, at) => number === pages[at]?.number)
      ) {
        throw new Error('file.draw.other_answer');
      }
      for (const { number, bytes } of answer.pages) {
        const from = join(outputDir, pageFile(number));
        // A child can leave a link or a pipe under the name.
        const found = await lstat(from);
        if (!found.isFile() || found.size !== bytes) throw new Error('file.draw.page_not_there');
        await rename(from, drawnFile(folder, number));
        await chmod(drawnFile(folder, number), 0o600);
      }
      return answer;
    },
  );

/** A page as it was drawn: its words lie on that picture. */
export interface PageDrawn extends PageToDraw {
  width: number;
  height: number;
}
/** By the number of the page. Null for one with more words than a page may have. */
type Layers = Map<number, LayerWord[] | null>;

/** The words that a PDF at this path has for these pages beside their pictures. */
export const runLayer = (
  { pythonSandbox, pageDrawChild, pageLayerLimits: own }: DrawPorts,
  path: string,
  drawn: readonly PageDrawn[],
): Promise<Outcome<{ outcome: 'layered'; pages: Layers } | Refused>> => {
  const pages = drawn.map(({ number, turn, tilt }) => ({ number, turn, tilt }));
  return pythonSandbox.run(
    pageDrawChild,
    { input: { path, request: { version: 1, mode: 'layer', kind: 'pdf', pages } }, limits: own },
    async (outputDir) => {
      const answer = Answer.parse(
        JSON.parse(await readFile(join(outputDir, names.answer), 'utf8')),
      );
      if (answer.outcome === 'refused') return answer;
      if (answer.outcome !== 'layered' || answer.pages.length !== drawn.length) {
        throw new Error('file.layer.other_answer');
      }
      const layers: Layers = new Map();
      for (const [at, page] of drawn.entries()) {
        const told = answer.pages[at];
        if (told?.number !== page.number) throw new Error('file.layer.other_answer');
        layers.set(page.number, 'bytes' in told ? await wordsAt(outputDir, page, told) : null);
      }
      return { outcome: 'layered', pages: layers };
    },
  );
};

async function wordsAt(
  outputDir: string,
  { number, width, height }: PageDrawn,
  told: { words: number; bytes: number },
): Promise<LayerWord[]> {
  const path = join(outputDir, layerFile(number));
  const found = await lstat(path);
  if (!found.isFile() || found.size !== told.bytes) throw new Error('file.layer.page_not_there');
  const { words } = LayerWords.parse(JSON.parse(await readFile(path, 'utf8')));
  const areWithin = words.every(
    ({ box }) => box.left + box.width <= width && box.top + box.height <= height,
  );
  if (words.length !== told.words || !areWithin) throw new Error('file.layer.other_words');
  return words;
}
