import { createHash, randomBytes } from 'node:crypto';
import type { DocumentKind } from '@rcm/catalogue';
import { DatabaseError } from '@rcm/data';
import { RefusedWith, type HandlerContext } from '@rcm/dispatcher';
import { hashOf, isHashOf, purpose } from '@rcm/keyed-hash';
import { FileServiceError } from './error.ts';
import { fileService } from './file-service.ts';
import { eventOf, type OfPart } from './part.ts';
import type { Place, UploadPorts } from './ports.ts';

/** How long a ticket can be used (FR-P3-147). */
const lifetime = '60 seconds';

/** Why nothing is given. It is for the event: the route tells one like the other. */
export const downloadCauses = [
  'location',
  'withheld',
  'used',
  'expired',
  'unknown',
  'hidden',
  'integrity',
] as const;
type Cause = (typeof downloadCauses)[number];

/** By the kind of a file: the ending of its name, and its type. */
const forms: Readonly<Record<string, readonly [ending: string, type: string]>> = {
  pdf: ['pdf', 'application/pdf'],
  png: ['png', 'image/png'],
  jpeg: ['jpg', 'image/jpeg'],
  tiff: ['tiff', 'image/tiff'],
  csv: ['csv', 'text/csv'],
  xlsx: ['xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
};
const formOf = (fileKind: string | null) =>
  forms[fileKind ?? ''] ?? (['bin', 'application/octet-stream'] as const);

/** Eight characters by which a downloaded file and its events are found: the random end of the ticket's id. */
const referenceOf = (ticket: string): string => ticket.slice(-8);

/** Made of the kind and the day in UTC, and of nothing that anybody gave (FR-P4-084). */
const nameOf = (kind: DocumentKind | null, ticket: string, fileKind: string | null): string => {
  const day = new Date().toISOString().slice(0, 10).replaceAll('-', '');
  return `${kind ?? 'document'}-${day}-${referenceOf(ticket)}.${formOf(fileKind)[0]}`;
};

/** 32 bytes as text, in the one way of writing them. */
export const ticketText = {
  isRight: (text: string): boolean =>
    /^[A-Za-z0-9_-]{43}$/.test(text) &&
    Buffer.from(text, 'base64url').toString('base64url') === text,
};

const sha256 = (bytes: Uint8Array): Buffer => createHash('sha256').update(bytes).digest();
/** The start of a keyed hash, after the version of its key. */
const shortOf = (keyed: Uint8Array): string => Buffer.from(keyed.subarray(1, 5)).toString('hex');

/** A document as a download needs it. */
interface Wanted {
  practice_id: string | null;
  object: string;
  content_hash: Uint8Array;
  file_kind: string | null;
  document_kind: DocumentKind | null;
  is_ready: boolean;
}

/** The document under the practice that its caller names, for one who may take it away. */
async function wantedPart({ practice, part }: OfPart, { query }: HandlerContext): Promise<Wanted> {
  const [row] = await query<Wanted>(
    `SELECT practice_id, object, content_hash, file_kind, document_kind, is_ready
       FROM files.part_download($1)`,
    [part],
  );
  if (row?.practice_id !== practice) throw new RefusedWith('not_found');
  return row;
}

/** What the database says of a ticket that is used. Of an unknown one it says nothing else. */
interface Use {
  outcome: 'taken' | Extract<Cause, 'used' | 'expired' | 'unknown' | 'hidden'>;
  ticket: string | null;
  part: string | null;
  file_hash: Uint8Array | null;
  content_hash: Uint8Array | null;
  object: string | null;
  file_kind: string | null;
  document_kind: DocumentKind | null;
}

/** What the server tells of a file that it has verified and is about to send. */
interface Sent extends OfPart {
  reference: string;
  hash_short: string;
  size: number;
}

/** The work of the operations of a download. Each runs in the transaction of its act. */
export function downloads(ports: UploadPorts) {
  const { hashKeys, whereFrom } = ports;
  const files = fileService(ports);

  /** Whether the caller is in the United States. What is not known is not there (SR-P2-041). */
  function isAtHome(): boolean {
    let place: Place;
    try {
      place = whereFrom();
    } catch {
      place = 'unknown';
    }
    return place === 'us';
  }

  return {
    ticket: async (input: OfPart, context: HandlerContext) => {
      const refused = async (cause: Cause) => {
        const answer = { outcome: 'refused', cause } as const;
        await context.audit(eventOf(input, answer));
        context.made(answer);
        return answer;
      };
      const { part } = input;
      const { object, content_hash, document_kind, file_kind, is_ready } = await wantedPart(
        input,
        context,
      );
      // After the document, so that no event names one that its caller may not see.
      if (!isAtHome()) return refused('location');
      if (!is_ready) throw new RefusedWith('conflict');
      const [stored] = await context.query<{ state: string }>(
        'SELECT state FROM files.stored_object WHERE id = $1',
        [object],
      );
      if (stored?.state !== 'stored') return refused('withheld');

      const firmKeys = await hashKeys.hashKeys(context.principal.firmId);
      if (!firmKeys.ok) throw new RefusedWith('busy');
      const keyed = hashOf(purpose('file_content'), firmKeys.keyOf, { sha256: content_hash });
      // It is in the answer and in no other place: here its hash is all that is kept.
      const bytes = randomBytes(32);
      const [row] = await context
        .query<{ ticket: string; expires_at: Date }>(
          'SELECT ticket, expires_at FROM files.ticket_issue($1, $2, $3, $4::interval)',
          [part, sha256(bytes), keyed, lifetime],
        )
        .catch((error: unknown) => {
          // Hidden, or no longer ready, since it was read above.
          const answer = error instanceof DatabaseError && error.constraint;
          throw answer === 'not_found' || answer === 'conflict' ? new RefusedWith(answer) : error;
        });
      if (row === undefined) throw new Error('a ticket was not issued');
      await context.audit({
        ...eventOf(input, { outcome: 'issued', hash_short: shortOf(keyed) }),
        records: [{ type: 'ticket', id: row.ticket }],
      });
      context.made({ outcome: 'issued' });
      return {
        outcome: 'issued' as const,
        ticket: bytes.toString('base64url'),
        expires_at: row.expires_at.toISOString(),
        name: nameOf(document_kind, row.ticket, file_kind),
      };
    },

    take: async (input: { practice: string | null; ticket: string }, context: HandlerContext) => {
      const { practice } = input;
      /** Tells of the use, with the document and the ticket as far as they are known. */
      const told = async (use: Partial<Use>, how: { outcome: string; cause?: Cause }) => {
        const { part, ticket, file_hash } = use;
        const detail = { ...how, ...(file_hash && { hash_short: shortOf(file_hash) }) };
        await context.audit({
          ...(part
            ? eventOf({ practice, part }, detail)
            : { ...(practice && { practice }), detail }),
          ...(ticket && { records: [{ type: 'ticket', id: ticket }] }),
        });
        context.made(how);
      };
      const refused = async (cause: Cause, use: Partial<Use> = {}) => {
        const answer = { outcome: 'refused', cause } as const;
        await told(use, answer);
        return answer;
      };

      if (!isAtHome()) return refused('location');
      const [use] = await context.query<Use>(
        `SELECT outcome, ticket, part, file_hash, content_hash, object, file_kind, document_kind
           FROM files.ticket_take($1, $2)`,
        [practice, sha256(Buffer.from(input.ticket, 'base64url'))],
      );
      if (use === undefined) throw new Error('nothing was said of a ticket');
      if (use.outcome !== 'taken') return refused(use.outcome, use);
      const { ticket, part, object, file_hash, content_hash, file_kind, document_kind } = use;
      if (!ticket || !part || !object || !file_hash || !content_hash) {
        throw new Error('a ticket was used and its document is not told');
      }

      let bytes: AsyncIterable<Uint8Array>;
      try {
        bytes = await files.openObject(context, object, { user: context.principal.accountId });
      } catch (error) {
        const reason = error instanceof FileServiceError ? error.reason : null;
        if (reason === 'withheld') return refused('withheld', use);
        // Both take the use of the ticket back.
        if (reason === 'keys_unavailable') throw new RefusedWith('busy');
        if (reason === 'not_found') throw new RefusedWith('not_found');
        throw error;
      }
      const firmKeys = await hashKeys.hashKeys(context.principal.firmId);
      if (!firmKeys.ok) throw new RefusedWith('busy');
      const held = { sha256: content_hash };
      const [stored] = await context.query<{ is_same: boolean }>(
        'SELECT content_hash = $2 AS is_same FROM files.stored_object WHERE id = $1',
        [object, content_hash],
      );
      // The bytes are held to the hash of the object as they are read: here, that this is the
      // hash of the document, and that of the ticket too.
      const isOfTicket = isHashOf(file_hash, purpose('file_content'), firmKeys.keyOf, held);
      if (!isOfTicket || stored?.is_same !== true) {
        return { ...(await refused('integrity', use)), part, object };
      }
      await told(use, { outcome: 'taken' });
      return {
        outcome: 'taken' as const,
        part,
        object,
        name: nameOf(document_kind, ticket, file_kind),
        content_type: formOf(file_kind)[1],
        reference: referenceOf(ticket),
        hash_short: shortOf(file_hash),
        bytes,
      };
    },

    /** Records the download, and asks for the document once more, before the first byte goes. */
    send: async (input: Sent, context: HandlerContext) => {
      const { reference, hash_short, size } = input;
      await wantedPart(input, context);
      await context.audit(eventOf(input, { reference, hash_short, size }));
      return {};
    },

    /**
     * Withholds the object of a document whose bytes were found changed (FR-P4-081). The
     * document itself is not asked for: hidden meanwhile, its object is changed all the same.
     */
    withhold: async (input: OfPart & { object: string }, context: HandlerContext) => {
      const { practice, part, object } = input;
      const table = 'files.stored_object';
      await context.takeLocks([{ table, ids: [object] }]);
      const [row] = await context.query<{ state: string }>(
        `SELECT state FROM ${table} WHERE id = $1 AND practice_id IS NOT DISTINCT FROM $2`,
        [object, practice],
      );
      if (row === undefined) throw new RefusedWith('not_found');
      const isStored = row.state === 'stored';
      if (isStored) {
        await context.query(`UPDATE ${table} SET state = 'withheld' WHERE id = $1`, [object]);
      }
      await context.audit(eventOf(input, { outcome: isStored ? 'withheld' : 'was_withheld' }));
      context.made({ part });
      return {};
    },
  };
}
