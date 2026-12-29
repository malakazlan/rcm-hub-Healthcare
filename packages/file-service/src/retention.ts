import { documentKinds, type DocumentKind } from '@rcm/catalogue';
import { DatabaseError } from '@rcm/data';
import { RefusedWith, type HandlerContext } from '@rcm/dispatcher';

/**
 * What the database says of a period that it does not take: it is not longer than the one in
 * force, or another person changed it at the same moment.
 */
const conflicts: readonly (string | null)[] = [
  'not_longer',
  'retention_two_people',
  'retention_rule_in_force_once',
  'retention_rule_version_once',
];

interface Longer {
  kind: DocumentKind;
  years: number;
}

/** Makes the period of a kind of document longer, at once. A shorter one needs two people. */
export async function lengthen({ kind, years }: Longer, { query, audit, made }: HandlerContext) {
  const [longer] = await query<{ version_number: number; was: number }>(
    'SELECT version_number, was FROM files.retention_lengthen($1, $2)',
    [kind, years],
  ).catch((error: unknown) => {
    const isConflict = error instanceof DatabaseError && conflicts.includes(error.constraint);
    throw isConflict ? new RefusedWith('conflict') : error;
  });
  if (longer === undefined) throw new Error('the period was not made longer');
  const { version_number: version, was } = longer;
  await audit({ detail: { kind, years, was, lengthened: true } });
  made({ version, was });
  return { version, was };
}

interface Version {
  document_kind: DocumentKind;
  version_number: number;
  years: number;
  previous_years: number | null;
  changed_by: string | null;
  change_request_id: string | null;
  in_force_from: Date | null;
  state: 'waiting' | 'in_force' | 'cancelled' | 'replaced';
}

/** How long the firm keeps each kind, or the one that is named, with every version. */
export async function listPeriods(
  { kind }: { kind?: DocumentKind | undefined },
  { query, principal }: HandlerContext,
) {
  const versions = await query<Version>(
    `SELECT document_kind, version_number, years, previous_years, changed_by, change_request_id,
            in_force_from, state
       FROM files.retention_versions($1)`,
    [kind ?? null],
  );
  const periods = await query<{ kind: DocumentKind; years: number }>(
    `SELECT k.kind, files.retention_years($1, k.kind) AS years
       FROM unnest($2::text[]) WITH ORDINALITY AS k (kind, place) ORDER BY k.place`,
    [principal.firmId, kind === undefined ? documentKinds : [kind]],
  );
  return {
    periods: periods.map((period) => ({
      ...period,
      confirmed: versions.some(
        ({ document_kind, state, change_request_id }) =>
          document_kind === period.kind && state === 'in_force' && change_request_id !== null,
      ),
    })),
    versions: versions.map(
      ({ document_kind, version_number, change_request_id, in_force_from, ...version }) => ({
        ...version,
        kind: document_kind,
        version: version_number,
        confirmed: change_request_id !== null,
        in_force_from: in_force_from?.toISOString() ?? null,
      }),
    ),
  };
}

interface Due {
  kind: DocumentKind;
  due: string;
  held: string;
  oldest_due: string | null;
  confirmed: boolean;
}

/** What is due for erasure, by kind and count, and what a hold keeps back of it. */
export async function listDue(_input: object, { query }: HandlerContext) {
  const rows = await query<Due>(
    `SELECT document_kind AS kind, due_count AS due, held_count AS held, oldest_due::text AS oldest_due, confirmed
       FROM files.erasure_due()`,
  );
  return {
    // Nothing erases by itself while no firm can confirm its periods (FR-P4-107).
    erasure_runs: false as const,
    kinds: rows.map(({ due, held, ...row }) => ({ ...row, due: Number(due), held: Number(held) })),
  };
}
