import type { Client } from 'pg';
import { owners } from './roles.ts';
import type { Table } from './tables.ts';

/**
 * How many months lie ahead of the current one. The start profile makes three in every
 * migration run; the daily check speaks up when fewer than two are left.
 */
export const startProfile = { made: 3, alertBelow: 2 };

export interface Month {
  /** As `2027_01`: the end of the name of its table. */
  label: string;
  /** The smallest id of the month, and of the month after it. */
  from: string;
  to: string;
}

/**
 * The smallest version 7 identifier of a millisecond: its time in the first 48 bits and
 * nothing after it. `platform.uuid7_floor` gives the same value inside the database.
 */
export function floorOf(instant: Date): string {
  const hex = instant.getTime().toString(16).padStart(12, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8)}-0000-0000-000000000000`;
}

/** The month of `now` and the `ahead` months after it. A month is a UTC month. */
export function monthsFrom(now: Date, ahead: number): Month[] {
  const start = (offset: number): Date =>
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1));
  return Array.from({ length: ahead + 1 }, (_, offset) => {
    const first = start(offset);
    const month = String(first.getUTCMonth() + 1).padStart(2, '0');
    return {
      label: `${String(first.getUTCFullYear())}_${month}`,
      from: floorOf(first),
      to: floorOf(start(offset + 1)),
    };
  });
}

/**
 * Makes the monthly tables of one parent that are not there yet, in one transaction, as
 * the parent's owner, and returns their names. A new table is made beside the parent and
 * attached, which leaves the parent's readers and writers alone. Read by its own name it
 * is outside the parent's policies, so it gets forced row security and no right at all.
 */
export async function makeMonths(
  client: Client,
  { name, monthly }: Table,
  ahead: number,
  now: Date,
): Promise<string[]> {
  if (monthly === undefined) return [];
  const made: string[] = [];
  await client.query('BEGIN');
  try {
    const [schema = '', table = ''] = name.split('.');
    // Read by name: the login may not use the schema before it stands in for the owner.
    const { rows } = await client.query<{ owner: string; children: string[] }>(
      `SELECT pg_catalog.pg_get_userbyid(c.relowner) AS owner,
              ARRAY(SELECT k.relname::text FROM pg_catalog.pg_inherits h
                      JOIN pg_catalog.pg_class k ON k.oid = h.inhrelid
                     WHERE h.inhparent = c.oid) AS children
         FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relname = $2`,
      [schema, table],
    );
    const [parent] = rows;
    if (parent === undefined) throw new Error(`${name}: declared monthly and not in the database`);
    if (!owners.some((owner) => owner.name === parent.owner)) {
      throw new Error(`${name}: its owner is not an owner of roles.ts`);
    }
    await client.query(`SET LOCAL ROLE ${parent.owner}`);
    for (const { label, from, to } of monthsFrom(now, ahead)) {
      const child = `${table}_${label}`;
      if (parent.children.includes(child)) continue;
      const range = `${monthly.key} >= '${from}' AND ${monthly.key} < '${to}'`;
      await client.query(
        `CREATE TABLE ${schema}.${child}
           (LIKE ${name} INCLUDING DEFAULTS INCLUDING CONSTRAINTS INCLUDING GENERATED);
         -- With its range stated as a check, the attach takes it as proven and reads no row.
         ALTER TABLE ${schema}.${child} ADD CONSTRAINT ${child}_month CHECK (${range});
         ALTER TABLE ${schema}.${child} ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
         ALTER TABLE ${name} ATTACH PARTITION ${schema}.${child} FOR VALUES FROM ('${from}') TO ('${to}');
         ALTER TABLE ${schema}.${child} DROP CONSTRAINT ${child}_month;`,
      );
      made.push(`${schema}.${child}`);
    }
    await client.query('RESET ROLE');
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
  return made;
}

/** The month a monthly table holds, read from its two bounds, or null when it is not one month. */
export function monthOf(from: string, to: string): string | null {
  const instant = (id: string): Date | null => {
    const hex = id.replaceAll('-', '');
    return /^[0-9a-f]{12}0{20}$/.test(hex) ? new Date(Number.parseInt(hex.slice(0, 12), 16)) : null;
  };
  const [first, next] = [instant(from), instant(to)];
  if (first === null || next === null) return null;
  const [month] = monthsFrom(first, 0);
  return month?.from === from && month.to === to ? month.label : null;
}
