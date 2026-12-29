import { randomUUID } from 'node:crypto';
import { RefusedWith, type HandlerContext } from '@rcm/dispatcher';
import { hashOf, purpose, versionOf, type HashKeys } from '@rcm/keyed-hash';
import { chunkFile, ChunksMissing, type ChunkFile } from './chunk-file.ts';
import { FileServiceError } from './error.ts';
import { fileService } from './file-service.ts';
import type { UploadPorts } from './ports.ts';

const table = 'files.upload';
/** 8 MiB: the most that one chunk brings. */
const mostOfAChunk = 8_388_608;
/** Below this share of free bytes the quarantine takes no new upload. */
const leastFree = 0.15;

/** The bytes of a chunk as text: base64, in the one way of writing them. */
export const chunkText = {
  mostLength: Math.ceil(mostOfAChunk / 3) * 4,
  isRight: (text: string): boolean => {
    const bytes = Buffer.from(text, 'base64');
    return bytes.length > 0 && bytes.length <= mostOfAChunk && bytes.toString('base64') === text;
  },
};

interface OfUpload {
  practice: string;
  upload: string;
}

interface Row {
  practice_id: string;
  state: 'open' | 'complete' | 'expired' | 'cancelled';
  declared_size: string;
  bytes_stored: string;
  expires_at: Date;
  received_file_id: string | null;
  is_late: boolean;
}

/** What the function of the database says of a file that it was given. */
interface Receipt {
  outcome: 'received' | 'duplicate';
  earlier_received_at: Date | null;
  earlier_account: string | null;
  earlier_practice: string | null;
}

/** Thrown for a file that is not received: it takes the row of its sealed object back. */
class NotReceived extends Error {
  /** What the firm has already, or null when this file may not come in. */
  readonly earlier: Receipt | null;
  constructor(earlier: Receipt | null) {
    super('the file is not received');
    this.earlier = earlier;
  }
}

/** The upload as the database shows it to its own person, and only under its practice. */
async function seen({ practice, upload }: OfUpload, { query }: HandlerContext): Promise<Row> {
  const [row] = await query<Row>(
    `SELECT practice_id, state, declared_size, bytes_stored, expires_at, received_file_id,
            expires_at <= clock_timestamp() AS is_late
       FROM ${table} WHERE id = $1`,
    [upload],
  );
  if (row?.practice_id !== practice) throw new RefusedWith('not_found');
  return row;
}

/** The same, held until the transaction ends, and open. One that is over is not there. */
async function held(input: OfUpload, context: HandlerContext) {
  await context.takeLocks([{ table, ids: [input.upload] }]);
  const { state, declared_size, bytes_stored, is_late } = await seen(input, context);
  if (state !== 'open') throw new RefusedWith('not_found');
  return { declared: Number(declared_size), stored: Number(bytes_stored), isLate: is_late };
}

const end = (
  { query }: HandlerContext,
  upload: string,
  state: 'expired' | 'cancelled',
): Promise<unknown> =>
  query(`UPDATE ${table} SET state = $2, ended_at = clock_timestamp() WHERE id = $1`, [
    upload,
    state,
  ]);

/** Opens the job of the check of a file. Without it the file would never be read. */
async function queueCheck(
  { query }: HandlerContext,
  practice: string,
  file: string,
): Promise<void> {
  const [opened] = await query<{ answer: string }>(
    `SELECT answer
       FROM queue.job_open('file.check', false, ARRAY[$1::uuid], 'file.check', 'received_file', $2,
                           clock_timestamp(), 5::smallint)
      WHERE job IS NOT NULL`,
    [practice, file],
  );
  if (opened?.answer !== 'opened') throw new Error('the check of the file was not queued');
}

/** What the system says when a disk is full, or fails. Another try later can go well. */
const ofDisk = ['ENOSPC', 'EDQUOT', 'EIO'];
const isOfStorage = (error: unknown): boolean =>
  error instanceof FileServiceError
    ? error.reason === 'store_unavailable'
    : error instanceof Error && 'code' in error && ofDisk.includes(String(error.code));

/** The work of the operations of an upload. Each runs in the transaction of its act. */
export function uploads(ports: UploadPorts) {
  const { store, hashKeys, quarantine, acceptedHashes, logger } = ports;
  const files = fileService(ports);
  const fileOf = (upload: string): ChunkFile => chunkFile(quarantine.directory, upload);

  /** Leaves the removal of the chunks for after the commit: until then they may be needed. */
  function removeLater({ afterCommit }: HandlerContext, upload: string, op: string): void {
    afterCommit(async () => {
      try {
        await fileOf(upload).remove();
      } catch (error) {
        logger.error('upload.chunk_file_not_removed', error, { op });
      }
    });
  }

  /**
   * Work on the bytes. Four things that another try later can mend are told as busy: chunks
   * that are not in the quarantine, which the log names, a disk or a store that is full or
   * fails, which it names too, and keys that cannot be had. All else is thrown on.
   */
  async function onBytes<T>(op: string, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ChunksMissing) {
        logger.warn('upload.quarantine_missing', { op });
        throw new RefusedWith('busy');
      }
      if (error instanceof FileServiceError && error.reason === 'keys_unavailable') {
        throw new RefusedWith('busy');
      }
      if (isOfStorage(error)) {
        logger.warn('upload.storage_unavailable');
        throw new RefusedWith('busy');
      }
      throw error;
    }
  }

  async function hashKeysOf(firm: string, op: string): Promise<HashKeys> {
    const answer = await hashKeys.hashKeys(firm);
    if (answer.ok) return answer.keyOf;
    if (answer.reason === 'not_found') logger.warn('upload.firm_without_keys', { op });
    throw new RefusedWith('busy');
  }

  async function hasRoom({ query }: HandlerContext, size: number): Promise<boolean> {
    // First the sum, which lets one begin of the firm in at a time, and then the disk: bytes
    // that arrive in between are counted twice, and never not at all.
    const [row] = await query<{ bytes: string }>('SELECT files.upload_bytes_awaited() AS bytes');
    const space = await quarantine.space().catch(() => {
      throw new RefusedWith('busy');
    });
    // Written so that a number that is none leaves no room.
    return space.free >= leastFree * space.size && Number(row?.bytes) + size <= space.free;
  }

  return {
    begin: async (input: { practice: string; declared_size: number }, context: HandlerContext) => {
      const { practice, declared_size } = input;
      if (!(await hasRoom(context, declared_size))) {
        await context.audit({ practice, detail: { declared_size, outcome: 'refused' } });
        const answer = { outcome: 'refused', reason: 'storage_full' } as const;
        context.made(answer);
        return answer;
      }
      const [row] = await context.query<{ id: string; expires_at: Date }>(
        `INSERT INTO ${table} (practice_id, declared_size) VALUES ($1, $2)
         RETURNING id, expires_at`,
        [practice, declared_size],
      );
      if (row === undefined) throw new Error('an upload was not inserted');
      await context.audit({
        practice,
        record: { type: 'upload', id: row.id },
        detail: { declared_size, outcome: 'begun' },
      });
      const expires_at = row.expires_at.toISOString();
      const answer = { outcome: 'begun', upload: row.id, expires_at } as const;
      context.made(answer);
      return answer;
    },

    chunk: async (input: OfUpload & { offset: number; bytes: string }, context: HandlerContext) => {
      const { upload, offset } = input;
      const { declared, stored, isLate } = await held(input, context);
      if (isLate) {
        await end(context, upload, 'expired');
        const answer = { outcome: 'expired' } as const;
        context.made(answer);
        return answer;
      }
      if (offset !== stored) throw new RefusedWith('conflict');
      const bytes = Buffer.from(input.bytes, 'base64');
      const bytes_stored = offset + bytes.length;
      if (bytes_stored > declared) {
        await end(context, upload, 'cancelled');
        removeLater(context, upload, 'file.upload.chunk');
        const answer = { outcome: 'cancelled', reason: 'over_declared_size' } as const;
        context.made(answer);
        return answer;
      }
      // First the bytes, then the row: a row never counts what is not on the disk.
      await onBytes('file.upload.chunk', () => fileOf(upload).write(offset, bytes));
      await context.query(`UPDATE ${table} SET bytes_stored = $2 WHERE id = $1`, [
        upload,
        bytes_stored,
      ]);
      const answer = { outcome: 'stored', bytes_stored } as const;
      context.made(answer);
      return answer;
    },

    view: async (input: OfUpload, context: HandlerContext) => {
      const row = await seen(input, context);
      await context.audit({
        practice: input.practice,
        record: { type: 'upload', id: input.upload },
      });
      return {
        state: row.state,
        bytes_stored: Number(row.bytes_stored),
        declared_size: Number(row.declared_size),
        expires_at: row.expires_at.toISOString(),
        received_file: row.received_file_id,
      };
    },

    complete: async (input: OfUpload & { file_name: string }, context: HandlerContext) => {
      const op = 'file.upload.complete';
      const { practice, upload, file_name } = input;
      const { accountId, firmId, everyPractice, practices } = context.principal;
      const { declared: size, stored, isLate } = await held(input, context);
      const record = { type: 'upload', id: upload };
      if (isLate) {
        await end(context, upload, 'expired');
        const answer = { outcome: 'expired' } as const;
        await context.audit({ practice, record, detail: answer });
        context.made(answer);
        return answer;
      }
      if (stored !== size) throw new RefusedWith('conflict');

      const keyOf = await hashKeysOf(firmId, op);
      const file = randomUUID();
      /** All that makes the file a received one. What fails in it takes the whole of it back. */
      const receive = async (inner: HandlerContext): Promise<void> => {
        const { id, location, contentHash } = await files.storeObject(
          inner,
          {
            owner: { type: 'received_file', id: file },
            practice: null,
            actor: { user: accountId },
          },
          fileOf(upload).read(size),
        );
        try {
          if (acceptedHashes?.has(Buffer.from(contentHash).toString('hex')) === false) {
            throw new NotReceived(null);
          }
          const keyed = hashOf(purpose('file_content'), keyOf, { sha256: contentHash });
          const [receipt] = await inner.query<Receipt>(
            `SELECT outcome, earlier_received_at, earlier_account, earlier_practice
               FROM files.receive_file($1, $2, $3, $4, $5, $6, $7)`,
            [upload, file, id, keyed, contentHash, size, file_name],
          );
          if (receipt?.outcome !== 'received') throw new NotReceived(receipt ?? null);
          await inner.query(
            `UPDATE ${table}
                SET state = 'complete', ended_at = clock_timestamp(), received_file_id = $2
              WHERE id = $1`,
            [upload, file],
          );
          await queueCheck(inner, practice, file);
          await inner.audit({
            practice,
            record: { type: 'received_file', id: file },
            // The trail outlives the file, so its hash is the keyed one (SR-P4-047). The first
            // byte is the version of the key, which stands beside it.
            contentHash: keyed.subarray(1),
            detail: { size, outcome: 'received', hash_key_version: versionOf(keyed) },
          });
        } catch (error) {
          // The row of the object goes with this attempt, and so do its bytes. The error that
          // is on its way is the one to tell.
          await store.delete(location).catch((failure: unknown) => {
            logger.error('upload.object_not_removed', failure, { op });
          });
          throw error;
        }
      };

      try {
        await onBytes(op, () => context.attempt(receive));
      } catch (error) {
        if (!(error instanceof NotReceived)) throw error;
        const { earlier } = error;
        const outcome = earlier === null ? ('not_accepted' as const) : ('duplicate' as const);
        await end(context, upload, 'cancelled');
        await context.audit({ practice, record, detail: { size, outcome } });
        context.made({ outcome });
        removeLater(context, upload, op);
        if (earlier === null) return { outcome, reason: 'not_demonstration_file' as const };
        const { earlier_practice: of, earlier_received_at: at, earlier_account: by } = earlier;
        // When it came and from whom is for one who works for the practice it came for.
        const mayKnow = of !== null && (everyPractice || practices.includes(of));
        return mayKnow && at !== null && by !== null
          ? { outcome, received_at: at.toISOString(), by }
          : { outcome };
      }

      const answer = { outcome: 'received', received_file: file } as const;
      context.made(answer);
      removeLater(context, upload, op);
      return answer;
    },

    cancel: async (input: OfUpload, context: HandlerContext) => {
      const { practice, upload } = input;
      await held(input, context);
      await end(context, upload, 'cancelled');
      await context.audit({ practice, record: { type: 'upload', id: upload } });
      const answer = { outcome: 'cancelled' } as const;
      context.made(answer);
      removeLater(context, upload, 'file.upload.cancel');
      return answer;
    },
  };
}
