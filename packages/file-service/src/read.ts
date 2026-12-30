import { createHash } from 'node:crypto';
import {
  DatabaseError,
  type Act,
  type ActStepTransaction,
  type StepRefusal,
  type StepTransaction,
} from '@rcm/data';
import { hashOf, purpose, type HashKeys } from '@rcm/keyed-hash';
import type { Fields } from '@rcm/logger';
import { clearFiles } from './clear-files.ts';
import { discardObject, type DiscardPorts } from './discard-object.ts';
import { FileServiceError } from './error.ts';
import { unsealed, type InStore, type Sealed } from './file-service.ts';
import type { ObjectKeys, Why } from './keys.ts';
import type { FirmHashKeys } from './ports.ts';
import { ReadingFailed, readPages, type PageRead, type PageRow } from './read-pages.ts';
import type { ReadingPorts } from './read-pages.ts';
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
import { hasPages } from './survey-child.ts';

export interface ReadPorts extends ReadingPorts {
  keys: ObjectKeys & DiscardPorts['keys'];
  hashKeys: FirmHashKeys;
  /** The directory of the runner under which each run has one of its own for clear bytes. */
  sandboxRoot: string;
}

export type ReadOutcome =
  /** The document has one more version of its text. */
  | { outcome: 'ready'; pages: number }
  /** It may show a card, and a person has to look. */
  | { outcome: 'held' }
  /** The reading failed. With `isLast` a person has to look at the document. */
  | { outcome: 'failed'; isLast: boolean }
  | { outcome: 'not_now' }
  | { outcome: 'needs_person' }
  /** The step did not open. */
  | { outcome: 'not_opened'; because: StepRefusal }
  | StepOutcome
  /** What went wrong is in the log. The lease of the step runs out. */
  | { outcome: 'crashed' };

const waits = { needed: 300, failed: 60 };

interface BegunRow {
  outcome: 'begun' | 'not_now' | 'needs_person';
  /** Why a document is not read now, where somebody should know. */
  reason: 'kind_unknown' | null;
  file_kind: string | null;
  practice: string | null;
  pages: PageRow[] | null;
}
interface ObjectRow {
  object_token: string;
  key_reference: string;
  content_hash: Uint8Array;
  state: string;
}

/** The step and its document, as the first half leaves them. */
interface Step {
  id: string;
  part: string;
  firm: string;
  actor: Why['actor'];
  /** What each event of the step is about. */
  about: NonNullable<Act['subject']>;
  log: Fields;
}
/** What the work outside needs of a document that is read. */
interface Document {
  practice: string;
  kind: string | null;
  /** Null when the object is gone. */
  object: InStore | null;
  isWithheld: boolean;
  pages: PageRow[];
}
type Begun = { step: Step } & (
  | { state: 'begun'; document: Document }
  | { state: 'not_now' | 'needs_person' | 'kind_unknown' | Bar }
);

/** The first half: takes the document under a reading. */
async function beginning(tx: StepTransaction): Promise<Begun> {
  const { stepId, jobId, firmId: firm, subject, practices } = tx.principal;
  const part = subject.id;
  const step = (practice = practices[0]): Step => ({
    ...{ id: stepId, part, firm, actor: { job: jobId } },
    about: { ...(practice && { practice }), record: { type: 'part', id: part } },
    log: { op: 'file.read', job: jobId },
  });
  const bar = barOf(tx.principal);
  if (bar !== null) return { state: bar, step: step() };
  const [begun] = await tx.query<BegunRow>(
    'SELECT outcome, reason, file_kind, practice, pages FROM files.read_begin($1)',
    [part],
  );
  if (begun === undefined) throw new Error('a reading was not begun');
  if (begun.outcome !== 'begun') return { state: begun.reason ?? begun.outcome, step: step() };
  const { practice, file_kind: kind, pages } = begun;
  if (practice === null || pages === null) throw new Error('a document is not whole');
  const [object] = await tx.query<ObjectRow>(
    'SELECT object_token, key_reference, content_hash, state FROM files.read_object($1)',
    [part],
  );
  return {
    state: 'begun',
    step: step(practice),
    document: {
      ...{ practice, kind, pages },
      object: object
        ? {
            ...{ firm, practice },
            objectToken: object.object_token,
            contentHash: object.content_hash,
            keyReference: object.key_reference,
          }
        : null,
      isWithheld: object !== undefined && object.state !== 'stored',
    },
  };
}

/**
 * Reads one document: a child without rights draws its pages, what is masked is made white, and
 * another child finds the words of each. The words of all pages are one version of the text, or
 * nothing of them is kept. A page that may show a cheque or a card gives no word: it waits for
 * a person, and with a card the whole document does (FR-P4-141, FR-P4-145).
 */
export async function readPart(ports: ReadPorts, halves: Halves): Promise<ReadOutcome> {
  const { logger } = ports;
  let log: Fields = { op: 'file.read' };
  try {
    const began = await onceMore(() => halves.begin(beginning));
    if (!('value' in began)) return { outcome: 'not_opened', because: began.answer };
    const { step } = began.value;
    log = step.log;
    const ends = endsOf(ports, halves, step);
    const { state } = began.value;
    if (state === 'firm_state' || state === 'denied') return await ends.barred(state);
    if (state === 'kind_unknown') {
      logger.warn('file.read.kind_unknown', log);
      return await ends.nothingToDo('not_now');
    }
    if (state !== 'begun') return await ends.nothingToDo(state);
    try {
      return await read({ ports, halves, step, document: began.value.document, ends });
    } catch (error) {
      // Whoever removed the document while it was read has handled it otherwise.
      if (refusedBy(error) === 'part_not_reading') return await ends.nothingToDo('not_now');
      throw error;
    }
  } catch (error) {
    if (error instanceof LeaseEnded) return { outcome: 'not_stored', because: 'gone' };
    logger.error('file.read.crashed', error, log);
    return { outcome: 'crashed' };
  }
}

interface Work {
  ports: ReadPorts;
  halves: Halves;
  step: Step;
  document: Document;
  ends: Ends;
}

async function read(work: Work): Promise<ReadOutcome> {
  const { ports, step, document, ends } = work;
  const { logger } = ports;
  const sealed: Sealed[] = [];
  const undo = async (): Promise<void> => {
    for (const { objectToken, keyReference } of sealed.splice(0)) {
      await ends.discard({ practice: document.practice, objectToken, keyReference });
    }
  };
  try {
    // Asked for first: without them hours of reading would be for nothing.
    const hashKeys = await ports.hashKeys.hashKeys(step.firm);
    if (!hashKeys.ok) throw new FileServiceError('keys_unavailable');
    const pages = await pagesOf(work, sealed);
    const waiting = document.pages.filter(waitsForPerson).map(({ id }) => id);
    const outcome = await ends.stored(pages, waiting, hashKeys.keyOf).catch((error: unknown) => {
      // The answer of the commit was lost, and the rows can be there: the objects stay.
      if (error instanceof DatabaseError && error.kind === 'gone') sealed.length = 0;
      throw error;
    });
    if (outcome.outcome !== 'ready' && outcome.outcome !== 'held') await undo();
    return outcome;
  } catch (error) {
    await undo();
    if (error instanceof ReadingFailed) {
      logger.warn(error.code, { ...step.log, reason: error.reason });
      return ends.failed();
    }
    // Whoever masks a page while it is read may have masked what was read of it.
    if (refusedBy(error) === 'page_changed') return ends.again(waits.needed);
    const reason = error instanceof FileServiceError ? error.reason : null;
    switch (reason) {
      case 'keys_unavailable':
        logger.warn('file.read.keys_unavailable', step.log);
        return ends.again(waits.needed);
      case 'store_unavailable':
        logger.warn('file.read.storage_unavailable', step.log);
        return ends.again(waits.needed);
      case 'lost':
      case 'not_found':
        logger.warn('file.read.object_missing', { ...step.log, reason });
        return ends.again(waits.needed);
      case 'withheld':
      case 'integrity':
        logger.warn('file.read.object_unreadable', { ...step.log, reason });
        return ends.failed();
      default:
        throw error;
    }
  }
}

/** The name of the rule by which the database refused a statement. */
const refusedBy = (error: unknown): string | null =>
  error instanceof DatabaseError ? error.constraint : null;

const waitsForPerson = (page: PageRow): boolean => page.mask_state === 'proposed';

/** What the children find of the pages, with the clear bytes in a directory of this run alone. */
async function pagesOf(work: Work, sealed: Sealed[]): Promise<PageRead[]> {
  const { ports, halves, step, document } = work;
  const { kind, object, practice, pages } = document;
  if (object === null) throw new FileServiceError('not_found');
  if (document.isWithheld) throw new FileServiceError('withheld');
  if (kind === null || !hasPages(kind)) throw new ReadingFailed('file.read.failed', 'other_kind');
  const files = await clearFiles(ports.sandboxRoot, step.id);
  try {
    await underLease(work, async () => {
      const open = await unsealed(ports, object, step.actor);
      await files.write(open());
    });
    // One that waits for a person with a mask gives no word before that (FR-P4-141).
    const open = pages.filter((page) => !waitsForPerson(page));
    const { firm, actor } = step;
    return await readPages(
      {
        ...{ ports, halves, files, kind, log: step.log, owner: { firm, practice, actor } },
        onSealed: (made) => void sealed.push(made),
      },
      open,
    );
  } finally {
    await files.remove().catch((error: unknown) => {
      ports.logger.error('file.read.directory_not_removed', error, step.log);
    });
  }
}

type Ends = ReturnType<typeof endsOf>;

/** The second half: every way in which a reading ends, each in one transaction with its event. */
function endsOf(ports: ReadPorts, halves: Halves, step: Step) {
  const { store, keys, logger, readerVersion } = ports;
  const { part, about, firm, actor, log } = step;

  const { stored, barred } = stepEnds<ReadOutcome>(halves, {
    about,
    acts: { waiting: 'file.read_failed', failed: 'file.read_failed' },
    onDenied: () => {
      logger.warn('file.read.failed', { ...log, reason: 'not_permitted' });
    },
  });

  return {
    barred,

    /** Best effort: what is left has no row, and no reader. */
    discard: async ({
      practice,
      objectToken,
      keyReference: reference,
    }: Pick<InStore, 'practice' | 'objectToken' | 'keyReference'>): Promise<void> => {
      try {
        await discardObject({ store, keys }, { firm, practice, objectToken, reference, actor });
      } catch (error) {
        logger.error('file.read.object_not_removed', error, log);
      }
    },

    /** The step comes again, and nothing is said of the document. */
    again: (waitSeconds: number) =>
      stored('file.read_failed', again(waitSeconds), () => ({ outcome: 'again' })),

    /** The document is handled otherwise, or its reading has failed too often. */
    nothingToDo: (state: 'not_now' | 'needs_person') =>
      stored(
        'file.read_failed',
        state === 'needs_person'
          ? givenUp
          : () => Promise.resolve({ value: null, end: 'finish', recorded: 'nothing' }),
        () => ({ outcome: state }),
      ),

    failed: () => {
      const reason = 'worker_failed';
      let attempt = 0;
      const event = (tx: ActStepTransaction) => tx.audit({ ...about, detail: { reason, attempt } });
      return stored(
        'file.read_failed',
        async (tx) => {
          const [failure] = await tx.query<{ attempts: number }>(
            'SELECT attempts FROM files.read_fail($1, $2)',
            [part, reason],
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

    /** `waiting` names the pages that were left out, each for a mask that is proposed. */
    stored: (read: readonly PageRead[], waiting: string[], keyOf: HashKeys) =>
      stored(
        'file.read',
        async (tx) => {
          const rows = [];
          for (const page of read) rows.push(await rowOf(tx, part, page, keyOf));
          const hashes = rows.flatMap((row) => (row.hash === null ? [] : [row.hash]));
          const together = createHash('sha256').update(Buffer.concat(hashes)).digest();
          const reading = {
            reader_version: readerVersion,
            content_hash: bytea(hashOf(purpose('text_version'), keyOf, { sha256: together })),
            pages: rows.map(({ row }) => row),
            waiting,
          };
          const [kept] = await tx.query<{ outcome: 'ready' | 'held' }>(
            'SELECT outcome FROM files.read_store($1, $2)',
            [part, JSON.stringify(reading)],
          );
          if (kept === undefined) throw new Error('a reading was not kept');
          const detail = {
            pages: read.length,
            words: read.reduce((sum, { text }) => sum + (text?.words ?? 0), 0),
            proposals: read.reduce((sum, { proposals }) => sum + proposals.length, 0),
            ...turnsOf(read),
            // A document that is held has no version of its text, and so no flag of one.
            flags: kept.outcome === 'held' ? 0 : read.filter(({ text }) => text?.toLookAt).length,
            layered: read.filter(({ text }) => text?.source === 'text_layer').length,
            ...(kept.outcome === 'held' && { held: true }),
          };
          await tx.audit({ ...about, detail });
          return { value: kept.outcome, end: 'finish' };
        },
        (outcome) => (outcome === 'held' ? { outcome } : { outcome, pages: read.length }),
      ),
  };
}

/** How many pages the reading turned, and how many masks went with them. */
function turnsOf(read: readonly PageRead[]): { turned: number; masks_moved: number } {
  const turned = read.filter(({ page, turn }) => turn !== page.turn);
  const areas = turned.flatMap(({ page }) => page.masks.filter((mask) => mask !== 'whole'));
  return { turned: turned.length, masks_moved: areas.length };
}

/** A page as `files.read_store` is told of it, once the row of its object is there. */
async function rowOf(
  tx: ActStepTransaction,
  part: string,
  { page, turn, drawingVersion, outcome, text, proposals }: PageRead,
  keyOf: HashKeys,
): Promise<{ row: unknown; hash: Uint8Array | null }> {
  const row = {
    ...{ id: page.id, version: page.version, turn, drawing_version: drawingVersion },
    ...{ outcome, proposals },
  };
  if (text === null) {
    return { row: { ...row, text_page: null, text_source: null, flags: [] }, hash: null };
  }
  const { objectToken, size, contentHash, keyReference } = text.object;
  const [recorded] = await tx.query<{ object: string }>(
    'SELECT files.text_object_record($1, $2, $3, $4, $5, $6) AS object',
    [part, page.id, objectToken, size, contentHash, keyReference],
  );
  const hash = hashOf(purpose('text_page'), keyOf, { sha256: contentHash });
  const text_page = {
    ...{ id: text.id, object: recorded?.object, content_hash: bytea(hash) },
    raw_picture_hash: bytea(text.rawPictureHash),
    not_read_areas: text.notRead.length === 0 ? null : text.notRead,
    confidence: text.confidence,
  };
  const { source: text_source, toLookAt: region } = text;
  const flags = region === null ? [] : [{ kind: 'hidden_or_differing_text', region }];
  return { row: { ...row, text_page, text_source, flags }, hash };
}

const bytea = (bytes: Uint8Array): string => `\\x${Buffer.from(bytes).toString('hex')}`;
