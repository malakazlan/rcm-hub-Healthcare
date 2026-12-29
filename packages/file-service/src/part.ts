import type { DocumentKind, RestrictedKind } from '@rcm/catalogue';
import { RefusedWith, type HandlerContext } from '@rcm/dispatcher';

/** A document as its gate in the database shows it to a member of the staff. */
interface Row {
  id: string;
  practice_id: string | null;
  received_file_id: string | null;
  number: number;
  document_kind: DocumentKind | null;
  restricted_kind: RestrictedKind | null;
  is_protected: boolean;
  state: string;
  reason: string | null;
  page_count: number | null;
  file_name: string | null;
  received_at: Date;
  origin: string;
  version: number;
  kind_state: 'proposed' | 'confirmed' | 'corrected' | null;
  kind_confidence: string | null;
}

export interface OfPart {
  /** Null for a document of the firm. */
  practice: string | null;
  part: string;
}

/** The document under the practice that its caller names. One that is hidden is not there. */
export async function partSeen(
  { practice, part }: OfPart,
  { query }: Pick<HandlerContext, 'query'>,
): Promise<Row> {
  const [row] = await query<Row>(
    `SELECT id, practice_id, received_file_id, number, document_kind, restricted_kind, is_protected,
            state, reason, page_count, file_name, received_at, origin, version, kind_state, kind_confidence
       FROM files.part_open($1)`,
    [part],
  );
  if (row?.practice_id !== practice) throw new RefusedWith('not_found');
  return row;
}

/**
 * The event of an act on a document. A record of an event is one of a practice, so a document
 * of the firm is named beside what the event tells.
 */
export const eventOf = (
  { practice, part }: OfPart,
  detail: Record<string, string | number | boolean | null>,
) =>
  practice === null
    ? { detail: { part, ...detail } }
    : { practice, record: { type: 'part', id: part }, detail };

export async function openPart(input: OfPart, context: HandlerContext) {
  const row = await partSeen(input, context);
  const { document_kind: kind, restricted_kind } = row;
  await context.audit(eventOf(input, { kind, restricted_kind }));
  return {
    id: row.id,
    practice: row.practice_id,
    received_file: row.received_file_id,
    number: row.number,
    kind,
    restricted_kind,
    is_protected: row.is_protected,
    state: row.state,
    reason: row.reason,
    page_count: row.page_count,
    file_name: row.file_name,
    received_at: row.received_at.toISOString(),
    origin: row.origin,
    version: row.version,
    kind_state: row.kind_state,
    kind_confidence: row.kind_confidence === null ? null : Number(row.kind_confidence),
  };
}

interface Wanted {
  /** Null for the documents of the firm. */
  practice: string | null;
  states?: string[] | undefined;
  kinds?: string[] | undefined;
  after?: string | undefined;
  limit: number;
}

type Listed = Pick<
  Row,
  | 'id'
  | 'practice_id'
  | 'document_kind'
  | 'restricted_kind'
  | 'state'
  | 'reason'
  | 'page_count'
  | 'received_at'
  | 'origin'
>;

export async function listParts(wanted: Wanted, { query, audit }: HandlerContext) {
  const { practice, states = null, kinds = null, after = null, limit } = wanted;
  const rows = await query<Listed>(
    `SELECT id, practice_id, document_kind, restricted_kind, state, reason, page_count, received_at, origin
       FROM files.parts_list($1, $2, $3, $4, $5)`,
    [practice, states, kinds, after, limit],
  );
  const [counted] = await query<{ count: string }>(
    'SELECT files.parts_count($1, $2, $3) AS count',
    [practice, states, kinds],
  );
  if (counted === undefined) throw new Error('the documents were not counted');
  const count = Number(counted.count);
  const detail = { parts: rows.map(({ id }) => id), count };
  await audit(practice === null ? { detail } : { practice, detail });
  return {
    parts: rows.map(({ practice_id, document_kind, received_at, ...row }) => ({
      ...row,
      practice: practice_id,
      kind: document_kind,
      received_at: received_at.toISOString(),
    })),
    count,
  };
}
