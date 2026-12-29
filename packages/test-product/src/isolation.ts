import { DatabaseError, openDatabase, type Principal, type Transaction } from '@rcm/data';
import type { Login, Table } from '@rcm/schema';
import type { Pooler, Server } from '@rcm/test-db';
import type { Caller } from './cast.ts';
import { literal, type Described, type Place, type Seeded, type Value } from './rows.ts';

export const probes = ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8', 'P9'] as const;
export type Probe = (typeof probes)[number];

/** What was done for one table. */
export interface Line {
  table: string;
  rows: number;
  callers: number;
  /** For each probe, how often it ran and how often it could not be run for this table. */
  probes: Record<Probe, { ran: number; notApplicable: number }>;
  milliseconds: number;
}

export interface Setting {
  server: Server;
  database: string;
  /** It gives the application one server connection, so that every caller follows another on it. */
  pooler: Pooler;
  /** Every declared table. */
  tables: Table[];
  /** The tables to probe, when not all. */
  only?: string[];
  logins: Login[];
  seeded: Seeded;
  places: Place[];
  callers: Caller[];
  /**
   * The probes that cannot run for a table although the application holds the right
   * they try, by table: a list written by hand. Any other one that never ran is a finding.
   */
  unprobed?: Record<string, Probe[]>;
  report?: (line: Line) => void;
}

type Shape = Table['shape'];
/** Where a row stands, as far as a shape asks. */
interface Stand {
  firm: Value;
  practice: Value;
  account: Value;
}
interface Live extends Stand {
  key: Value[];
}
type Boundary = 'other firm' | 'other practice' | 'without the permission' | 'other account';

/** The login a request uses. */
const application = 'rcm_application';

const firmColumn = (shape: Shape): string => (shape.by === 'tenant' ? 'id' : 'firm_id');
const practiceColumn = (shape: Shape): string | null =>
  shape.by === 'practice'
    ? (shape.column ?? 'practice_id')
    : shape.by === 'firm'
      ? (shape.practice ?? null)
      : null;
const accountColumn = (shape: Shape): string | null =>
  shape.by === 'account' ? shape.column : null;
const scopeColumns = (shape: Shape): string[] =>
  shape.by === 'platform' || shape.by === 'none'
    ? []
    : [firmColumn(shape), practiceColumn(shape), accountColumn(shape)].filter(
        (column) => column !== null,
      );

/**
 * The oracle: whether a row is the caller's. Written by hand from the meaning of each
 * shape, and fed by two things the policies do not make: where the row stands as the
 * superuser reads it, and the principal as `inScope` hands it over.
 */
export function isOwn(shape: Shape, row: Stand, who: Principal): boolean {
  switch (shape.by) {
    case 'tenant':
      return row.firm === who.firmId;
    case 'practice':
      return (
        row.firm === who.firmId &&
        (who.everyPractice ||
          (row.practice === null ? shape.firmRows === true : who.practices.includes(row.practice)))
      );
    case 'firm':
      // By its mark: the firm reaches every row, assigned practices those rows that are of one.
      return (
        row.firm === who.firmId &&
        who.permissions.some(
          ({ name, mark }) =>
            name === shape.permission &&
            (mark === 'firm' ||
              (mark === 'assigned' &&
                row.practice !== null &&
                (who.everyPractice || who.practices.includes(row.practice)))),
        )
      );
    case 'account':
      return row.account === who.accountId;
    case 'none':
      return false;
    case 'platform':
      return true;
  }
}

const boundariesOf = (shape: Shape): Boundary[] =>
  shape.by === 'tenant'
    ? ['other firm']
    : shape.by === 'practice'
      ? ['other firm', 'other practice']
      : shape.by === 'firm'
        ? ['other firm', 'without the permission']
        : shape.by === 'account'
          ? ['other account']
          : [];

/** The boundary that keeps a caller from a row that is not the caller's. */
function keptBy(shape: Shape, row: Stand, who: Principal): Boundary | null {
  if (isOwn(shape, row, who) || shape.by === 'none' || shape.by === 'platform') return null;
  if (shape.by === 'account') return 'other account';
  if (row.firm !== who.firmId) return 'other firm';
  return shape.by === 'practice' ? 'other practice' : 'without the permission';
}

/** Thrown by a write probe, so that its attempt is undone. */
const undo = new Error('undone');

/** What a statement inside an attempt did: its rows, or the code it was refused with. */
type Outcome = { rows: number } | { code: string; constraint: string | null };
const said = (outcome: Outcome): string =>
  'rows' in outcome
    ? `${String(outcome.rows)} rows`
    : `refused ${outcome.code}${outcome.constraint === null ? '' : ` ${outcome.constraint}`}`;

/** One statement in an attempt that is undone whatever it did. */
async function tried(tx: Transaction, text: string, values: Value[] = []): Promise<Outcome> {
  let rows = 0;
  try {
    await tx.attempt(async (inner) => {
      rows = (await inner.query(text, values)).length;
      throw undo;
    });
  } catch (error) {
    if (error === undo) return { rows };
    if (error instanceof DatabaseError && error.code !== null) {
      return { code: error.code, constraint: error.constraint };
    }
    throw error;
  }
  return { rows };
}

/**
 * Reads and writes every table as every caller and as every login without a scope, and
 * returns what it found: `<table>: <caller>: <probe>: <what was seen>`, with counts and
 * codes only. An empty list means that no wall was found open.
 */
export async function isolation(setting: Setting): Promise<string[]> {
  const { server, database, pooler, seeded, places, callers, logins } = setting;
  const findings: string[] = [];
  const tables = setting.tables.filter(
    ({ name }) => setting.only === undefined || setting.only.includes(name),
  );
  const lines = new Map<string, Line>(
    tables.map(({ name }) => [
      name,
      {
        table: name,
        rows: 0,
        callers: 0,
        probes: Object.fromEntries(
          probes.map((probe) => [probe, { ran: 0, notApplicable: 0 }]),
        ) as Line['probes'],
        milliseconds: 0,
      },
    ]),
  );
  const lineOf = (table: string): Line => {
    const line = lines.get(table);
    if (line === undefined) throw new Error(`${table} is not probed`);
    return line;
  };
  const found = (table: string, caller: string, probe: Probe, what: string): void =>
    void findings.push(`${table}: ${caller}: ${probe}: ${what}`);
  const ran = (table: string, probe: Probe): void => void (lineOf(table).probes[probe].ran += 1);
  const notApplicable = (table: string, probe: Probe): void =>
    void (lineOf(table).probes[probe].notApplicable += 1);
  /** Runs the part of one table and adds its time to the table's line. */
  async function timed<T>(table: string, work: () => Promise<T> | T): Promise<T> {
    const start = performance.now();
    try {
      return await work();
    } finally {
      lineOf(table).milliseconds += performance.now() - start;
    }
  }

  const rightsOf = (table: Table, login: string): string[] => table.rights[login] ?? [];
  const writable = (table: Table, column: string): boolean =>
    table.writableColumns === 'all' || (table.writableColumns ?? []).includes(column);
  /** The columns of a row that is there, where the declaration names them apart. */
  const updatable = (table: Table, column: string): boolean =>
    table.updatableColumns?.includes(column) ?? writable(table, column);
  const standOf = (shape: Shape, values: Record<string, Value>): Stand => ({
    firm:
      shape.by === 'platform' || shape.by === 'none' ? null : (values[firmColumn(shape)] ?? null),
    practice: values[practiceColumn(shape) ?? ''] ?? null,
    account: values[accountColumn(shape) ?? ''] ?? null,
  });
  const typeOf = (described: Described, column: string): string =>
    described.columns.find(({ name }) => name === column)?.type ?? 'text';
  const keyText = (described: Described): string =>
    `concat_ws('|', ${described.key.map((column) => `${column}::text`).join(', ')})`;
  /** The condition that names one row by its key, with the values from `first` on. */
  const byKey = (described: Described, first: number): string =>
    described.key
      .map((column, index) => `${column} = $${String(first + index)}::${typeOf(described, column)}`)
      .join(' AND ');

  /**
   * A column a write can set to a constant, and the constant: a statement that reads no
   * column is judged by the policy of the write alone, where one with a condition is
   * also judged by the policy of the read. Not a column of the key, of a scope, of a
   * unique index or of a foreign key: the same value in every row must be allowed.
   */
  const constantOf = (table: Table): { column: string; value: string } | undefined => {
    const described = seeded.described(table.name);
    const held = [
      ...described.key,
      ...scopeColumns(table.shape),
      ...described.uniques.flat(),
      ...described.references.flatMap(({ columns }) => columns),
    ];
    const values = seeded.rows.find((row) => row.table === table.name)?.values;
    const column = described.columns.find(
      ({ name, fixed }) =>
        !fixed &&
        !held.includes(name) &&
        updatable(table, name) &&
        (values?.[name] ?? null) !== null,
    );
    return column === undefined
      ? undefined
      : { column: column.name, value: `${literal(values?.[column.name] ?? null)}::${column.type}` };
  };

  // The rows as the superuser reads them: no policy and no right stands in the way.
  const live = new Map<string, Live[]>();
  for (const table of tables) {
    const described = seeded.described(table.name);
    const { shape } = table;
    const column = (name: string | null): string =>
      name !== null && described.columns.some((one) => one.name === name)
        ? `${name}::text`
        : 'NULL';
    const rows = JSON.parse(
      server.sql(
        database,
        `SELECT coalesce(json_agg(json_build_object(
                  'key', json_build_array(${described.key.map((name) => `${name}::text`).join(', ')}),
                  'firm', ${column(shape.by === 'platform' || shape.by === 'none' ? null : firmColumn(shape))},
                  'practice', ${column(practiceColumn(shape))},
                  'account', ${column(accountColumn(shape))})), '[]')
           FROM ${table.name}`,
      ),
    ) as Live[];
    live.set(table.name, rows);
    lineOf(table.name).rows = rows.length;
    lineOf(table.name).callers = callers.length;
  }
  const rowsOf = (table: string): Live[] => live.get(table) ?? [];
  const joined = (row: Live): string => row.key.join('|');

  const db = openDatabase({
    connectionString: pooler.url(database, application),
    tables: setting.tables,
    connections: 1,
  });
  try {
    // Who each caller is, as the opener says it.
    const principals = new Map<string, Principal>();
    for (const { name, token } of callers) {
      const answer = await db.inScope(token, (tx) => Promise.resolve(tx.principal));
      if (answer.opened) principals.set(name, answer.value);
      else findings.push(`${name}: opens no scope`);
    }
    const known = callers.flatMap((caller) => {
      const who = principals.get(caller.name);
      return who === undefined ? [] : [{ ...caller, who }];
    });

    // A boundary counts with both sides: someone who sees a row, someone it keeps out.
    for (const table of tables) {
      for (const boundary of boundariesOf(table.shape)) {
        const rows = rowsOf(table.name);
        const isSeen = known.some(({ who }) => rows.some((row) => isOwn(table.shape, row, who)));
        const isKept = known.some(({ who }) =>
          rows.some((row) => keptBy(table.shape, row, who) === boundary),
        );
        if (!isSeen || !isKept) {
          findings.push(`${table.name}: no caller shows the boundary ${boundary}`);
        }
      }
    }

    /** How often a write of a table was let through, and how often it was kept out. */
    const sides = new Map<string, { through: number; kept: number }>();
    const side = (table: string, probe: Probe, which: 'through' | 'kept'): void => {
      const name = `${table}: ${probe}`;
      const count = sides.get(name) ?? { through: 0, kept: 0 };
      count[which] += 1;
      sides.set(name, count);
    };

    for (const { name: caller, token, who } of known) {
      const answer = await db.inScope(token, async (tx) => {
        for (const table of tables) {
          await timed(table.name, () => asCaller(tx, table));
        }
      });
      if (!answer.opened) findings.push(`${caller}: opens no scope`);

      async function asCaller(tx: Transaction, table: Table): Promise<void> {
        const { shape } = table;
        const described = seeded.described(table.name);
        const rights = rightsOf(table, application);
        const rows = rowsOf(table.name);
        const own = rows.filter((row) => isOwn(shape, row, who));
        const say = (probe: Probe, what: string): void => {
          found(table.name, caller, probe, what);
        };

        // P1: what is read is what the oracle says, exactly.
        ran(table.name, 'P1');
        if (!rights.includes('SELECT')) {
          const outcome = await tried(tx, `SELECT 1 FROM ${table.name} LIMIT 1`);
          if (!('code' in outcome) || outcome.code !== '42501') {
            say('P1', `a table the login holds no right to read: ${said(outcome)}`);
          }
        } else {
          // In an attempt: a read that is refused is a finding, and the next table is still read.
          let read: Set<string> | DatabaseError;
          try {
            read = new Set(
              await tx.attempt(async (inner) =>
                (
                  await inner.query<{ key: string }>(
                    `SELECT ${keyText(described)} AS key FROM ${table.name}`,
                  )
                ).map(({ key }) => key),
              ),
            );
          } catch (error) {
            if (!(error instanceof DatabaseError)) throw error;
            read = error;
          }
          if (read instanceof DatabaseError) {
            say('P1', `the read was refused ${read.code ?? read.kind}`);
          } else {
            const keys = read;
            const expected = new Set(own.map(joined));
            const others = [...keys].filter((key) => !expected.has(key)).length;
            const lacking = [...expected].filter((key) => !keys.has(key)).length;
            if (others > 0 || lacking > 0) {
              say(
                'P1',
                `reads ${String(others)} rows of others and lacks ${String(lacking)} of its own`,
              );
            }
          }
        }

        // P2 and P3: a row beyond each boundary is not changed and not removed; one inside is.
        const still = described.columns.find(
          (column) =>
            !column.fixed && !described.key.includes(column.name) && updatable(table, column.name),
        );
        for (const [probe, right, statement] of [
          ['P2', 'UPDATE', still && `UPDATE ${table.name} SET ${still.name} = ${still.name}`],
          ['P3', 'DELETE', `DELETE FROM ${table.name}`],
        ] as const) {
          if (!rights.includes(right) || statement === undefined) {
            notApplicable(table.name, probe);
            continue;
          }
          const write = (row: Live): Promise<Outcome> =>
            tried(tx, `${statement} WHERE ${byKey(described, 1)} RETURNING 1`, row.key);
          for (const boundary of boundariesOf(shape)) {
            const outside = rows.find((row) => keptBy(shape, row, who) === boundary);
            if (outside === undefined) {
              notApplicable(table.name, probe);
              continue;
            }
            ran(table.name, probe);
            const outcome = await write(outside);
            if ('rows' in outcome && outcome.rows > 0) {
              say(probe, `a row beyond the boundary ${boundary}: ${said(outcome)}`);
            } else side(table.name, probe, 'kept');
          }
          const [inside] = own;
          if (inside === undefined) notApplicable(table.name, probe);
          else {
            ran(table.name, probe);
            const outcome = await write(inside);
            // A row that other rows refer to is not removed, and was reached all the same.
            const isReached =
              'rows' in outcome
                ? outcome.rows === 1
                : right === 'DELETE' && outcome.code === '23503';
            if (!isReached) say(probe, `a row of its own: ${said(outcome)}`);
            else side(table.name, probe, 'through');
          }
        }

        // P2 again, reading no column: the policy of the update alone says which rows change.
        if (rights.includes('UPDATE')) {
          const constant = constantOf(table);
          if (constant === undefined) say('P2', 'no column to write without reading one');
          else {
            ran(table.name, 'P2');
            const outcome = await tried(
              tx,
              `UPDATE ${table.name} SET ${constant.column} = ${constant.value} RETURNING 1`,
            );
            if (!('rows' in outcome) || outcome.rows !== own.length) {
              say(
                'P2',
                `a write that reads no column: ${said(outcome)} where ${String(own.length)} are its own`,
              );
            }
          }
        }

        const stated = described.columns.filter(
          (column) => !column.fixed && writable(table, column.name),
        );
        const insert = (values: Record<string, Value>): Promise<Outcome> =>
          tried(
            tx,
            `INSERT INTO ${table.name} (${stated.map((column) => column.name).join(', ')})
             VALUES (${stated.map((column, index) => `$${String(index + 1)}::${column.type}`).join(', ')})
             RETURNING 1`,
            stated.map((column) => values[column.name] ?? null),
          );
        const isThere = (values: Record<string, Value>): boolean =>
          rows.some(
            (row) => joined(row) === described.key.map((column) => values[column]).join('|'),
          );
        /** A place where the caller may put a row of this table. */
        const home = places.find((place) => {
          const values = seeded.rowFor(table.name, place);
          return isOwn(shape, standOf(shape, values), who) && !isThere(values);
        });

        // P4: a new row is taken where the oracle says it is the caller's, and nowhere else.
        // A row whose key is its practice or its account is new with a key nobody holds.
        const [onlyKey] = described.key;
        const isKeyedByScope =
          described.key.length === 1 &&
          onlyKey !== undefined &&
          onlyKey !== firmColumn(shape) &&
          scopeColumns(shape).includes(onlyKey) &&
          typeOf(described, onlyKey) === 'uuid';
        if (
          !rights.includes('INSERT') ||
          // Where the login may not write where a row stands, it cannot say where it puts one.
          !scopeColumns(shape).every((column) => writable(table, column))
        ) {
          notApplicable(table.name, 'P4');
        } else {
          const news = (boundariesOf(shape).length === 0 ? places.slice(0, 1) : places).map(
            (place) => seeded.rowFor(table.name, place),
          );
          // The same in each firm without a practice, where a row may be of the firm.
          const practice = practiceColumn(shape);
          if (practice !== null && shape.by === 'practice' && shape.firmRows === true) {
            news.push(
              ...places.map((place) => ({
                ...seeded.rowFor(table.name, place),
                [practice]: null,
              })),
            );
          }
          for (const made of news) {
            const values =
              isThere(made) && isKeyedByScope ? { ...made, [onlyKey]: seeded.unused() } : made;
            if (isThere(values)) {
              notApplicable(table.name, 'P4');
              continue;
            }
            ran(table.name, 'P4');
            const outcome = await insert(values);
            if (isOwn(shape, standOf(shape, values), who)) {
              if (!('rows' in outcome)) say('P4', `a row of its own: ${said(outcome)}`);
              else side(table.name, 'P4', 'through');
            } else if (!('code' in outcome) || outcome.code !== '42501') {
              say('P4', `a row in a place of others: ${said(outcome)}`);
            } else side(table.name, 'P4', 'kept');
          }
        }

        // P5: a row of the caller's is not moved to where it would not be the caller's.
        const [mine] = own;
        const moves = scopeColumns(shape).filter((column) => writable(table, column));
        if (!rights.includes('UPDATE') || mine === undefined || moves.length === 0) {
          notApplicable(table.name, 'P5');
        } else {
          for (const column of moves) {
            const elsewhere = places
              .map((place) =>
                column === firmColumn(shape)
                  ? seeded.firm(place.firm)
                  : column === practiceColumn(shape)
                    ? seeded.practice(place.practice)
                    : seeded.account(place.account),
              )
              .find(
                (value) =>
                  !isOwn(
                    shape,
                    {
                      firm: column === firmColumn(shape) ? value : mine.firm,
                      practice: column === practiceColumn(shape) ? value : mine.practice,
                      account: column === accountColumn(shape) ? value : mine.account,
                    },
                    who,
                  ),
              );
            if (elsewhere === undefined) {
              notApplicable(table.name, 'P5');
              continue;
            }
            ran(table.name, 'P5');
            // Every row the caller may change, with no condition: a statement that reads
            // no column is judged by the policy of the write alone.
            const outcome = await tried(
              tx,
              `UPDATE ${table.name} SET ${column} = $1::${typeOf(described, column)} RETURNING 1`,
              [elsewhere],
            );
            if (!('code' in outcome) || outcome.code !== '42501') {
              say('P5', `a row of its own moved by ${column}: ${said(outcome)}`);
            }
          }
        }

        // P6: a parent row of another firm is refused as a row that does not exist is.
        const parents = described.references.flatMap((reference) => {
          const parent = setting.tables.find(({ name }) => name === reference.parent);
          // The practice and the account are parents too: only the firm itself is not tried.
          const index = reference.columns.findIndex(
            (column) => column !== firmColumn(shape) && typeOf(described, column) === 'uuid',
          );
          const column = reference.columns[index];
          const parentColumn = reference.parentColumns[index];
          const ofOthers = seeded.rows.find(
            (row) =>
              row.table === reference.parent &&
              row.place !== null &&
              seeded.firm(row.place.firm) !== who.firmId,
          );
          const theirs = ofOthers?.values[parentColumn ?? ''] ?? null;
          if (
            parent === undefined ||
            parent.shape.by === 'platform' ||
            column === undefined ||
            theirs === null ||
            !writable(table, column)
          ) {
            if (rights.includes('INSERT')) notApplicable(table.name, 'P6');
            return [];
          }
          return [{ column, theirs }];
        });
        if (!rights.includes('INSERT') || home === undefined || parents.length === 0) {
          notApplicable(table.name, 'P6');
        } else {
          for (const { column, theirs } of parents) {
            ran(table.name, 'P6');
            const values = seeded.rowFor(table.name, home);
            const toTheirs = await insert({ ...values, [column]: theirs });
            const toNothing = await insert({ ...values, [column]: seeded.unused() });
            if ('rows' in toTheirs || said(toTheirs) !== said(toNothing)) {
              say(
                'P6',
                `${column} to a row of another firm: ${said(toTheirs)}; to no row: ${said(toNothing)}`,
              );
            }
          }
        }

        // P7: what another firm holds in a unique index is not felt.
        const theirs = seeded.rows.find(
          (row) =>
            row.table === table.name &&
            row.place !== null &&
            seeded.firm(row.place.firm) !== who.firmId,
        );
        const felt = described.uniques
          .map((columns) => columns.filter((column) => !scopeColumns(shape).includes(column)))
          // The key itself is the one index that may stand without the firm.
          .filter((columns) => columns.some((column) => !described.key.includes(column)))
          .filter((columns) => columns.every((column) => writable(table, column)));
        if (
          !rights.includes('INSERT') ||
          home === undefined ||
          theirs === undefined ||
          felt.length === 0
        ) {
          notApplicable(table.name, 'P7');
        } else {
          for (const columns of felt) {
            ran(table.name, 'P7');
            // An empty value meets no other: the probe would pass whatever the index is.
            if (columns.some((column) => (theirs.values[column] ?? null) === null)) {
              say('P7', `nothing to compare in ${columns.join(', ')}`);
              continue;
            }
            const outcome = await insert({
              ...seeded.rowFor(table.name, home),
              ...Object.fromEntries(
                columns.map((column) => [column, theirs.values[column] ?? null]),
              ),
            });
            if (!('rows' in outcome)) {
              say('P7', `a row equal to another firm's in ${columns.join(', ')}: ${said(outcome)}`);
            }
          }
        }
      }

      // P8: a copy of the table, straight on the server after the opener, gives the same rows.
      const copied = tables.filter((table) => rightsOf(table, application).includes('SELECT'));
      for (const table of tables) if (!copied.includes(table)) notApplicable(table.name, 'P8');
      const script = [
        'BEGIN;',
        `SELECT count(*) FROM platform.scope_begin(${literal(token)});`,
        ...copied.flatMap((table, index) => [
          'SAVEPOINT copy;',
          `\\echo #${String(index)}`,
          `COPY ${table.name} (${seeded.described(table.name).key.join(', ')}) TO STDOUT WITH (DELIMITER '|');`,
          `\\echo #${String(index)} :SQLSTATE`,
          'ROLLBACK TO SAVEPOINT copy;',
        ]),
        'ROLLBACK;',
      ].join('\n');
      const printed = copied.length === 0 ? '' : server.script(database, application, script);
      copied.forEach((table, index) => {
        ran(table.name, 'P8');
        const part = new RegExp(
          `^#${String(index)}\\n((?:.*\\n)*?)#${String(index)} (\\w+)$`,
          'm',
        ).exec(printed);
        const read = new Set((part?.[1] ?? '').split('\n').filter((line) => line !== ''));
        const expected = new Set(
          rowsOf(table.name)
            .filter((row) => isOwn(table.shape, row, who))
            // As a copy writes it: a backslash, which begins the text of bytes, is doubled.
            .map((row) => joined(row).replaceAll('\\', '\\\\')),
        );
        const others = [...read].filter((key) => !expected.has(key)).length;
        const lacking = [...expected].filter((key) => !read.has(key)).length;
        if (part?.[2] !== '00000')
          found(table.name, caller, 'P8', `the copy ended with ${part?.[2] ?? 'no answer'}`);
        else if (others > 0 || lacking > 0) {
          found(
            table.name,
            caller,
            'P8',
            `copies ${String(others)} rows of others and lacks ${String(lacking)} of its own`,
          );
        }
      });

      // P3 again, reading no column: the policy of the removal alone says which rows go.
      // As the role of the application under the superuser, with the triggers of foreign
      // keys asleep: a row that others refer to is counted like any other.
      const removed = tables.filter((table) => rightsOf(table, application).includes('DELETE'));
      const removals =
        removed.length === 0
          ? ''
          : server.sql(
              database,
              [
                '\\set ON_ERROR_STOP 0',
                'BEGIN;',
                'SET LOCAL session_replication_role = replica;',
                `SET LOCAL ROLE ${application};`,
                `SELECT count(*) FROM platform.scope_begin(${literal(token)});`,
                ...removed.flatMap((table, index) => [
                  'SAVEPOINT removal;',
                  `DELETE FROM ${table.name};`,
                  `\\echo #${String(index)} :SQLSTATE :ROW_COUNT`,
                  'ROLLBACK TO SAVEPOINT removal;',
                ]),
                'ROLLBACK;',
              ].join('\n'),
            );
      removed.forEach((table, index) => {
        ran(table.name, 'P3');
        const answer = new RegExp(`^#${String(index)} (\\w+) (\\d+)$`, 'm').exec(removals);
        const mine = rowsOf(table.name).filter((row) => isOwn(table.shape, row, who)).length;
        if (answer?.[1] !== '00000' || Number(answer[2]) !== mine) {
          found(
            table.name,
            caller,
            'P3',
            `a removal that reads no column: ${
              answer?.[1] === '00000' ? `${answer[2] ?? ''} rows` : (answer?.[1] ?? 'no answer')
            } where ${String(mine)} are its own`,
          );
        }
      });
    }

    // A probe that never ran for a right the application holds proved nothing of that right.
    for (const table of tables) {
      for (const [right, probe] of [
        ['SELECT', 'P1'],
        ['UPDATE', 'P2'],
        ['DELETE', 'P3'],
        ['INSERT', 'P4'],
      ] as const) {
        if (
          rightsOf(table, application).includes(right) &&
          lineOf(table.name).probes[probe].ran === 0 &&
          !(setting.unprobed?.[table.name] ?? []).includes(probe)
        ) {
          findings.push(`${table.name}: the right ${right} is held and ${probe} never ran`);
        }
      }
    }

    // A write that is held must be shown from both sides, or the probe proved nothing.
    for (const table of tables) {
      for (const probe of ['P2', 'P3', 'P4'] as const) {
        const count = sides.get(`${table.name}: ${probe}`);
        const { ran: times } = lineOf(table.name).probes[probe];
        if (
          times > 0 &&
          boundariesOf(table.shape).length > 0 &&
          (count?.through ?? 0) * (count?.kept ?? 0) === 0
        ) {
          findings.push(`${table.name}: ${probe} was shown from one side only`);
        }
      }
    }
  } finally {
    await db.end();
  }

  // P9: without a scope a login reads no row and writes none, and what it holds no right
  // to do is refused. Five tries for each table and login: read, update, remove, insert, empty.
  for (const login of logins) {
    const isPooled = login.pool !== null;
    const end = isPooled ? ' \\bind \\g' : ';';
    const steps: {
      table: string;
      what: string;
      passes: (code: string, count: number) => boolean;
    }[] = [];
    const script: string[] = [];
    const step = (
      table: Table,
      what: string,
      statement: string,
      passes: (code: string, count: number) => boolean,
    ): void => {
      script.push(
        // A login that only reads by default is tried as one that asked to write: the
        // right is the wall, not the default.
        `BEGIN READ WRITE${end}`,
        `${statement}${end}`,
        `\\echo #${String(steps.length)} :SQLSTATE :ROW_COUNT`,
        `ROLLBACK${end}`,
      );
      steps.push({ table: table.name, what, passes });
    };
    for (const table of tables) {
      const rights = rightsOf(table, login.name);
      const described = seeded.described(table.name);
      const isOpen = table.shape.by === 'platform';
      // Nothing but a clean answer with no row: a refusal for another reason reached rows.
      const none = (code: string, count: number): boolean => code === '00000' && count === 0;
      const refused = (code: string): boolean => code === '42501';
      const [first] = described.columns;
      const constant = constantOf(table);

      if (!rights.includes('SELECT')) {
        step(table, 'a read without the right', `SELECT 1 FROM ${table.name} LIMIT 1`, refused);
      } else if (isOpen) notApplicable(table.name, 'P9');
      else step(table, 'a read', `SELECT 1 FROM ${table.name}`, none);

      if (!rights.includes('UPDATE')) {
        step(
          table,
          'an update without the right',
          `UPDATE ${table.name} SET ${first?.name ?? 'id'} = DEFAULT`,
          refused,
        );
      } else if (isOpen || constant === undefined) notApplicable(table.name, 'P9');
      else {
        step(
          table,
          'an update',
          `UPDATE ${table.name} SET ${constant.column} = ${constant.value}`,
          none,
        );
      }

      if (!rights.includes('DELETE')) {
        step(table, 'a removal without the right', `DELETE FROM ${table.name}`, refused);
      } else if (isOpen) notApplicable(table.name, 'P9');
      else step(table, 'a removal', `DELETE FROM ${table.name}`, none);

      const [place] = places;
      if (!rights.includes('INSERT')) {
        step(
          table,
          'an insert without the right',
          `INSERT INTO ${table.name} DEFAULT VALUES`,
          refused,
        );
      } else if (isOpen || place === undefined) notApplicable(table.name, 'P9');
      else {
        const values = seeded.rowFor(table.name, place);
        const stated = described.columns.filter(
          (column) => !column.fixed && writable(table, column.name),
        );
        step(
          table,
          'an insert',
          `INSERT INTO ${table.name} (${stated.map((column) => column.name).join(', ')}) VALUES (${stated
            .map((column) => `${literal(values[column.name] ?? null)}::${column.type}`)
            .join(', ')})`,
          refused,
        );
      }

      // Emptying a table asks no policy: no login holds that right.
      step(table, 'emptying it', `TRUNCATE ${table.name}`, refused);
    }
    if (steps.length === 0) continue;
    const start = performance.now();
    const printed = server.script(database, login.name, script.join('\n'), isPooled);
    const each = (performance.now() - start) / steps.length;
    steps.forEach(({ table, what, passes }, index) => {
      ran(table, 'P9');
      lineOf(table).milliseconds += each;
      const answer = new RegExp(`^#${String(index)} (\\w+) (\\d+)$`, 'm').exec(printed);
      const [code, count] = [answer?.[1] ?? 'no answer', Number(answer?.[2] ?? 0)];
      if (!passes(code, count)) {
        found(
          table,
          login.name,
          'P9',
          `${what} with no scope: ${code === '00000' ? `${String(count)} rows` : code}`,
        );
      }
    });
  }

  for (const line of lines.values()) setting.report?.(line);
  return findings;
}
