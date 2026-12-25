import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** The folder of the product's migration files. */
export const migrationsFolder = resolve(import.meta.dirname, '../migrations');

/** A migration file, cut at its markers. What is wrong with its form is found by the rules. */
export interface Migration {
  name: string;
  /** Of the whole file as it stands; recorded when the file is applied. */
  sha256: string;
  /** The role of the header `-- owner: <role>`, or null without one. */
  owner: string | null;
  /** False when the file is marked `transaction:false`. */
  transactional: boolean;
  /** Null when the two markers are not there, once each and in order. */
  up: string | null;
  /** The line of the file at which `up` starts. */
  upLine: number;
  /** Whatever stands between the header and the first marker. */
  before: string;
  down: string;
}

export interface Exception {
  file: string;
  rule: string;
  reason: string;
}

const upMarker = /^-- migrate:up( transaction:false)?\s*$/;
const downMarker = /^-- migrate:down\s*$/;
const exceptionsFile = 'exceptions.json';

export function parseMigration(name: string, text: string): Migration {
  const lines = text.split('\n');
  const owner = /^-- owner: (\S+)\s*$/.exec(lines[0] ?? '')?.[1] ?? null;
  const ups = lines.flatMap((line, index) => (upMarker.test(line) ? [index] : []));
  const downs = lines.flatMap((line, index) => (downMarker.test(line) ? [index] : []));
  const [up = -1] = ups;
  const [down = -1] = downs;
  const hasMarkers = ups.length === 1 && downs.length === 1 && up < down;
  const firstLine = owner === null ? 0 : 1;

  return {
    name,
    sha256: createHash('sha256').update(text).digest('hex'),
    owner,
    transactional: !upMarker.exec(lines[up] ?? '')?.[1],
    up: hasMarkers ? lines.slice(up + 1, down).join('\n') : null,
    upLine: up + 2,
    before: hasMarkers ? lines.slice(firstLine, up).join('\n') : '',
    down: hasMarkers ? lines.slice(down + 1).join('\n') : '',
  };
}

/** The migration files of a folder, in the order in which they are applied. */
export const readMigrations = (folder: string): Migration[] =>
  readdirSync(folder)
    .filter((name) => name.endsWith('.sql'))
    .sort()
    .map((name) => parseMigration(name, readFileSync(join(folder, name), 'utf8')));

/** The approved exceptions to the rules; a folder without the file has none. */
export function readExceptions(folder: string): Exception[] {
  const file = join(folder, exceptionsFile);
  return existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Exception[]) : [];
}
