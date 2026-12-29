import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { names } from '@rcm/file-child-contract';
import type { Child, Limits } from '../src/index.ts';

export interface Place {
  /** The directory of the runner: empty before a run and after it. */
  root: string;
  input: string;
  /** A child whose program is this text. It gets `input` and `output`, its two directories. */
  child: (text: string) => Child;
}

/** What each child of the tests begins with. */
const head = `
import { closeSync, existsSync, openSync, readFileSync, readdirSync, readlinkSync,
  writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { connect } from 'node:net';
const [input, output] = process.argv.slice(2);
const answer = (value) => writeFileSync(output + '/${names.answer}', JSON.stringify(value));
const attempt = (act) => { try { return act() ?? 'done'; } catch (error) { return error.code; } };
`;

/** Gives work a directory for the runs and one for the programs, and removes both. */
export async function inPlace<T>(work: (place: Place) => Promise<T>): Promise<T> {
  const folder = mkdtempSync(join(tmpdir(), 'rcm-sandbox-'));
  try {
    const [root, code] = [join(folder, 'runs'), join(folder, 'code')];
    mkdirSync(root);
    mkdirSync(code);
    const input = join(folder, 'received');
    writeFileSync(input, 'a,b\n');
    let made = 0;
    const child = (text: string): Child => {
      made += 1;
      const path = join(code, `child-${String(made)}.mjs`);
      writeFileSync(path, head + text);
      return { program: ['node', path], code: [code] };
    };
    return await work({ root, input, child });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

export const limits: Limits = {
  seconds: 20,
  memoryBytes: 2 * 1024 ** 3,
  outputBytes: 1024 ** 2,
  answerBytes: 65_536,
  // The kernel counts every process of the user, the ones outside the run too.
  processes: 4_096,
};

export const readAnswer = async (outputDir: string): Promise<unknown> =>
  JSON.parse(await readFile(join(outputDir, names.answer), 'utf8')) as unknown;

/** A child that makes directories in each other until their path is longer than one may be. */
export const nests = `
  const { mkdirSync } = await import('node:fs');
  const { relative } = await import('node:path');
  let path = relative(process.cwd(), output) || '.';
  for (const length of [...Array(20).fill(200), 60]) {
    path += '/' + 'd'.repeat(length);
    mkdirSync(path);
  }
  answer(1);
`;

/** An archive of stored files, each with a name of one letter. */
export function archive(files: string[]): Buffer {
  const parts: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const text of files) {
    const data = Buffer.from(text);
    // The sixteen bytes that both headers share: method, time, sum, the sizes and the name's.
    const shared = Buffer.alloc(24);
    shared.writeUInt16LE(20, 0);
    shared.writeUInt32LE(crc32(data), 10);
    shared.writeUInt32LE(data.length, 14);
    shared.writeUInt32LE(data.length, 18);
    shared.writeUInt16LE(1, 22);
    const local = Buffer.concat([Buffer.from('PK\u0003\u0004'), shared, Buffer.alloc(2)]);
    parts.push(local, Buffer.from('n'), data);
    const place = Buffer.alloc(4);
    place.writeUInt32LE(offset);
    const made = Buffer.from([20, 0]);
    directory.push(
      Buffer.concat([Buffer.from('PK\u0001\u0002'), made, shared, Buffer.alloc(12), place]),
      Buffer.from('n'),
    );
    offset += local.length + 1 + data.length;
  }
  const records = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.write('PK\u0005\u0006');
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(records.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, records, end]);
}

/** The processes whose command line holds the text. */
export const processesWith = (text: string): string[] =>
  readdirSync('/proc')
    .filter((name) => /^\d+$/.test(name) && name !== String(process.pid))
    .filter((pid) => {
      try {
        return readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(text);
      } catch {
        return false;
      }
    });
