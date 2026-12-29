import { randomUUID } from 'node:crypto';
import {
  DatabaseError,
  type Act,
  type ActStepTransaction,
  type StepEnd,
  type StepRecord,
  type StepRefusal,
  type StepResult,
  type StepTransaction,
} from '@rcm/data';
import type { Entry } from '@rcm/file-child-contract';
import type { Code, Fields, Logger } from '@rcm/logger';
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

export interface CheckPorts extends FileServicePorts, ChildPorts {
  keys: ObjectKeys & DiscardPorts['keys'];
  scanner: Scanner;
  /** The directory of the runner under which each step has one of its own for clear bytes. */
  sandboxRoot: string;
  now: () => Date;
  logger: Logger;
}

type Stored<T> = { value: T } & StepEnd & { recorded?: StepRecord };

/**
 * The two transactions of a step whose work lies outside of any, under the one lease of it
 * (record 014). Whoever takes the step gives them.
 */
export interface Halves {
  /** Runs work in the scope of the step and commits it. The lease stays. */
  begin: <T>(
    work: (tx: StepTransaction) => Promise<T>,
  ) => Promise<{ answer: 'begun'; value: T } | { answer: StepRefusal }>;
  /** Keeps the lease, before each long call. */
  extend: () => Promise<'extended' | 'ended'>;
  /** Runs work in the scope of the step and ends the step with it, as `actStep` does. */
  store: <T>(
    act: Act,
    work: (tx: ActStepTransaction) => Promise<Stored<T>>,
    whenUsedUp?: (tx: ActStepTransaction) => Promise<void>,
  ) => Promise<StepResult<T>>;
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
  /** Nothing was decided of the file: the step comes again. */
  | { outcome: 'again' }
  | { outcome: 'not_now' }
  | { outcome: 'needs_person' }
  /** The step did not open, or its end was not kept. */
  | { outcome: 'not_opened' | 'not_stored'; because: StepRefusal }
  /** What went wrong is in the log. The lease of the step runs out. */
  | { outcome: 'crashed' };

type WaitReason = 'scanner_down' | 'signatures_old';

/** A test of the scanner is due after so many files. */
const filesToCanary = 100;
const oldestSignatures = 72 * 3600;
const waits = { needed: 300, failed: 60, firm: 900 };
/** The longest word that the detail of an event takes. A signature can have a longer name. */
const longestWord = 64;

/** The lease ended while the work outside ran: nothing more is written of it. */
class LeaseEnded extends Error {}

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
  { state: 'begun'; received: Received } | { state: 'not_now' | 'needs_person' | 'firm_state' }
);

/** One part to be: where its clear bytes are, and what its row says of them. */
interface Part {
  number: number;
  path: string;
  name: string;
  pages: number | null;
  method: Entry['method'];
  range: [start: number, end: number];
}

/** The first half: takes the file under a check. */
async function beginning(tx: StepTransaction): Promise<Begun> {
  const { stepId, jobId, firmId: firm, subject, practices, firmState } = tx.principal;
  const file = subject.id;
  const step = (practice = practices[0]): Step => ({
    ...{ id: stepId, file, firm, actor: { job: jobId } },
    about: { ...(practice && { practice }), record: { type: 'received_file', id: file } },
    log: { op: 'file.check', job: jobId },
  });
  if (firmState !== 'active') return { state: 'firm_state', step: step() };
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
 * child without rights says what it is, the scanner reads each entry of an archive, and only
 * then is anything of it sealed as a part. Every other end leaves nothing that can be read.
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
    if (began.value.state === 'firm_state') return await ends.again(waits.firm);
    if (began.value.state !== 'begun') return await ends.nothingToDo(began.value.state);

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
  const sealed: (Part & Sealed)[] = [];
  const undo = async (): Promise<void> => {
    for (const { objectToken, keyReference } of sealed.splice(0)) {
      await ends.discard({ practice: received.practice, objectToken, keyReference });
    }
  };
  try {
    const read = await contentOf(work);
    if ('end' in read) return await read.end();
    for (const part of read.parts) {
      await extended(work);
      const { practice } = received;
      const source = bytesOf(part.path);
      const made = await sealToStore(ports, { ...step, practice }, source);
      sealed.push({ ...part, ...made });
    }
    // A file that is its own part has the bytes that were received and scanned.
    const isOther = sealed.some(
      ({ path, contentHash }) =>
        path === work.files.file && Buffer.compare(contentHash, received.object.contentHash) !== 0,
    );
    if (isOther) throw new FileServiceError('integrity');
    const outcome = await ends.sealed(read.kind, sealed, received.keyedHash);
    if (outcome.outcome !== 'sealed') await undo();
    return outcome;
  } catch (error) {
    // When the answer of a commit was lost the rows can be there: then their objects stay.
    if (!(error instanceof DatabaseError && error.kind === 'gone')) await undo();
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

const extended = async ({ halves }: Work): Promise<void> => {
  if ((await halves.extend()) === 'ended') throw new LeaseEnded();
};

/** What a file is and the parts that it gives, or how its check ends without any. */
type Content = { kind: string; parts: Part[] } | { end: () => Promise<CheckOutcome> };

async function contentOf(work: Work): Promise<Content> {
  const { ports, counters, step, received, ends, files } = work;
  const { object, size, name } = received;
  if (received.isWithheld) throw new FileServiceError('withheld');
  await extended(work);
  const open = await unsealed(ports, object, step.actor);
  counters.sinceCanary += 1;
  const first = await scanEnd(work, open(), size);
  if (first !== null) return { end: first };

  await extended(work);
  await files.write(open());
  const run = await runFileCheck(ports, files, size);
  if (!run.ok) {
    ports.logger.warn('file.check.failed', { ...step.log, reason: run.reason });
    return { end: () => ends.failed() };
  }
  const { answer } = run;
  if (answer.outcome === 'refused') {
    const { reason, cause } = refusalOf(answer.reason);
    return { end: () => ends.refused(received, reason, cause) };
  }

  const { kind, pages = null, entries } = answer;
  if (entries === undefined) {
    const whole: Part = {
      ...{ number: 1, path: files.file, name, pages },
      ...{ method: 'stored', range: [0, size] },
    };
    return { kind, parts: [whole] };
  }
  for (const entry of entries) {
    await extended(work);
    const found = await scanEnd(work, bytesOf(files.entry(entry.number)), entry.size);
    if (found !== null) return { end: found };
  }
  // Here, before any key is made, is the place of whatever else looks at the pages of an entry.
  const parts = entries.map(({ number, name: ofEntry, method, start, packedSize }): Part => ({
    ...{ number, path: files.entry(number), name: ofEntry, pages: null },
    ...{ method, range: [start, start + packedSize] },
  }));
  return { kind, parts };
}

/** Null for bytes that the scanner calls clean, or how the check of the whole file ends. */
async function scanEnd(
  { ports, counters, received, step, ends }: Work,
  source: AsyncGenerator<Uint8Array>,
  size: number,
): Promise<(() => Promise<CheckOutcome>) | null> {
  const faults: unknown[] = [];
  const watched = (async function* () {
    try {
      yield* source;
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
      return null;
    case 'found':
      return () => ends.refused(received, 'failed_scan', answer.name.slice(0, longestWord));
    case 'refused':
      return () => ends.refused(received, 'scan_partial', answer.reason);
    case 'unavailable':
      counters.wasDown = true;
      ports.logger.warn('scanner.unavailable', { ...step.log, reason: answer.reason });
      return () => ends.waiting('scanner_down');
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

  /** Ends the step, and says what became of that when it was not kept. */
  async function stored<T>(
    action: string,
    work: (tx: ActStepTransaction) => Promise<Stored<T>>,
    outcomeOf: (value: T, isLast: boolean) => CheckOutcome,
    whenUsedUp?: (tx: ActStepTransaction) => Promise<void>,
  ): Promise<CheckOutcome> {
    const act = { action, subject: about };
    const result = await onceMore(() => halves.store(act, work, whenUsedUp));
    return 'value' in result
      ? outcomeOf(result.value, result.answer === 'failed')
      : { outcome: 'not_stored', because: result.answer };
  }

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

    /** The step comes again, and nothing is said of the file. */
    again: (waitSeconds: number) =>
      stored(
        'file.check_waiting',
        () =>
          Promise.resolve({
            ...{ value: null, end: 'retry', waitSeconds, counted: false },
            recorded: 'nothing',
          }),
        () => ({ outcome: 'again' }),
      ),

    /** The file is handled otherwise, or its check has failed too often. */
    nothingToDo: (state: 'not_now' | 'needs_person') =>
      stored(
        'file.check_failed',
        () =>
          Promise.resolve(
            state === 'not_now'
              ? { value: null, end: 'finish', recorded: 'nothing' }
              : { value: null, end: 'fail', recorded: 'failed' },
          ),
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

    refused: async ({ size, object }: Received, reason: string, cause: string) => {
      const outcome = await stored(
        'file.refused',
        async (tx) => {
          await tx.query('SELECT outcome FROM files.check_refuse($1, $2)', [file, reason]);
          await tx.audit({ ...about, detail: { reason, size, cause } });
          return { value: null, end: 'finish' };
        },
        () => ({ outcome: 'refused', reason }),
      );
      if (outcome.outcome === 'refused') await discard(object);
      return outcome;
    },

    sealed: (kind: string, made: readonly (Part & Sealed)[], keyedHash: Uint8Array) =>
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
              ...{ id, number: part.number, object: row?.object },
              content_hash: bytea(contentHash),
              received_file_hash: bytea(keyedHash),
              byte_ranges: { method: part.method, ranges: [part.range] },
              ...{ page_count: part.pages, file_name: part.name },
            });
          }
          const sealing = [file, kind, JSON.stringify(rows)];
          await tx.query('SELECT outcome FROM files.check_seal($1, $2, $3)', sealing);
          await tx.audit({ ...about, detail: { kind, parts: rows.length } });
          return { value: rows.length, end: 'finish' };
        },
        (parts) => ({ outcome: 'sealed', parts }),
      ),
  };
}

const bytea = (bytes: Uint8Array): string => `\\x${Buffer.from(bytes).toString('hex')}`;

/** What changed while a step was opened is asked for again, at once and once. */
async function onceMore<T extends { answer: string }>(run: () => Promise<T>): Promise<T> {
  const result = await run();
  return result.answer === 'changed' ? run() : result;
}
