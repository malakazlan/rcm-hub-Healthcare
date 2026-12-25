/**
 * The one place that locks rows. An operation names the rows it will change, by table and
 * id; the helper takes them in the one order of the product, so that two transactions can
 * wait for each other and never stop each other. A lock clause written anywhere else
 * fails the build.
 */

/** Where a table stands in the lock order: its place, then its position inside the place. */
export interface LockPlace {
  place: number;
  within: number;
}

/** What the helper reads of a table declaration. */
export interface Lockable {
  /** With its schema, as `billing.claim`. */
  name: string;
  lockPlace?: LockPlace;
}

/** `update` keeps writers out and lets the check of a foreign key through. */
export type LockMode = 'update' | 'share';

export interface LockRequest {
  table: string;
  ids: readonly string[];
  /** The strongest mode the transaction will need on these rows. Default: `update`. */
  mode?: LockMode;
}

/** The rows of a table that exist and are held, whether this request took them or an earlier one. */
export interface Locked {
  table: string;
  ids: string[];
}

/** What the helper needs of a database connection inside a transaction. */
export interface LockClient {
  query: (config: { text: string; values: unknown[] }) => Promise<{ rows: unknown[] }>;
}

/**
 * What one transaction has taken so far. With a record the helper throws when a request
 * breaks the order; the owner of a transaction makes one for it in test builds. It knows
 * nothing of savepoints: after a rollback to one, the owner starts a new record.
 */
export interface LockRecord {
  last: { table: string; place: LockPlace } | null;
  rows: Map<string, LockMode>;
  /** A request is on its way: a second one would be tested against an old record. */
  taking: boolean;
}

export const lockRecord = (): LockRecord => ({ last: null, rows: new Map(), taking: false });

/** The job's own row: the last lock of a transaction. */
const lastPlace = 8;
// The names the table declarations allow, and nothing that could end a statement.
const tableName = /^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// The only lock clauses of the product. The strongest row lock is never asked for: it
// would make the foreign-key check of another transaction wait for a row we hold.
const clauses: Record<LockMode, string> = { update: 'FOR NO KEY UPDATE', share: 'FOR SHARE' };

interface Ranked {
  table: string;
  place: LockPlace;
  mode: LockMode;
  ids: string[];
}

const said = ({ table, place }: Pick<Ranked, 'table' | 'place'>): string =>
  `${table} (place ${String(place.place)}, position ${String(place.within)})`;

const before = (a: Ranked, b: Ranked): number =>
  a.place.place - b.place.place || a.place.within - b.place.within || (a.table < b.table ? -1 : 1);

export function lockHelper(tables: Lockable[]): {
  /** Every table that may be locked, in the order its rows are taken. */
  order: string[];
  takeLocks: (
    client: LockClient,
    requests: LockRequest[],
    record?: LockRecord,
  ) => Promise<Locked[]>;
} {
  const places = new Map<string, LockPlace>();
  for (const { name, lockPlace } of tables) {
    if (!tableName.test(name)) throw new Error(`"${name}" is not a table name`);
    if (lockPlace !== undefined) places.set(name, lockPlace);
  }

  /** The request by table in the lock order, or a refusal before anything is taken. */
  function ranked(requests: LockRequest[]): Ranked[] {
    const seen = new Set<string>();
    const sorted = requests.map(({ table, ids, mode = 'update' }): Ranked => {
      const place = places.get(table);
      if (place === undefined) throw new Error(`${table} has no place in the lock order`);
      if (seen.has(table)) throw new Error(`${table} is named twice in one request`);
      seen.add(table);
      const lower = ids.map((id) => id.toLowerCase());
      if (!lower.every((id) => uuid.test(id))) throw new Error(`${table}: an id is not a uuid`);
      return { table, place, mode, ids: [...new Set(lower)].sort() };
    });
    return sorted.filter(({ ids }) => ids.length > 0).sort(before);
  }

  /** The rows of one table that the transaction does not hold yet, or a refusal. */
  function fresh(ask: Ranked, { last, rows }: LockRecord): string[] {
    const ids = ask.ids.filter((id) => {
      const held = rows.get(`${ask.table} ${id}`);
      if (held === 'share' && ask.mode === 'update') {
        throw new Error(
          `${ask.table} ${id} is held shared and asked again in the mode update: ask the strongest mode the first time`,
        );
      }
      return held === undefined;
    });
    if (ids.length === 0 || last === null) return ids;
    if (last.place.place >= lastPlace) {
      throw new Error(
        `${ask.table} is asked after the last place: the lock of place ${String(lastPlace)} is the last of a transaction`,
      );
    }
    if (last.table === ask.table) {
      throw new Error(
        `${ask.table} is asked a second time for other rows: the rows of one table are taken in one request`,
      );
    }
    if (before(ask, { ...ask, ...last }) < 0) {
      throw new Error(
        `${said(ask)} is asked after ${said(last)}: locks are taken in ascending place`,
      );
    }
    return ids;
  }

  const take = async (
    client: LockClient,
    { table, mode }: Ranked,
    ids: string[],
  ): Promise<string[]> => {
    const { rows } = await client.query({
      text: `SELECT id FROM ${table} WHERE id = ANY($1::uuid[]) ORDER BY id ${clauses[mode]}`,
      values: [ids],
    });
    return rows.map((row) => String((row as { id: unknown }).id));
  };

  return {
    order: [...places]
      .map(([table, place]): Ranked => ({ table, place, mode: 'update', ids: [] }))
      .sort(before)
      .map(({ table }) => table),

    async takeLocks(client, requests, record) {
      const wanted = ranked(requests);
      if (record === undefined) {
        const locked: Locked[] = [];
        for (const ask of wanted)
          locked.push({ table: ask.table, ids: await take(client, ask, ask.ids) });
        return locked;
      }
      if (record.taking) {
        throw new Error('a request is asked while another is being taken: await each takeLocks');
      }
      record.taking = true;
      try {
        // The whole request is tested before its first statement: a refusal takes nothing.
        const plan = wanted.map((ask) => ({ ask, ids: fresh(ask, record) }));
        for (const { ask, ids } of plan) {
          if (ids.length === 0) continue;
          const found = await take(client, ask, ids);
          record.last = { table: ask.table, place: ask.place };
          for (const id of found) record.rows.set(`${ask.table} ${id}`, ask.mode);
        }
        // Held now, by this request or an earlier one: the same answer as without a record.
        return wanted.map(({ table, ids }) => ({
          table,
          ids: ids.filter((id) => record.rows.has(`${table} ${id}`)),
        }));
      } finally {
        record.taking = false;
      }
    },
  };
}
