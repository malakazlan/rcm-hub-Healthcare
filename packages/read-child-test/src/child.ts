import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Answer, limits as readLimits, names, Words } from '@rcm/read-child-contract';
import type { Rectangle, Request } from '@rcm/read-child-contract';
import { plainSandbox, type Child, type Limits, type Outcome, type Sandbox } from '@rcm/sandbox';
import type { Page } from './pictures.ts';

export const workerFolder = join(import.meta.dirname, '../../../workers/page-read');

/** The child that reads a picture, with the Python that `uv sync` gave it. */
export function readChild(code = join(workerFolder, 'page_read')): Child {
  const { error, stdout } = spawnSync('uv', ['python', 'find', '--directory', workerFolder], {
    encoding: 'utf8',
  });
  const interpreter = error ? '' : stdout.trim();
  const environment = join(workerFolder, '.venv');
  if (!interpreter.startsWith(`${environment}/`) || !existsSync(interpreter)) {
    throw new Error('the child has no Python: run `uv sync --locked` in workers/page-read');
  }
  return {
    program: [interpreter, '-I', '-S', '-B', code],
    // Side by side: a jail cannot mount a directory below one that it has mounted.
    code: [
      dirname(dirname(realpathSync(interpreter))),
      environment,
      code,
      join(dirname(code), 'models'),
    ],
  };
}

export const runLimits: Limits = {
  seconds: 60,
  memoryBytes: 1.5 * 1024 ** 3,
  outputBytes: readLimits.wordsBytes,
  answerBytes: readLimits.answer,
  // The plain shape counts every process of the user, the ones outside the run too.
  processes: 4_096,
};

export interface Asked {
  answer: Answer;
  /** The answer as the child wrote it. */
  text: string;
  /** What the words file holds, and its text: a page without words or ink has none. */
  words?: Words;
  wordsText?: string;
  /** The names of all that the child wrote. */
  files: string[];
}

const liesIn = ({ width, height }: { width: number; height: number }, box: Rectangle): boolean =>
  box.left + box.width <= width && box.top + box.height <= height;

/** What the output directory of a run holds, when all of it is right for this picture. */
export async function readRun(
  outputDir: string,
  picture: { width: number; height: number },
): Promise<Asked> {
  const text = await readFile(join(outputDir, names.answer), 'utf8');
  const answer = Answer.parse(JSON.parse(text));
  const files = readdirSync(outputDir).sort();
  const areas = answer.outcome === 'proposed' ? answer.proposals.map(({ area }) => area) : [];
  if (!areas.every((area) => liesIn(picture, area))) throw new Error('area');

  const count = answer.outcome === 'read' ? answer.words : 0;
  // A page that shows a cheque or a card has no words, and no file of them either.
  if (!files.includes(names.words)) {
    if (count > 0) throw new Error('words_file');
    return { answer, text, files };
  }
  if (answer.outcome !== 'read') throw new Error('words_file');

  const path = join(outputDir, names.words);
  // Looked at before it is opened: it can be a pipe, a link or longer than is told.
  const found = await lstat(path);
  if (!found.isFile() || found.size > readLimits.wordsBytes) throw new Error('words_file');
  const wordsText = await readFile(path, 'utf8');
  const words = Words.parse(JSON.parse(wordsText));
  if (words.words.length !== count) throw new Error('words');
  if (count === 0 && words.notRead.length === 0) throw new Error('words_file');
  const boxes = [...words.words.map(({ box }) => box), ...words.notRead];
  if (!boxes.every((box) => liesIn(picture, box))) throw new Error('box');
  return { answer, text, words, wordsText, files };
}

export type Mode = 'orient' | 'read' | 'undetected';

/** The request for a picture: `undetected` reads without a look for cheques and cards. */
export function requestFor({ width, height }: Page, mode: Mode = 'read', dpi = 200): Request {
  const picture = { width, height, channels: 3 as const, dpi };
  return mode === 'orient'
    ? { version: 1, mode, picture }
    : { version: 1, mode: 'read', picture, detect: mode === 'read' };
}

export interface Place {
  /** The directory of the runner: empty before a run and after it. */
  root: string;
  /** Everything of the test stands under this directory. */
  folder: string;
  input: string;
  sandbox: Sandbox;
  ask: (page: Page, mode?: Mode, own?: Partial<Limits>, dpi?: number) => Promise<Outcome<Asked>>;
}

/** Gives work a child that reads in the plain sandbox or in a jail, and removes all it left. */
export async function withReadChild<T>(
  work: (place: Place) => Promise<T>,
  { jail, child = readChild() }: { jail?: (root: string) => Sandbox; child?: Child } = {},
): Promise<T> {
  const folder = mkdtempSync(join(tmpdir(), 'rcm-page-read-'));
  try {
    const root = join(folder, 'runs');
    mkdirSync(root);
    const input = join(folder, 'picture.raw');
    const sandbox = jail?.(root) ?? plainSandbox({ root });
    return await work({
      root,
      folder,
      input,
      sandbox,
      ask: async (page, mode, own = {}, dpi) => {
        writeFileSync(input, page.points);
        const outcome = await sandbox.run(
          child,
          {
            input: { path: input, request: requestFor(page, mode, dpi) },
            limits: { ...runLimits, ...own },
          },
          (outputDir) => readRun(outputDir, page),
        );
        // A word of the child on its error stream could be one of the page. A jail tells there
        // of its own work.
        if (!jail && !outcome.ok && outcome.errorBytes !== undefined)
          throw new Error('the child spoke');
        return outcome;
      },
    });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/**
 * A copy of the child whose engine is another one: `engine` is the text of a module that is
 * given the true engine as `true_engine`. Its folder is removed with the one it stands in.
 */
export function childWith(folder: string, engine: string): Child {
  const own = join(folder, 'other');
  rmSync(own, { recursive: true, force: true });
  for (const name of ['page_read', 'models']) {
    cpSync(join(workerFolder, name), join(own, name), { recursive: true });
  }
  const code = join(own, 'page_read');
  cpSync(join(code, 'engine.py'), join(code, 'true_engine.py'));
  writeFileSync(join(code, 'engine.py'), `from true_engine import *\n${engine}`);
  return readChild(code);
}

/** `read 40`, `oriented 90`, `unoriented`, `proposed card cheque`, or why there is no answer. */
export function verdict(outcome: Outcome<Asked>): string {
  if (!outcome.ok) return `failed: ${outcome.reason}`;
  const { answer } = outcome.answer;
  if (answer.outcome === 'read') return `read ${String(answer.words)}`;
  if (answer.outcome === 'oriented') return `oriented ${String(answer.turn)}`;
  if (answer.outcome === 'unoriented') return answer.outcome;
  if (answer.outcome === 'refused') return answer.reason;
  return `proposed ${answer.proposals.map(({ kind }) => kind).join(' ')}`;
}

/** The answer of a run that ended well. */
export function answered(outcome: Outcome<Asked>): Asked {
  if (!outcome.ok) throw new Error(verdict(outcome));
  return outcome.answer;
}
