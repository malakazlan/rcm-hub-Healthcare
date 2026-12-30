import { createHash, randomUUID } from 'node:crypto';
import {
  DatabaseError,
  type Act,
  type ActStepTransaction,
  type StepRefusal,
  type StepTransaction,
} from '@rcm/data';
import type { Entry } from '@rcm/file-child-contract';
import type { Code, Fields, Logger } from '@rcm/logger';
import type { FailedRun } from '@rcm/sandbox';
import type { Scanner } from '@rcm/scanner';
import { refusalOf, runFileCheck, type ChildPorts } from './check-child.ts';
import { bytesOf, clearFiles, type ClearFiles } from './clear-files.ts';
import { discardObject, type DiscardPorts } from './discard-object.ts';
import { FileServiceError } from './error.ts';
import {
  sealToStore,
  unsealed,
  type FileServicePorts,
  type InStore,
  type Sealed,
} from './file-service.ts';
import type { ObjectKeys, Why } from './keys.ts';
import {
  again,
  barOf,
  givenUp,
  LeaseEnded,
  onceMore,
  stepEnds,
  underLease,
  type Bar,
  type Halves,
  type StepOutcome,
} from './step-halves.ts';
import {
  hasPages,
  refusalOfSurvey,
  runSurvey,
  type SurveyedPage,
  type SurveyPorts,
} from './survey-child.ts';

export interface CheckPorts extends FileServicePorts, ChildPorts, SurveyPorts {
  keys: ObjectKeys & DiscardPorts['keys'];
  scanner: Scanner;
  /** The directory of the runner under which each run has one of its own for clear bytes. */
  sandboxRoot: string;
  now: () => Date;
  logger: Logger;
}

/** What one runner knows of its scanner from the files before. */
export interface ScannerCounters {
  /** The files that were scanned since the scanner last found our own test signature. */
  sinceCanary: number;
  wasDown: boolean;
}

export type CheckOutcome =
  | { outcome: 'sealed'; parts: number }
  | { outcome: 'refused'; reason: string }
  | { outcome: 'waiting'; reason: WaitReason }
  /** The check failed. With `isLast` a person has to look at the file. */
  | { outcome: 'failed'; isLast: boolean }
  | { outcome: 'not_now' }
  | { outcome: 'needs_person' }
  /** The step did not open. */
  | { outcome: 'not_opened'; because: StepRefusal }
  | StepOutcome
  /** What went wrong is in the log. The lease of the step runs out. */
  | { outcome: 'crashed' };

type WaitReason = 'scanner_down' | 'signatures_old';

/** A test of the scanner is due after so many files. */
const filesToCanary = 100;
const oldestSignatures = 72 * 3600;
const waits = { needed: 300, failed: 60 };
/** The longest word that the detail of an event takes. A signature can have a longer name. */
const longestWord = 64;

interface BegunRow {
  outcome: 'begun' | 'not_now' | 'needs_person';
  size: string | null;
  practice: string | null;
  file_name: string | null;
}
interface ObjectRow {
  object_token: string;
  key_reference: string;
  content_hash: Uint8Array;
  state: string;
  keyed_hash: Uint8Array;
}

/** The step and its file, as the first half leaves them. */
interface Step {
  id: string;
  file: string;
  firm: string;
  actor: Why['actor'];
  /** What each event of the step is about. */
  about: NonNullable<Act['subject']>;
  log: Fields;
}
/** What the work outside needs of a file that is under a check. */
interface Received {
  practice: string;
  size: number;
  name: string;
  object: InStore;
  isWithheld: boolean;
  keyedHash: Uint8Array;
}
type Begun = { step: Step } & (
  { state: 'begun'; received: Received } | { state: 'not_now' | 'needs_person' | Bar }
);

/** One part to be: where its clear bytes are, and what its row says of them. */
interface Part {
  number: number;
  kind: string;
  path: string;
  /** The hash of what the scanner read and called clean. */
  scanned: Buffer;
  name: string;
  method: Entry['method'];
  range: [start: number, end: number];
}
/** The same with its pages, each at the size that it is drawn at. A table has none. */
interface PagedPart extends Part {
  pages: SurveyedPage[];
  drawingVersion: string | null;
}

/** The first half: takes the file under a check. */
async function beginning(tx: StepTransaction): Promise<Begun> {
  const { stepId, jobId, firmId: firm, subject, practices } = tx.principal;
  const file = subject.id;
  const step = (practice = practices[0]): Step => ({
    ...{ id: stepId, file, firm, actor: { job: jobId } },
    about: { ...(practice && { practice }), record: { type: 'received_file', id: file } },
    log: { op: 'file.check', job: jobId },
  });
  const bar = barOf(tx.principal);
  if (bar !== null) return { state: bar, step: step() };
  const [begun] = await tx.query<BegunRow>(
    'SELECT outcome, size, practice, file_name FROM files.check_begin($1)',
    [file],
  );
  if (begun === undefined) throw new Error('a check was not begun');
  if (begun.outcome !== 'begun') return { state: begun.outcome, step: step() };
  const { practice, size, file_name: name } = begun;
  const [object] = await tx.query<ObjectRow>(
    'SELECT object_token, key_reference, content_hash, state, keyed_hash FROM files.check_object($1)',
    [file],
  );
  if (object === undefined || practice === null || size === null || name === null) {
    throw new Error('a file is not whole');
  }
  return {
    state: 'begun',
    step: step(practice),
    received: {
      ...{ practice, size: Number(size), name },
      object: {
        ...{ firm, practice: null },
        objectToken: object.object_token,
        contentHash: object.content_hash,
        keyReference: object.key_reference,
      },
      isWithheld: object.state !== 'stored',
      keyedHash: object.keyed_hash,
    },
  };
}

/**
 * Checks one received file (ADR 042): the scanner reads it before any other program does, a
 * child without rights says what it is, the scanner reads each entry of an archive, another
 * child finds the pages of each part, and only then is anything of it sealed as a part. Every
 * other end leaves nothing that can be read.
 */
export async function checkFile(
  ports: CheckPorts,
  halves: Halves,
  counters: ScannerCounters,
): Promise<CheckOutcome> {
  const { logger, sandboxRoot } = ports;
  let log: Fields = { op: 'file.check' };
  try {
    const began = await onceMore(() => halves.begin(beginning));
    if (!('value' in began)) return { outcome: 'not_opened', because: began.answer };
    const { step } = began.value;
    log = step.log;
    const ends = endsOf(ports, halves, step);
    const { state } = began.value;
    if (state === 'firm_state' || state === 'denied') return await ends.barred(state);
    if (state !== 'begun') return await ends.nothingToDo(state);

    const { received } = began.value;
    const down = await scannerFault(ports, counters, log);
    if (down !== null) return await ends.waiting(down);

    const files = await clearFiles(sandboxRoot, step.id);
    try {
      return await checked({ ports, halves, counters, step, received, ends, files });
    } finally {
      await files.remove().catch((error: unknown) => {
        logger.error('file.check.directory_not_removed', error, log);
      });
    }
  } catch (error) {
    if (error instanceof LeaseEnded) return { outcome: 'not_stored', because: 'gone' };
    logger.error('file.check.crashed', error, log);
    return { outcome: 'crashed' };
  }
}

interface Work {
  ports: CheckPorts;
  halves: Halves;
  counters: ScannerCounters;
  step: Step;
  received: Received;
  ends: Ends;
  files: ClearFiles;
}

async function checked(work: Work): Promise<CheckOutcome> {
  const { ports, step, received, ends } = work;
  const sealed: (PagedPart & Sealed)[] = [];
  const undo = async (): Promise<void> => {
    for (const { objectToken, keyReference } of sealed.splice(0)) {
      await ends.discard({ practice: received.practice, objectToken, keyReference });
    }
  };
  try {
    const read = await contentOf(work);
    if ('end' in read) return await read.end();
    const { practice } = received;
    for (const part of read.parts) {
      const made = await underLease(work, async () => {
        const object = await sealToStore(ports, { ...step, practice }, bytesOf(part.path));
        // At once: when the lease ended meanwhile it is one to discard.
        sealed.push({ ...part, ...object });
        return object;
      });
      if (!part.scanned.equals(made.contentHash)) throw new FileServiceError('integrity');
    }
    const outcome = await ends
      .sealed(read.kind, sealed, received.keyedHash)
      .catch((error: unknown) => {
        // The answer of the commit was lost, and the rows can be there: the objects stay.
        if (error instanceof DatabaseError && error.kind === 'gone') sealed.length = 0;
        throw error;
      });
    if (outcome.outcome !== 'sealed') await undo();
    return outcome;
  } catch (error) {
    await undo();
    const reason = error instanceof FileServiceError ? error.reason : null;
    switch (reason) {
      case 'keys_unavailable':
        ports.logger.warn('file.check.keys_unavailable', step.log);
        return ends.again(waits.needed);
      case 'store_unavailable':
        ports.logger.warn('file.check.storage_unavailable', step.log);
        return ends.again(waits.needed);
      case 'withheld':
      case 'integrity':
      case 'lost':
      case 'not_found':
        ports.logger.warn('file.check.object_unreadable', { ...step.log, reason });
        return ends.failed();
      default:
        throw error;
    }
  }
}

/** What a file is and the parts that it gives, or how its check ends without any. */
type Content = { kind: string; parts: PagedPart[] } | Ending;
interface Ending {
  end: () => Promise<CheckOutcome>;
}

async function contentOf(work: Work): Promise<Content> {
  const { ports, counters, step, received, ends, files } = work;
  const { object, size, name } = received;
  if (received.isWithheld) throw new FileServiceError('withheld');
  const { open, first } = await underLease(work, async () => {
    const opens = await unsealed(ports, object, step.actor);
    counters.sinceCanary += 1;
    return { open: opens, first: await scanEnd(work, opens(), size) };
  });
  if ('end' in first) return first;

  const run = await underLease(work, async () => {
    await files.write(open());
    return runFileCheck(ports, files, size);
  });
  if (!run.ok) return childFailed(work, run.reason);
  const { answer } = run;
  if (answer.outcome === 'refused') {
    const { reason, cause } = refusalOf(answer.reason);
    return { end: () => ends.refused(received, reason, cause) };
  }

  const { kind, entries } = answer;
  if (entries === undefined) {
    const whole: Part = {
      ...{ number: 1, kind, path: files.file, scanned: first.scanned, name },
      ...{ method: 'stored', range: [0, size] },
    };
    return pagedOf(work, kind, [whole]);
  }
  const parts: Part[] = [];
  for (const entry of entries) {
    const { number, size: unpacked, method, start, packedSize } = entry;
    const path = files.entry(number);
    const scan = await underLease(work, () => scanEnd(work, bytesOf(path), unpacked));
    if ('end' in scan) return scan;
    parts.push({
      ...{ number, kind: entry.kind, path, scanned: scan.scanned, name: entry.name },
      ...{ method, range: [start, start + packedSize] },
    });
  }
  return pagedOf(work, kind, parts);
}

/**
 * The parts with their pages, once the scanner has called all of them clean and before any key
 * is made. A part whose pages cannot be drawn ends the check of the whole file.
 */
async function pagedOf(work: Work, kind: string, parts: readonly Part[]): Promise<Content> {
  const { ports, received, ends } = work;
  const paged: PagedPart[] = [];
  for (const part of parts) {
    const { kind: ofPart, path } = part;
    if (!hasPages(ofPart)) {
      paged.push({ ...part, pages: [], drawingVersion: null });
      continue;
    }
    const run = await underLease(work, () => runSurvey(ports, path, ofPart));
    if (!run.ok) return childFailed(work, run.reason);
    const { answer } = run;
    if (answer.outcome === 'refused') {
      const { reason, cause } = refusalOfSurvey(answer);
      return { end: () => ends.refused(received, reason, cause, answer.page) };
    }
    paged.push({ ...part, pages: answer.pages, drawingVersion: answer.drawingVersion });
  }
  return { kind, parts: paged };
}

/** A child of ours that did not do its work says nothing of the file: the check has failed. */
function childFailed({ ports, step, ends }: Work, reason: FailedRun): Ending {
  ports.logger.warn('file.check.failed', { ...step.log, reason });
  return { end: () => ends.failed() };
}

/** The hash of bytes that the scanner calls clean, or how the check of the whole file ends. */
async function scanEnd(
  { ports, counters, received, step, ends }: Work,
  source: AsyncGenerator<Uint8Array>,
  size: number,
): Promise<{ scanned: Buffer } | Ending> {
  const faults: unknown[] = [];
  const hash = createHash('sha256');
  const reading = { isOver: false };
  const watched = (async function* () {
    try {
      for await (const piece of source) {
        hash.update(piece);
        yield piece;
      }
      reading.isOver = true;
    } catch (error) {
      faults.push(error);
      throw error;
    }
  })();
  const answer = await ports.scanner.scan(watched, size);
  // Closes a source that the scanner did not read to its end. One that hangs is not waited for.
  void watched.return(undefined).catch(() => undefined);
  // The scanner calls it a file that was cut off, and the fault is ours and not of the file.
  if (faults.length > 0) throw faults[0];
  switch (answer.outcome) {
    case 'clean':
      return { scanned: hash.digest() };
    case 'found':
      return {
        end: () => ends.refused(received, 'failed_scan', answer.name.slice(0, longestWord)),
      };
    case 'refused':
      // The scanner had to wait for the store, which says nothing of the file.
      if (!reading.isOver && (answer.reason === 'timed_out' || answer.reason === 'cut_off')) {
        throw new FileServiceError('store_unavailable');
      }
      return { end: () => ends.refused(received, 'scan_partial', answer.reason) };
    case 'unavailable':
      counters.wasDown = true;
      ports.logger.warn('scanner.unavailable', { ...step.log, reason: answer.reason });
      return { end: () => ends.waiting('scanner_down') };
  }
}

/** Why no file can be scanned now, or null. */
async function scannerFault(
  { scanner, now, logger }: CheckPorts,
  counters: ScannerCounters,
  log: Fields,
): Promise<WaitReason | null> {
  const isDown = (code: Code, reason: string): WaitReason => {
    counters.wasDown = true;
    logger.warn(code, { ...log, reason });
    return 'scanner_down';
  };
  const pong = await scanner.ping();
  if (!pong.ok) return isDown('scanner.unavailable', pong.reason);
  const age = await scanner.signatureAge(now());
  if (!age.ok) {
    return isDown(age.reason === 'in_future' ? 'scanner.clock' : 'scanner.unavailable', age.reason);
  }
  if (age.ageSeconds > oldestSignatures) return 'signatures_old';
  if (counters.wasDown || counters.sinceCanary >= filesToCanary) {
    const canary = await scanner.canary();
    if (!canary.ok) {
      const isCaptured = canary.reason === 'captured';
      return isDown(isCaptured ? 'scanner.captured' : 'scanner.unavailable', canary.reason);
    }
    counters.sinceCanary = 0;
    counters.wasDown = false;
  }
  return null;
}

type Ends = ReturnType<typeof endsOf>;

/** The second half: every way in which a check ends, each in one transaction with its event. */
function endsOf({ store, keys, logger }: CheckPorts, halves: Halves, step: Step) {
  const { file, about, firm, actor, log } = step;

  const { stored, barred } = stepEnds<CheckOutcome>(halves, {
    about,
    acts: { waiting: 'file.check_waiting', failed: 'file.check_failed' },
    onDenied: () => {
      logger.warn('file.check.failed', { ...log, reason: 'not_permitted' });
    },
  });

  /** Best effort: what is left has no row, or none that anything refers to, and no reader. */
  async function discard(
    object: Pick<InStore, 'practice' | 'objectToken' | 'keyReference'>,
  ): Promise<void> {
    const { practice, objectToken, keyReference: reference } = object;
    try {
      await discardObject({ store, keys }, { firm, practice, objectToken, reference, actor });
    } catch (error) {
      logger.error('file.check.object_not_removed', error, log);
    }
  }

  return {
    discard,
    barred,

    /** The step comes again, and nothing is said of the file. */
    again: (waitSeconds: number) =>
      stored('file.check_waiting', again(waitSeconds), () => ({ outcome: 'again' })),

    /** The file is handled otherwise, or its check has failed too often. */
    nothingToDo: (state: 'not_now' | 'needs_person') =>
      stored(
        'file.check_failed',
        state === 'needs_person'
          ? givenUp
          : () => Promise.resolve({ value: null, end: 'finish', recorded: 'nothing' }),
        () => ({ outcome: state }),
      ),

    waiting: (reason: WaitReason) =>
      stored(
        'file.check_waiting',
        async (tx) => {
          await tx.query('SELECT files.check_wait($1, $2)', [file, reason]);
          await tx.audit({ ...about, detail: { reason } });
          return { value: null, end: 'retry', waitSeconds: waits.needed, counted: false };
        },
        () => ({ outcome: 'waiting', reason }),
      ),

    failed: () => {
      const reason = 'worker_failed';
      let attempt = 0;
      const event = (tx: ActStepTransaction) => tx.audit({ ...about, detail: { reason, attempt } });
      return stored(
        'file.check_failed',
        async (tx) => {
          const [failure] = await tx.query<{ attempts: number }>(
            'SELECT attempts FROM files.check_fail($1, $2)',
            [file, reason],
          );
          if (failure === undefined) throw new Error('a failure was not counted');
          attempt = failure.attempts;
          await event(tx);
          return { value: null, end: 'retry', waitSeconds: waits.failed, counted: true };
        },
        (_, isLast) => ({ outcome: 'failed', isLast }),
        // The step is given up: a second event, whose outcome says so.
        async (tx) => {
          await event(tx);
        },
      );
    },

    refused: async ({ size, object }: Received, reason: string, cause: string, page?: number) => {
      const outcome = await stored(
        'file.refused',
        async (tx) => {
          await tx.query('SELECT outcome FROM files.check_refuse($1, $2)', [file, reason]);
          const detail = { reason, size, cause, ...(page !== undefined && { page }) };
          await tx.audit({ ...about, detail });
          return { value: null, end: 'finish' };
        },
        () => ({ outcome: 'refused', reason }),
      );
      if (outcome.outcome === 'refused') await discard(object);
      return outcome;
    },

    sealed: (kind: string, made: readonly (PagedPart & Sealed)[], keyedHash: Uint8Array) =>
      stored(
        'file.checked',
        async (tx) => {
          const rows = [];
          for (const part of made) {
            const { objectToken, size, contentHash, keyReference } = part;
            const id = randomUUID();
            const [row] = await tx.query<{ object: string }>(
              'SELECT files.object_record($1, $2, $3, $4, $5, $6) AS object',
              [file, id, objectToken, size, contentHash, keyReference],
            );
            rows.push({
              ...{ id, number: part.number, kind: part.kind, object: row?.object },
              content_hash: bytea(contentHash),
              received_file_hash: bytea(keyedHash),
              byte_ranges: { method: part.method, ranges: [part.range] },
              ...{ pages: part.pages, drawing_version: part.drawingVersion, file_name: part.name },
            });
          }
          const sealing = [file, kind, JSON.stringify(rows)];
          await tx.query('SELECT outcome FROM files.check_seal($1, $2, $3)', sealing);
          const pages = made.reduce((sum, part) => sum + part.pages.length, 0);
          await tx.audit({ ...about, detail: { kind, parts: rows.length, pages } });
          return { value: rows.length, end: 'finish' };
        },
        (parts) => ({ outcome: 'sealed', parts }),
      ),
  };
}

const bytea = (bytes: Uint8Array): string => `\\x${Buffer.from(bytes).toString('hex')}`;
