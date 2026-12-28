import {
  CheckRequest,
  entryFile,
  limitOfRefusal,
  limits,
  names,
  type CheckAnswer,
  type Entry,
  type FileKind,
} from '@rcm/file-child-contract';
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beginsAsText, checkCsv } from './csv.ts';
import { checkJpeg, checkPng, checkTiff } from './images.ts';
import { checkPdf } from './pdf.ts';
import { intact, Refusal } from './refusal.ts';
import { checkXlsx, mainParts } from './xlsx.ts';
import { findData, readDirectory, testTotals, unpack, type Found } from './zip.ts';

/** The runner's request is not there or is none: there is nothing to answer. */
export class RequestError extends Error {
  constructor() {
    super('check.request');
  }
}

type Accepted = Extract<CheckAnswer, { outcome: 'accepted' }>;
type Facts = Omit<Accepted, 'version' | 'outcome' | 'size'>;

const requestBytes = 1_024;
const headBytes = 8_192;

/** Decides what the file of the input directory is, and writes one answer about it. */
export async function check(inputDir: string, outputDir: string): Promise<void> {
  const { declaredSize } = await readRequest(join(inputDir, names.request));
  let answer: CheckAnswer;
  try {
    const bytes = await readInput(join(inputDir, names.input), declaredSize);
    const facts = await factsOf(bytes, outputDir);
    answer = { version: 1, outcome: 'accepted', size: bytes.length, ...facts };
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    // An archive is taken whole or not at all.
    await rm(join(outputDir, names.entries), { recursive: true, force: true });
    const limit = limitOfRefusal[error.reason];
    answer = { version: 1, outcome: 'refused', reason: error.reason, ...(limit && { limit }) };
  }
  const text = JSON.stringify(answer);
  if (Buffer.byteLength(text) > limits.answer) throw new Error('check.answer_too_large');
  // Under its name only when it is whole.
  const path = join(outputDir, names.answer);
  await writeFile(`${path}.tmp`, text, { flag: 'wx' });
  await rename(`${path}.tmp`, path);
}

async function readRequest(path: string): Promise<{ declaredSize: number }> {
  try {
    if ((await stat(path)).size > requestBytes) throw new RequestError();
    return CheckRequest.parse(JSON.parse(await readFile(path, 'utf8')));
  } catch {
    throw new RequestError();
  }
}

async function readInput(path: string, declaredSize: number): Promise<Buffer> {
  const { size } = await stat(path);
  if (size > limits.file) throw new Refusal('over_file_size');
  if (size === 0) throw new Refusal('not_a_kind');
  intact(size === declaredSize);
  return readFile(path);
}

/** The kind of the file, from its first bytes, and what was found by the test of the kind. */
async function factsOf(bytes: Buffer, outputDir: string): Promise<Facts> {
  if (kindOf(bytes) !== 'zip') return factsOfFile(bytes);
  const { entries, start } = readDirectory(bytes);
  if (mainParts.every((part) => entries.some(({ name }) => name === part))) {
    testTotals(entries, {
      expanded: limits.xlsxExpanded,
      ratio: limits.xlsxRatio,
      overExpanded: 'over_xlsx_expanded',
      overRatio: 'over_xlsx_ratio',
    });
    await checkXlsx(findData(bytes, entries, start));
    return { kind: 'xlsx' };
  }
  testTotals(entries, {
    expanded: limits.archiveExpanded,
    ratio: limits.archiveRatio,
    overExpanded: 'over_archive_expanded',
    overRatio: 'over_archive_ratio',
  });
  if (entries.some(({ size }) => size > limits.file)) throw new Refusal('over_file_size');
  return { kind: 'zip', entries: await unpackEntries(findData(bytes, entries, start), outputDir) };
}

/** Writes each entry under its number and tests it as a file of its own. */
async function unpackEntries(found: Found[], outputDir: string): Promise<Entry[]> {
  await mkdir(join(outputDir, names.entries));
  const entries: Entry[] = [];
  for (const [at, entry] of found.entries()) {
    const number = at + 1;
    const path = join(outputDir, entryFile(number));
    const file = await open(path, 'wx');
    try {
      for await (const piece of unpack(entry)) await file.writeFile(piece);
    } finally {
      await file.close();
    }
    const bytes = await readFile(path);
    const { kind } = factsOfFile(bytes);
    entries.push({ number, name: entry.name, size: entry.size, kind });
  }
  return entries;
}

/** What is found in a file that stands alone, or in an entry of an archive. */
function factsOfFile(bytes: Buffer): Facts {
  const kind = kindOf(bytes);
  switch (kind) {
    case 'pdf':
      return { kind, ...checkPdf(bytes) };
    case 'png':
      return { kind, ...checkPng(bytes) };
    case 'jpeg':
      return { kind, ...checkJpeg(bytes) };
    case 'tiff':
      return { kind, ...checkTiff(bytes) };
    case 'csv':
      checkCsv(bytes);
      return { kind };
    case 'zip':
      throw new Refusal('archive_in_archive');
    case null:
      throw new Refusal('not_a_kind');
  }
}

type OuterKind = Exclude<FileKind, 'xlsx'>;

const signatures: [OuterKind, Buffer][] = [
  ['pdf', Buffer.from('%PDF-')],
  ['png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
  ['jpeg', Buffer.from([0xff, 0xd8, 0xff])],
  ['tiff', Buffer.from('II*\0')],
  ['tiff', Buffer.from('MM\0*')],
  ['zip', Buffer.from('PK\u0003\u0004')],
  // An archive of no entry has its end where the first entry would stand.
  ['zip', Buffer.from('PK\u0005\u0006')],
];

/** The kind that the first bytes state; a workbook is a `zip` here. No name takes part. */
function kindOf(bytes: Buffer): OuterKind | null {
  for (const [kind, signature] of signatures) {
    if (bytes.subarray(0, signature.length).equals(signature)) return kind;
  }
  if (isProtectedWorkbook(bytes)) throw new Refusal('password_protected');
  if (isEnvelope(bytes)) throw new Refusal('kind_not_yet_accepted');
  if (/^(?:\u00ef\u00bb\u00bf)?<\?xml/.test(bytes.toString('latin1', 0, 8))) return null;
  return beginsAsText(bytes.subarray(0, headBytes), bytes.length <= headBytes) ? 'csv' : null;
}

/** A workbook with a password is packed into a container of the older kind, under this name. */
const isProtectedWorkbook = (bytes: Buffer): boolean =>
  bytes.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) &&
  bytes.includes(Buffer.from('EncryptedPackage', 'utf16le'));

/** A payment or claim file begins with 106 bytes whose last one ends every segment after it. */
function isEnvelope(bytes: Buffer): boolean {
  const head = bytes.toString('latin1', 0, 106);
  const end = head.charAt(105);
  return (
    /^ISA([^A-Za-z0-9\s])/.test(head) && /[^A-Za-z0-9 ]/.test(end) && head.indexOf(end) === 105
  );
}
