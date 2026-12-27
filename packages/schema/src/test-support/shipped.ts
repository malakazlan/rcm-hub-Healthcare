import type { Client } from 'pg';
import { connected } from './client.ts';

const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;
/** Three invented people of the operator. */
export const [owner, preparer, releaser] = [uuid('01'), uuid('02'), uuid('03')];

export interface Draft {
  table?: string;
  version: number;
  source?: string;
  appliesFrom?: string;
  covers?: [string, string] | null;
  lists?: { year: number; key?: string; days: string[] }[];
}

/** The federal holidays on the day observed (public facts): twelve dates fall in 2027. */
export const federal = [
  {
    year: 2027,
    days: [
      '2027-01-01',
      '2027-01-18',
      '2027-02-15',
      '2027-05-31',
      '2027-06-18',
      '2027-07-05',
      '2027-09-06',
      '2027-10-11',
      '2027-11-11',
      '2027-11-25',
      '2027-12-24',
    ],
  },
  {
    year: 2028,
    days: [
      '2027-12-31',
      '2028-01-17',
      '2028-02-21',
      '2028-05-29',
      '2028-06-19',
      '2028-07-04',
      '2028-09-04',
      '2028-10-09',
      '2028-11-10',
      '2028-11-23',
      '2028-12-25',
    ],
  },
  {
    year: 2029,
    days: [
      '2029-01-01',
      '2029-01-15',
      '2029-02-19',
      '2029-05-28',
      '2029-06-19',
      '2029-07-04',
      '2029-09-03',
      '2029-10-08',
      '2029-11-12',
      '2029-11-22',
      '2029-12-25',
    ],
  },
];

/** Work as the owner of tables, through the login that a release writes as. It stays. */
export const asOwner = <T>(url: string, work: (client: Client) => Promise<T>): Promise<T> =>
  connected(url, async (client) => {
    await client.query('SET ROLE rcm_owner_tables');
    return await work(client);
  });

/** Adds a draft by plain SQL and gives its id. */
export async function addDraft(
  client: Client,
  {
    table = 'holiday_list',
    version,
    source = 'an invented source',
    appliesFrom = '2026-12-01',
    covers = ['2027-01-01', '2029-12-31'],
    lists = federal,
  }: Draft,
): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO platform.operator_table_version
       (operator_table, version, owner, source, applies_from, covers_from, covers_to, prepared_by, state)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'draft') RETURNING id`,
    [
      table,
      version,
      owner,
      source,
      appliesFrom,
      covers?.[0] ?? null,
      covers?.[1] ?? null,
      preparer,
    ],
  );
  const id = rows[0]?.id ?? '';
  for (const { year, key = `year_${String(year)}`, days } of lists) {
    const { rows: added } = await client.query<{ id: string }>(
      `INSERT INTO platform.holiday_list (operator_table_version, item_key, year)
       VALUES ($1, $2, $3) RETURNING id`,
      [id, key, year],
    );
    await client.query(
      `INSERT INTO platform.holiday_list_day (holiday_list, observed_on)
       SELECT $1, unnest($2::date[])`,
      [added[0]?.id, days],
    );
  }
  return id;
}

export const hashOf = async (client: Client, id: string): Promise<string> => {
  const { rows } = await client.query<{ hash: string }>(
    'SELECT platform.operator_table_version_hash($1) AS hash',
    [id],
  );
  return rows[0]?.hash ?? '';
};

/** What the release function answers for a version of the holidays. */
export async function release(
  client: Client,
  version: number,
  by: string | null,
  hash: string | null,
): Promise<string> {
  const { rows } = await client.query<{ answer: string }>(
    `SELECT platform.operator_table_release('holiday_list', $1, $2, $3) AS answer`,
    [version, by, hash],
  );
  return rows[0]?.answer ?? '';
}

/** Adds a version and releases it with its own hash. */
export async function addReleased(client: Client, draft: Draft): Promise<string> {
  const id = await addDraft(client, draft);
  const answer = await release(client, draft.version, releaser, await hashOf(client, id));
  if (answer !== 'released') throw new Error(`the version was not released: ${answer}`);
  return id;
}
