import { createHash } from 'node:crypto';
import type { Table } from '@rcm/schema';
import { people } from '@rcm/synthetic';
import type { Server } from '@rcm/test-db';

/** Where a row stands: a firm, a practice of it and an account of it, each by a name. */
export interface Place {
  firm: string;
  practice: string;
  account: string;
}

/** A value as the database reads it from text, or no value. */
export type Value = string | null;

/** What the catalogue cannot tell, by table and column: a value for the nth row. */
export type Samples = Record<string, Record<string, (n: number) => Value>>;

export interface Row {
  table: string;
  /** The place it stands in, or none for a table that no firm has a row in. */
  place: Place | null;
  values: Record<string, Value>;
}

export interface Column {
  name: string;
  type: string;
  nullable: boolean;
  /** An identity or a generated column: the database writes it. */
  fixed: boolean;
}
export interface Reference {
  name: string;
  columns: string[];
  parent: string;
  parentColumns: string[];
}
/** What the database says of a table. */
export interface Described {
  name: string;
  columns: Column[];
  key: string[];
  references: Reference[];
  checks: string[];
  /** The columns of each unique index that is not the key and holds columns only. */
  uniques: string[][];
}

export interface Seeded {
  rows: Row[];
  described: (table: string) => Described;
  /** One more valid row of a table in a place, which is not in the database. */
  rowFor: (table: string, place: Place) => Record<string, Value>;
  /** Every text about a person that was made, in a row or for `rowFor`. */
  personal: string[];
  /** An identifier that no row holds. */
  unused: () => string;
  firm: (name: string) => string;
  practice: (name: string) => string;
  account: (name: string) => string;
}

export const literal = (value: Value): string =>
  value === null ? 'NULL' : `'${value.replaceAll("'", "''")}'`;

/**
 * What the database holds about the named tables: one answer, as JSON. By name: the order
 * in which its catalogue lists them can change from run to run, and the rows follow it.
 */
function describedBy(server: Server, database: string, names: string[]): Described[] {
  const columnNames = (of: string, relation: string): string =>
    `(SELECT json_agg(a.attname ORDER BY k.ord)
        FROM unnest(${of}) WITH ORDINALITY k(attnum, ord)
        JOIN pg_attribute a ON a.attrelid = ${relation} AND a.attnum = k.attnum)`;
  const answer = server.sql(
    database,
    `SELECT coalesce(json_agg(t ORDER BY t.name), '[]') FROM (
       SELECT n.nspname || '.' || c.relname AS name,
              (SELECT json_agg(json_build_object(
                        'name', a.attname,
                        'type', format_type(a.atttypid, a.atttypmod),
                        'nullable', NOT a.attnotnull,
                        'fixed', a.attidentity <> '' OR a.attgenerated <> '') ORDER BY a.attnum)
                 FROM pg_attribute a
                WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns,
              coalesce((SELECT ${columnNames('i.indkey::smallint[]', 'c.oid')}
                          FROM pg_index i WHERE i.indrelid = c.oid AND i.indisprimary), '[]') AS key,
              coalesce((SELECT json_agg(json_build_object(
                                 'name', f.conname,
                                 'columns', ${columnNames('f.conkey', 'f.conrelid')},
                                 'parent', pn.nspname || '.' || p.relname,
                                 'parentColumns', ${columnNames('f.confkey', 'f.confrelid')})
                               ORDER BY f.conname)
                          FROM pg_constraint f
                          JOIN pg_class p ON p.oid = f.confrelid
                          JOIN pg_namespace pn ON pn.oid = p.relnamespace
                         WHERE f.conrelid = c.oid AND f.contype = 'f'), '[]') AS "references",
              coalesce((SELECT json_agg(pg_get_constraintdef(k.oid) ORDER BY k.conname)
                          FROM pg_constraint k
                         WHERE k.conrelid = c.oid AND k.contype = 'c'), '[]') AS checks,
              coalesce((SELECT json_agg(${columnNames('(i.indkey::smallint[])[0:i.indnkeyatts - 1]', 'c.oid')}
                                        ORDER BY x.relname)
                          FROM pg_index i JOIN pg_class x ON x.oid = i.indexrelid
                         WHERE i.indrelid = c.oid AND i.indisunique AND NOT i.indisprimary
                           AND 0 <> ALL (i.indkey::smallint[])), '[]') AS uniques
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname || '.' || c.relname IN (${names.map(literal).join(', ')})) t`,
  );
  return JSON.parse(answer) as Described[];
}

/** Parents before children. A table that refers to itself is no circle. */
function ordered(all: Described[]): Described[] {
  const left = new Map(all.map((table) => [table.name, table]));
  const done: Described[] = [];
  while (left.size > 0) {
    const ready = [...left.values()].filter((table) =>
      table.references.every(({ parent }) => parent === table.name || !left.has(parent)),
    );
    if (ready.length === 0) {
      // By name: the order in which the database lists the tables is not a fact to report.
      const circle = [...left.keys()].sort((one, other) => one.localeCompare(other));
      throw new Error(`rows: the foreign keys make a circle: ${circle.join(', ')}`);
    }
    for (const table of ready) {
      left.delete(table.name);
      done.push(table);
    }
  }
  return done;
}

/** The values a check allows a column, when the check is a plain list for that one column. */
function listed(checks: string[]): Record<string, string[]> {
  const lists: Record<string, string[]> = {};
  for (const check of checks) {
    const many = /^CHECK \(\((\w+) = ANY \(ARRAY\[(.+)\]\)\)\)$/.exec(check);
    const one = /^CHECK \(\((\w+) = ('(?:[^']|'')*')::text\)\)$/.exec(check);
    const [column, items] = many
      ? [many[1], many[2]]
      : one
        ? [one[1], `${one[2] ?? ''}::text`]
        : [];
    if (column === undefined || items === undefined) continue;
    lists[column] = [...items.matchAll(/'((?:[^']|'')*)'::text/g)].map((item) =>
      (item[1] ?? '').replaceAll("''", "'"),
    );
  }
  return lists;
}

/** A word of small letters for a number: a, b, … z, ba, … */
const letters = (n: number): string =>
  (n >= 26 ? letters(Math.floor(n / 26)) : '') + String.fromCharCode(97 + (n % 26));

/** The instant every generated time counts from, so that a run can be repeated. */
const epoch = Date.UTC(2026, 0, 1);

/**
 * The day the rows of monthly tables are of. A table that grows by month takes a row only
 * into a month that was made, so the database is made as of this day (`productDatabase`).
 */
export const dayOfRows = new Date(Date.UTC(2027, 0, 15));
/** What a text of these kinds is about: a person. */
const aboutAPerson = ['person', 'patient', 'patient-maskable'];

/**
 * One valid row for every table and place, from the catalogue of the database, the
 * declarations and the samples. The same seed gives the same rows: no clock and no
 * chance. A table for which no row can be made is an error that names the column.
 */
export function seedRows(
  server: Server,
  database: string,
  tables: Table[],
  places: Place[],
  samples: Samples,
  seed = 1,
): Seeded {
  const declared = new Map(tables.map((table) => [table.name, table]));
  const catalogue = describedBy(server, database, [...declared.keys()]);
  const byName = new Map(catalogue.map((table) => [table.name, table]));
  const missing = [...declared.keys()].filter((name) => !byName.has(name));
  if (missing.length > 0) throw new Error(`rows: not in the database: ${missing.join(', ')}`);
  const describedOf = (name: string): Described => {
    const table = byName.get(name);
    if (table === undefined) throw new Error(`rows: ${name} is not declared`);
    return table;
  };

  let counter = 0;
  /** An identifier in the layout of version 7, from the seed and a label. */
  const id = (label: string): string => {
    const hex = createHash('sha256')
      .update(`${String(seed)}:${label}`)
      .digest('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  };
  const firm = (name: string): string => id(`firm ${name}`);
  const practice = (name: string): string => id(`practice ${name}`);
  const account = (name: string): string => id(`account ${name}`);
  const names = people(seed, 64);
  const personal: string[] = [];

  /**
   * A table no firm has a row in gets one row, which stands in no place. One that names a
   * firm in a column of another name has rows of firms all the same.
   */
  const isPlaced = (table: Described): boolean =>
    declared.get(table.name)?.shape.by === 'tenant' ||
    table.columns.some((column) => column.name === 'firm_id') ||
    table.references.some(({ parent }) => declared.get(parent)?.shape.by === 'tenant');

  /** The row of a table for each place; a table that stands in no place has one for all. */
  const at = new Map<string, Map<Place | null, Row>>();
  const rowAt = (table: string, place: Place | null): Row | undefined =>
    at.get(table)?.get(place) ?? at.get(table)?.get(null);

  function valuesOf(table: Described, place: Place | null, n: number): Record<string, Value> {
    const declaration = declared.get(table.name);
    if (declaration === undefined) throw new Error(`rows: ${table.name} is not declared`);
    const { shape } = declaration;
    const lists = listed(table.checks);
    /** The firm, the practice or the account of the place, for the column that holds it. */
    const ofScope = (column: string): Value | undefined => {
      if (place === null) return undefined;
      if (column === (shape.by === 'tenant' ? 'id' : 'firm_id')) return firm(place.firm);
      if (shape.by === 'practice' && column === (shape.column ?? 'practice_id')) {
        return practice(place.practice);
      }
      if (shape.by === 'account' && column === shape.column) return account(place.account);
      return undefined;
    };
    /** What the parent's row of the same place holds, for a column of a foreign key. */
    const ofParent = (column: string): Value | undefined => {
      for (const reference of table.references) {
        const index = reference.columns.indexOf(column);
        if (index === -1 || reference.parent === table.name) continue;
        const parent = rowAt(reference.parent, place);
        if (parent === undefined) {
          throw new Error(
            `rows: ${table.name}.${column}: ${reference.parent} has no row for this place`,
          );
        }
        return parent.values[reference.parentColumns[index] ?? ''] ?? null;
      }
      return undefined;
    };
    const ofType = ({ name, type }: Column): Value => {
      counter += 1;
      if (type === 'uuid') {
        const made = id(`${table.name}.${name} ${String(n)}`);
        if (declaration.monthly?.key !== name) return made;
        // The key of a monthly table says its month: the first 48 bits are its millisecond.
        const time = dayOfRows.getTime().toString(16).padStart(12, '0');
        return `${time.slice(0, 8)}-${time.slice(8)}${made.slice(13)}`;
      }
      if (type === 'text' || type.startsWith('character')) {
        if (!aboutAPerson.includes(declaration.text[name] ?? '')) return `${name}_${letters(n)}`;
        const person = names[n % names.length];
        const text = `${person?.givenName ?? ''} ${person?.familyName ?? ''} ${person?.memberNumber ?? ''}`;
        personal.push(text);
        return text;
      }
      if (type === 'boolean') return 'false';
      if (/^(?:smallint|integer|bigint|numeric)/.test(type)) return String(n + 1);
      if (type.startsWith('timestamp')) return new Date(epoch + counter * 1000).toISOString();
      if (type === 'date') return new Date(epoch + n * 86_400_000).toISOString().slice(0, 10);
      if (type === 'bytea') {
        return `\\x${createHash('sha256')
          .update(`${String(seed)}:${String(counter)}`)
          .digest('hex')}`;
      }
      if (type === 'jsonb' || type === 'json') return '{}';
      if (type.endsWith('[]')) return '{}';
      throw new Error(`rows: ${table.name}.${name}: no value for the type ${type}; add a sample`);
    };
    const valueOf = (column: Column): Value => {
      const scoped = ofScope(column.name);
      if (scoped !== undefined) return scoped;
      const sample = samples[table.name]?.[column.name];
      if (sample !== undefined) return sample(n);
      const inherited = ofParent(column.name);
      if (inherited !== undefined) return inherited;
      // A column of a unique index holds a value: an empty one meets no other row's.
      const isCompared = table.uniques.some((columns) => columns.includes(column.name));
      if (column.nullable && !isCompared) return null;
      return lists[column.name]?.[0] ?? ofType(column);
    };
    return Object.fromEntries(
      table.columns.filter(({ fixed }) => !fixed).map((column) => [column.name, valueOf(column)]),
    );
  }

  const insert = (table: Described, rows: Row[]): string => {
    const columns = table.columns.filter((column) => !column.fixed);
    const tuple = (row: Row): string =>
      `(${columns.map((c) => `${literal(row.values[c.name] ?? null)}::${c.type}`).join(', ')})`;
    return `INSERT INTO ${table.name} (${columns.map((c) => c.name).join(', ')}) VALUES\n${rows
      .map(tuple)
      .join(',\n')};`;
  };

  const made: Row[] = [];
  for (const table of ordered(catalogue)) {
    // A table of the server that no login reads and no other table refers to is left as
    // the migrations made it: the record of migrations, the key of the scope.
    const isRead =
      Object.keys(declared.get(table.name)?.rights ?? {}).length > 0 ||
      catalogue.some((other) => other.references.some(({ parent }) => parent === table.name));
    if (!isPlaced(table) && !isRead) continue;
    // Rows that came with the migrations are the rows of such a table: nothing is added,
    // and a table that refers to it takes the first of them.
    if (!isPlaced(table) && server.sql(database, `SELECT count(*) FROM ${table.name}`) !== '0') {
      const shippedRow = JSON.parse(
        server.sql(
          database,
          `SELECT to_jsonb(t) FROM ${table.name} AS t ORDER BY ${table.key.join(', ')} LIMIT 1`,
        ),
      ) as Record<string, unknown>;
      const values = Object.fromEntries(
        Object.entries(shippedRow).map(([column, value]): [string, Value] => [
          column,
          value === null ? null : typeof value === 'string' ? value : JSON.stringify(value),
        ]),
      );
      at.set(table.name, new Map([[null, { table: table.name, place: null, values }]]));
      continue;
    }

    const rows: Row[] = [];
    const byPlace = new Map<Place | null, Row>();
    const keyOf = (row: Row): string => table.key.map((column) => row.values[column]).join('|');
    for (const place of isPlaced(table) ? places : [null]) {
      const row = { table: table.name, place, values: valuesOf(table, place, rows.length) };
      // Two places of one firm give the firm one row, not two.
      const same = rows.find((other) => keyOf(other) === keyOf(row));
      if (same === undefined) rows.push(row);
      byPlace.set(place, same ?? row);
    }
    // Where a row may be of the firm and of no practice, each firm has one of these too.
    const shape = declared.get(table.name)?.shape;
    if (shape?.by === 'practice' && shape.firmRows === true) {
      const firms = new Map(places.map((place) => [place.firm, place]));
      for (const place of firms.values()) {
        const values = valuesOf(table, place, rows.length);
        values[shape.column ?? 'practice_id'] = null;
        rows.push({ table: table.name, place, values });
      }
    }
    at.set(table.name, byPlace);
    // The line of the error alone, and not as a cause either: the detail line under it
    // can hold a row.
    let refusedWith: string | undefined;
    try {
      // A trigger of a table before it may have made its rows: the generated ones take their place.
      const making = isPlaced(table) ? `DELETE FROM ${table.name}; ` : '';
      server.sql(database, making + insert(table, rows));
    } catch (error) {
      refusedWith = /ERROR:\s+(.*)/.exec(String(error))?.[1] ?? 'the insert failed';
    }
    if (refusedWith !== undefined) {
      throw new Error(`rows: ${table.name}: ${refusedWith}; add a sample`);
    }
    made.push(...rows);
  }

  let extra = 0;
  return {
    rows: made,
    described: describedOf,
    rowFor(name, place) {
      const table = describedOf(name);
      extra += 1;
      return valuesOf(table, isPlaced(table) ? place : null, 1000 + extra);
    },
    personal,
    unused: () => {
      extra += 1;
      return id(`unused ${String(extra)}`);
    },
    firm,
    practice,
    account,
  };
}
