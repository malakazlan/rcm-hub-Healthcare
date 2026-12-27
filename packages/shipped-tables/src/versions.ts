import { asTablesOwner, type StepOptions } from '@rcm/schema';
import { readBundle } from './bundle.ts';

export type Loaded =
  /** `sha256` is the hash of the stored version: what its releaser confirms. */
  | { answer: 'loaded'; sha256: string }
  | { answer: 'not_a_bundle'; place: string; rule: string }
  /** The table has this version, as a draft or released: neither is replaced. */
  | { answer: 'exists' }
  /** The table has a higher version. */
  | { answer: 'not_higher' };

const releaseAnswers = [
  'released',
  'not_found',
  /** It is released already. */
  'not_draft',
  /** The one who prepared it. */
  'same_person',
  /** It has no list, or a list with no day. */
  'empty',
  /** The stored version is not the one whose hash was given. */
  'other_content',
] as const;
export type Released = (typeof releaseAnswers)[number];

export interface Release {
  version: number;
  /** The account of the second person. */
  releasedBy: string;
  /** The hash of the version as that person saw it. */
  sha256: string;
}

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
function person(account: string): string {
  if (!uuid.test(account)) throw new TypeError('the account is not an identifier');
  return account;
}

/**
 * Writes the version of a bundle as a draft with all its rows, or nothing. It takes the
 * address of the migration login and runs as the owner of tables: no other role may write
 * a shipped table. Who prepared it is stated by the caller, and cannot be changed later.
 */
export async function loadDraft(
  url: string,
  file: Uint8Array,
  preparedBy: string,
  options?: StepOptions,
): Promise<Loaded> {
  const preparer = person(preparedBy);
  const read = readBundle(file);
  if (!read.ok) return { answer: 'not_a_bundle', place: read.place, rule: read.rule };
  const { bundle, sha256 } = read;

  return await asTablesOwner(
    url,
    async (query): Promise<Loaded> => {
      const [there] = await query<{ highest: number | null; exists: boolean | null }>(
        `SELECT max(version) AS highest, bool_or(version = $2) AS exists
           FROM platform.operator_table_version WHERE operator_table = $1`,
        [bundle.table, bundle.version],
      );
      if (there?.exists === true) return { answer: 'exists' };
      if ((there?.highest ?? 0) > bundle.version) return { answer: 'not_higher' };

      const [added] = await query<{ id: string }>(
        `INSERT INTO platform.operator_table_version
           (operator_table, version, owner, source, applies_from, covers_from, covers_to, prepared_by, state)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'draft')
         RETURNING id`,
        [
          bundle.table,
          bundle.version,
          bundle.owner,
          bundle.source,
          bundle.appliesFrom,
          bundle.coversFrom,
          bundle.coversTo,
          preparer,
        ],
      );
      const lists = [added?.id, JSON.stringify(bundle.lists)];
      await query(
        `INSERT INTO platform.holiday_list (operator_table_version, item_key, year)
         SELECT $1, given."itemKey", given.year
           FROM pg_catalog.jsonb_to_recordset($2::jsonb) AS given ("itemKey" text, year integer)`,
        lists,
      );
      // Apart from the lists, because each day asks for the version of its list.
      await query(
        `INSERT INTO platform.holiday_list_day (holiday_list, observed_on)
         SELECT list.id, day.observed::date
           FROM pg_catalog.jsonb_to_recordset($2::jsonb) AS given (year integer, days jsonb)
           JOIN platform.holiday_list AS list
             ON list.operator_table_version = $1 AND list.year = given.year
          CROSS JOIN LATERAL pg_catalog.jsonb_array_elements_text(given.days) AS day (observed)`,
        lists,
      );
      const [stored] = await query<{ hash: string }>(
        'SELECT platform.operator_table_version_hash($1) AS hash',
        [added?.id],
      );
      if (stored?.hash !== sha256) throw new Error('what was stored is not what was read');
      return { answer: 'loaded', sha256 };
    },
    options,
  );
}

/**
 * Releases a draft of the holidays, for good. The database compares the hash with that of
 * its stored rows and refuses the one who prepared it. Both people are stated by callers,
 * so what is proved is that two identifiers differ, not that two people acted.
 */
export async function release(
  url: string,
  { version, releasedBy, sha256 }: Release,
  options?: StepOptions,
): Promise<Released> {
  const releaser = person(releasedBy);
  const [row] = await asTablesOwner(
    url,
    (query) =>
      query<{ answer: string }>(
        "SELECT platform.operator_table_release('holiday_list', $1, $2, $3) AS answer",
        [version, releaser, sha256],
      ),
    options,
  );
  const answer = releaseAnswers.find((known) => known === row?.answer);
  if (answer === undefined) throw new Error('the release gave no answer that is known');
  return answer;
}
