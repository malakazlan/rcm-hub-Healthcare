import { chmod, lstat, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import {
  Answer,
  limits,
  names,
  pageFile,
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
}

/** What the drawing of one group of pages may take. */
export const pageDrawLimits: Limits = {
  seconds: 60,
  memoryBytes: 2 * 1024 ** 3,
  outputBytes: limits.pageBytes,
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
