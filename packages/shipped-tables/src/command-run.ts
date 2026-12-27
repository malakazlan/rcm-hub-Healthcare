import { addAbortSignal, type Readable } from 'node:stream';
import { parseArgs } from 'node:util';
import {
  addressIn,
  exit,
  migrationAddress,
  runWord,
  Stopped,
  type Environment,
  type Output,
  type StepOptions,
} from '@rcm/schema';
import { readBundle } from './bundle.ts';
import { storedVersion, storedVersions, type VersionSummary } from './stored.ts';
import { loadDraft, release } from './versions.ts';

export interface Streams extends Output {
  /** Where `load` finds the bundle. */
  stdin: Readable & { isTTY?: boolean };
}

/** What the words ask for, each part held against its form. */
type Asked =
  | { word: 'load'; by: string }
  | { word: 'show'; version?: number }
  | { word: 'release'; version: number; by: string; sha256: string };

/** The most that a bundle may hold: whether a file is larger is seen in one byte more. */
const mostBytes = 3_000_000;

const usage = `usage: load --by <uuid>, with the bundle on standard input
       show [<version>]
       release <version> --by <uuid> --sha256 <64 small hex letters>
A draft is never replaced or removed: after a wrong one, load one with a higher version.
\`exists, the same content\` does not compare who prepared it: \`show\` tells.
After an end with ${String(exit.database)}, \`show\` tells what is stored.
`;

/** Used wrongly: thrown and caught in this file. What was given is not repeated. */
class Misused extends Error {}

const forms = {
  by: {
    form: /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/,
    rule: '--by is not an identifier in small letters',
  },
  sha256: { form: /^[0-9a-f]{64}$/, rule: '--sha256 is not of 64 small hex letters' },
};
type Option = keyof typeof forms;

function parsed(words: string[]) {
  try {
    const several = { type: 'string', multiple: true } as const;
    return parseArgs({
      args: words,
      options: { by: several, sha256: several },
      allowPositionals: true,
    });
  } catch {
    throw new Misused('an option is not known, or has no value');
  }
}

function askedIn(words: string[]): Asked {
  const { values, positionals } = parsed(words);
  const [word, ...rest] = positionals;
  /** The options of the word, each there once and in its form, and no other one. */
  const only = <Name extends Option>(...names: Name[]): Record<Name, string> => {
    for (const other of Object.keys(values)) {
      if (!(names as string[]).includes(other))
        throw new Misused(`--${other} is not for this word`);
    }
    const held = names.map((name) => {
      const [value, again] = values[name] ?? [];
      if (value === undefined || again !== undefined) {
        throw new Misused(`--${name} is not given once`);
      }
      if (!forms[name].form.test(value)) throw new Misused(forms[name].rule);
      return [name, value];
    });
    return Object.fromEntries(held) as Record<Name, string>;
  };
  const numbered = (given = ''): number => {
    if (/^[1-9]\d{0,6}$/.test(given) && Number(given) <= 1_000_000) return Number(given);
    throw new Misused('the version is not a whole number from 1 to 1000000');
  };
  const atMost = (count: number): void => {
    if (rest.length > count) throw new Misused('there is a word too many');
  };
  switch (word) {
    case 'load':
      atMost(0);
      return { word, ...only('by') };
    case 'show':
      atMost(1);
      only();
      return rest.length === 0 ? { word } : { word, version: numbered(rest[0]) };
    case 'release':
      atMost(1);
      return { word, version: numbered(rest[0]), ...only('by', 'sha256') };
    default:
      throw new Misused('the word is none that is known');
  }
}

/** What is on the input, up to where it is too large. The rest is not read. */
async function bytesOf(input: Readable, signal: AbortSignal): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for await (const chunk of addAbortSignal(signal, input) as AsyncIterable<Uint8Array>) {
      chunks.push(chunk);
      size += chunk.byteLength;
      if (size > mostBytes) break;
    }
  } catch {
    // When the time is over this comes too late to be told: `runWord` has said so.
    throw new Stopped(exit.database, 'the standard input could not be read');
  }
  return Buffer.concat(chunks);
}

const refused = (word: string): Stopped => new Stopped(exit.differs, word);

async function loaded(
  url: string,
  file: Uint8Array,
  by: string,
  options: StepOptions,
): Promise<string[]> {
  const read = readBundle(file);
  if (!read.ok) throw refused(`not_a_bundle ${read.place}: ${read.rule}`);
  const { table, version } = read.bundle;
  const { answer } = await loadDraft(url, file, by, options);
  if (answer === 'loaded') {
    return [`loaded ${table} version ${String(version)} sha256 ${read.sha256}`];
  }
  if (answer !== 'exists') throw refused(answer);
  // One whose connection was lost at its end asks this again: is it there, or another one?
  const stored = await storedVersion(url, version, options);
  throw refused(`exists, ${stored?.sha256 === read.sha256 ? 'the same' : 'other'} content`);
}

const told = (one: VersionSummary): string =>
  [
    `version ${String(one.version)} ${one.state} applies_from ${one.appliesFrom}`,
    one.coversFrom === null
      ? 'covers every day'
      : `covers ${one.coversFrom} to ${String(one.coversTo)}`,
    `days ${String(one.days)} prepared_by ${one.preparedBy} released_by ${one.releasedBy ?? '-'}`,
  ].join(' ');

async function shown(
  url: string,
  version: number | undefined,
  options: StepOptions,
): Promise<string[]> {
  if (version === undefined) return (await storedVersions(url, options)).map(told);
  const stored = await storedVersion(url, version, options);
  if (stored === null) throw refused('not_found');
  return [...stored.lines, `sha256 ${stored.sha256}`];
}

/**
 * Runs one word of the command that brings a shipped table into the database, and gives its
 * exit code: 0 for done, 1 for refused, 2 for used wrongly and 3 for failed. The answer goes
 * to the standard output, and why there is none to the standard error.
 */
export async function runTables(
  words: string[],
  environment: Environment,
  { stdin, ...output }: Streams,
): Promise<number> {
  let asked: Asked;
  try {
    asked = askedIn(words);
    if (asked.word === 'load' && stdin.isTTY === true) {
      throw new Misused('the bundle is a file on standard input, and not typed');
    }
  } catch (error) {
    if (!(error instanceof Misused)) throw error;
    output.stderr.write(`shipped-tables: ${error.message}\n${usage}`);
    return exit.misused;
  }

  const did = { isUnderWay: false, lines: [] as string[] };
  const work = async (
    given: Environment,
    { signal, limitMs }: { signal: AbortSignal; limitMs: number },
  ): Promise<string[]> => {
    const url = addressIn(given, migrationAddress);
    did.isUnderWay = true;
    const options = { signal, waitForRunMs: limitMs / 2 };
    if (asked.word === 'load') {
      did.lines = await loaded(url, await bytesOf(stdin, signal), asked.by, options);
    } else if (asked.word === 'show') {
      did.lines = await shown(url, asked.version, options);
    } else {
      const answer = await release(url, { ...asked, releasedBy: asked.by }, options);
      if (answer !== 'released') throw refused(answer);
      did.lines = [answer];
    }
    // Written below: `runWord` would put the word before each, and these are read as they are.
    return [];
  };
  const { word } = asked;
  const code = await runWord(
    'shipped-tables',
    new Map([[word, work]]),
    [word],
    environment,
    output,
  );
  for (const line of did.lines) output.stdout.write(`${line}\n`);
  // An address of another role, or another run in the way, is no wrong use of these words.
  return did.isUnderWay && code > exit.differs ? exit.database : code;
}
