import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  Answer,
  layerFile,
  LayerWords,
  limits as pageLimits,
  names,
  pageFile,
} from '@rcm/page-child-contract';
import type { LayerWord, Request } from '@rcm/page-child-contract';
import { pictureOf, type Picture } from '@rcm/picture';
import { plainSandbox, type Child, type Limits, type Outcome, type Sandbox } from '@rcm/sandbox';
import { people } from '@rcm/synthetic';

export const workerFolder = join(import.meta.dirname, '../../../workers/page-draw');

/** The child that draws pages, with the Python that `uv sync` gave it. */
export function pageDrawChild(worker = workerFolder): Child {
  const { error, stdout } = spawnSync('uv', ['python', 'find', '--directory', worker], {
    encoding: 'utf8',
  });
  const interpreter = error ? '' : stdout.trim();
  const environment = join(worker, '.venv');
  if (!interpreter.startsWith(`${environment}/`) || !existsSync(interpreter)) {
    throw new Error('the child has no Python: run `uv sync --locked` in workers/page-draw');
  }
  const code = join(worker, 'page_draw');
  return {
    program: [interpreter, '-I', '-S', '-B', code],
    // Side by side: a jail cannot mount a directory below one that it has mounted.
    code: [dirname(dirname(realpathSync(interpreter))), environment, code],
  };
}

export const runLimits: Limits = {
  seconds: 60,
  memoryBytes: 2 * 1024 ** 3,
  outputBytes: pageLimits.pageBytes,
  answerBytes: pageLimits.answer,
  // The plain shape counts every process of the user, the ones outside the run too.
  processes: 4_096,
};

export interface Asked {
  answer: Answer;
  /** The answer as the child wrote it. */
  text: string;
  /** The picture of each drawn page, in the order of the answer. */
  pictures: Picture[];
  /** The words that the file itself has for each page that has not too many, in the same order. */
  layers: LayerWord[][];
}

/** What the output directory of a run holds, when the answer and every file it names are right. */
export async function readPages(outputDir: string): Promise<Asked> {
  const text = await readFile(join(outputDir, names.answer), 'utf8');
  const answer = Answer.parse(JSON.parse(text));
  const pictures: Picture[] = [];
  for (const page of answer.outcome === 'drawn' ? answer.pages : []) {
    const path = join(outputDir, pageFile(page.number));
    // Looked at before it is opened: it can be a pipe, a link or longer than is told.
    const found = await lstat(path);
    if (!found.isFile() || found.size !== page.bytes) throw new Error('page_file');
    pictures.push(pictureOf(page, await readFile(path)));
  }
  const layers: LayerWord[][] = [];
  for (const page of answer.outcome === 'layered' ? answer.pages : []) {
    if ('outcome' in page) continue;
    const path = join(outputDir, layerFile(page.number));
    const found = await lstat(path);
    if (!found.isFile() || found.size !== page.bytes) throw new Error('layer_file');
    const { words } = LayerWords.parse(JSON.parse(await readFile(path, 'utf8')));
    if (words.length !== page.words) throw new Error('layer_file');
    layers.push(words);
  }
  return { answer, text, pictures, layers };
}

export interface Place {
  /** The directory of the runner: empty before a run and after it. */
  root: string;
  /** Everything of the test stands under this directory. */
  folder: string;
  /** The received file: its name holds the name and the number of an invented person. */
  input: string;
  ask: (bytes: Buffer, request: Request, own?: Partial<Limits>) => Promise<Outcome<Asked>>;
}

/** An invented person whose name stands in the names of the files, and in no answer. */
export const [seeded] = people(35, 1);

/** Gives work a child that draws in the plain sandbox or in a jail, and removes all it left. */
export async function withPageChild<T>(
  work: (place: Place) => Promise<T>,
  jail?: (root: string) => Sandbox,
): Promise<T> {
  const folder = mkdtempSync(join(tmpdir(), 'rcm-page-draw-'));
  try {
    const root = join(folder, 'runs');
    mkdirSync(root);
    const input = join(folder, `${seeded?.familyName ?? ''}-${seeded?.memberNumber ?? ''}.pdf`);
    const sandbox = jail?.(root) ?? plainSandbox({ root });
    const child = pageDrawChild();
    return await work({
      root,
      folder,
      input,
      ask: async (bytes, request, own = {}) => {
        writeFileSync(input, bytes);
        const limits = { ...runLimits, ...own };
        const outcome = await sandbox.run(
          child,
          { input: { path: input, request }, limits },
          readPages,
        );
        // A word of the child on its error stream could be one of the file. A jail tells there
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

/** `surveyed 1700x2200 ...`, `drawn 2`, `layered 30 over_limit`, or the refusal with its limit and its page. */
export function verdict(outcome: Outcome<Asked>): string {
  if (!outcome.ok) return `failed: ${outcome.reason}`;
  const { answer } = outcome.answer;
  if (answer.outcome === 'drawn') return `drawn ${String(answer.pages.length)}`;
  if (answer.outcome === 'surveyed') {
    const sizes = answer.pages.map(({ width, height }) => `${String(width)}x${String(height)}`);
    return `surveyed ${sizes.join(' ')}`;
  }
  if (answer.outcome === 'layered') {
    const pages = answer.pages.map((page) => ('outcome' in page ? page.outcome : page.words));
    return `layered ${pages.join(' ')}`;
  }
  const { reason, limit, page } = answer;
  return [reason, limit, page].filter((part) => part !== undefined).join(' ');
}
