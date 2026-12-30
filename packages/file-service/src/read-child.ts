import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { limits as ofPages } from '@rcm/page-child-contract';
import {
  Answer,
  limits,
  names,
  Words,
  type Rectangle,
  type Request,
} from '@rcm/read-child-contract';
import type { Child, Limits, Outcome, Sandbox } from '@rcm/sandbox';

export interface ReadChildPorts {
  /** The sandbox of a child that is written in Python. */
  pythonSandbox: Sandbox;
  /** The program of the child that reads a picture. */
  readChild: Child;
  pageReadLimits: Limits;
}

/** What the reading of one picture may take. */
export const pageReadLimits: Limits = {
  seconds: 60,
  memoryBytes: 1.5 * 1024 ** 3,
  outputBytes: limits.wordsBytes,
  answerBytes: limits.answer,
  processes: 4,
};

type Of<Outcomes extends Answer['outcome']> = Extract<Answer, { outcome: Outcomes }>;
export type Refused = Of<'refused'>;
export type Oriented = Of<'oriented' | 'unoriented'>;
export type Found = Of<'proposed'> | (Omit<Of<'read'>, 'words'> & Pick<Words, 'words' | 'notRead'>);

interface PictureFile {
  path: string;
  width: number;
  height: number;
}

/** Asks the child how far a picture is to be turned to stand upright. */
export const runOrient = (
  ports: ReadChildPorts,
  picture: PictureFile,
): Promise<Outcome<Oriented | Refused>> =>
  run(ports, picture, 'orient', (answer) => {
    if (answer.outcome === 'read' || answer.outcome === 'proposed') return null;
    return answer;
  });

/** Asks the child for the words of a picture, or where it shows a cheque or a card. */
export const runRead = (
  ports: ReadChildPorts,
  picture: PictureFile,
): Promise<Outcome<Found | Refused>> =>
  run(ports, picture, 'read', async (answer, outputDir) => {
    const isWithin = ({ left, top, width, height }: Rectangle): boolean =>
      left + width <= picture.width && top + height <= picture.height;
    switch (answer.outcome) {
      case 'refused':
        return answer;
      case 'proposed':
        return answer.proposals.every(({ area }) => isWithin(area)) ? answer : null;
      case 'read': {
        const { words, notRead } = await wordsIn(outputDir);
        const boxes = [...words.map(({ box }) => box), ...notRead];
        if (words.length !== answer.words || !boxes.every(isWithin)) return null;
        return { ...answer, words, notRead };
      }
      default:
        return null;
    }
  });

/** Runs the child over one picture. An answer that `taken` gives back as null is none. */
function run<T>(
  { pythonSandbox, readChild, pageReadLimits: own }: ReadChildPorts,
  { path, width, height }: PictureFile,
  mode: Request['mode'],
  taken: (answer: Answer, outputDir: string) => T | null | Promise<T | null>,
): Promise<Outcome<T>> {
  const picture = { width, height, channels: 3, dpi: ofPages.dpi };
  const request = { version: 1, mode, picture, ...(mode === 'read' && { detect: true }) };
  return pythonSandbox.run(
    readChild,
    { input: { path, request }, limits: own },
    async (outputDir) => {
      const answer = Answer.parse(
        JSON.parse(await readFile(join(outputDir, names.answer), 'utf8')),
      );
      const known = await taken(answer, outputDir);
      if (known === null) throw new Error('file.read.other_answer');
      return known;
    },
  );
}

/** The words file. A page without words and without ink has none. */
async function wordsIn(outputDir: string): Promise<Pick<Words, 'words' | 'notRead'>> {
  // A child can leave a link or a pipe under the name, or more than it may.
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const file = await open(join(outputDir, names.words), flags).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  });
  if (file === null) return { words: [], notRead: [] };
  try {
    const found = await file.stat();
    if (!found.isFile() || found.size > limits.wordsBytes) throw new Error('file.read.words_file');
    return Words.parse(JSON.parse(await file.readFile('utf8')));
  } finally {
    await file.close();
  }
}
