import type { Client } from 'pg';
import { revokedFunctions, systemRights } from './bootstrap.ts';
import { productRoles, type DeclaredRoles } from './check-roles.ts';
import { askDatabase, openClient } from './connection.ts';
import {
  declarationProblems,
  generate,
  practiceColumn,
  render,
  type Generated,
} from './generate.ts';
import { countOfMonths, monthOf, monthsFrom, startProfile } from './months.ts';
import { functionId, functions as declaredFunctions, type DeclaredFunction } from './functions.ts';
import { tables as declaredTables, type Table } from './tables.ts';

/** Everything of ours: no system schema. */
const ours = `n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'`;

/** The declared roles, as the queries below name them. */
interface RoleNames {
  /** The names of the owners and of the logins, as they stand in a list of SQL. */
  owners: string;
  logins: string;
  /** The first owner owns the tables, and the schemas they and the functions stand in. */
  tablesOwner: string;
}
const namesOf = (declared: Pick<DeclaredRoles, 'owners' | 'logins'>): RoleNames => {
  const quoted = (roles: { name: string }[]): string =>
    roles.map(({ name }) => `'${name}'`).join(', ');
  return {
    owners: quoted(declared.owners),
    logins: quoted(declared.logins),
    tablesOwner: declared.owners[0]?.name ?? '',
  };
};

/**
 * A column of one of these types holds no words, so nobody has to say what it may hold.
 * Every other type is classified in tables.ts: the list says what is harmless, because a
 * list of what is text would miss the next type that can carry it.
 */
const plainTypes = `'{uuid,bool,int2,int4,int8,numeric,float4,float8,date,timestamptz,timestamp,time,timetz,interval}'`;

/** One right of a role, as `role RIGHT` or `role RIGHT(column)`, and whether it may be passed on. */
const grantText = (column = `''`): string =>
  `coalesce(g.rolname, 'PUBLIC') || ' ' || a.privilege_type || ${column}
     || CASE WHEN a.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END`;

interface LiveTable {
  name: string;
  owner: string;
  is_forced: boolean;
  /** The owner's own rights are left out. */
  grants: string[];
  /** Columns whose type is not on the list of plain types. */
  to_classify: string[];
  columns: string[];
  /** Columns that may be empty. */
  nullable: string[];
  has_id_without_default: boolean;
}

/**
 * Compares the database with `tables.ts` and names every difference: tables and their
 * columns, row security, rights, policies, owners, keys, indexes, tables below others,
 * views, sequences, triggers, rules, and the rights on schemas, on languages, on server
 * parameters and on what is made later; for a table that grows by month also its months;
 * and every function with `functions.ts`, its definition included. An empty list is the
 * only good answer.
 *
 * It does not read what a superuser granted on the system's own tables, to PUBLIC neither,
 * nor rights on tablespaces. A unique key or a check of a table that was dropped is not
 * reported: tables.ts does not declare them. The trigger `key_of_one_firm` of the keys rests
 * on one, `wrapping_key_practice`.
 *
 * It opens a connection of its own, as a role that may create a schema: to compare
 * policies it applies the generated ones to an empty copy of each table and lets
 * PostgreSQL say whether the two are the same, in a transaction that is rolled back. With the
 * name of a database it asks that connection for it first, and goes on in no other.
 */
export async function catalogueDifferences(
  url: string,
  tables: Table[] = declaredTables,
  months: MonthsAsked | null = { now: new Date(), atLeast: startProfile.alertBelow },
  functions: DeclaredFunction[] = declaredFunctions,
  signal?: AbortSignal,
  {
    database,
    ...roles
  }: Pick<DeclaredRoles, 'owners' | 'logins'> & { database?: string } = productRoles,
): Promise<string[]> {
  // An unsound declaration would be compared as if it were right, and rendered as it stands.
  const unsound = declarationProblems(tables, roles.logins, roles.owners);
  if (unsound.length > 0) return unsound;
  if (months !== null) countOfMonths(months.atLeast);

  const names = namesOf(roles);
  const client = await openClient(url, { signal });
  try {
    if (database !== undefined) await askDatabase(client, database);
    const { rows: live } = await client.query<LiveTable>(tablesQuery);
    const declared = new Map(tables.map((table) => [table.name, table]));
    const found = new Set(live.map(({ name }) => name));
    const comparable: Table[] = [];

    const perTable = live.flatMap((table) => {
      const said = (text: string): string => `${table.name}: ${text}`;
      const declaration = declared.get(table.name);
      if (declaration === undefined) return [said('not declared in tables.ts')];
      const generated = generate(declaration);
      const wanted = wantedGrants(generated);
      const has = (column: string): boolean => table.columns.includes(column);
      const { shape } = declaration;
      const isOfAFirm = shape.by === 'practice' || shape.by === 'firm' || shape.by === 'account';
      const needed = [
        ...(isOfAFirm || (declaration.ownerWrites ?? []).length > 0 ? ['firm_id'] : []),
        ...(shape.by === 'tenant' ? ['id'] : []),
        ...(shape.by === 'practice' ? [practiceColumn(shape)] : []),
        ...(shape.by === 'account' ? [shape.column] : []),
        ...(shape.by === 'firm' && shape.practice !== undefined ? [shape.practice] : []),
      ];
      const lacking = needed.filter((column) => !has(column));
      const owner = declaration.owner ?? names.tablesOwner;
      // A policy on a column that is not there cannot be made, so it cannot be compared.
      if (lacking.length === 0) comparable.push(declaration);
      const { writableColumns, updatableColumns = [] } = declaration;
      const named = new Set([
        ...Object.keys(declaration.text),
        ...(Array.isArray(writableColumns) ? writableColumns : []),
        ...updatableColumns,
      ]);
      const forced = generated.isForced
        ? 'row security is not enabled and forced'
        : 'has row security and is declared a platform table';
      return [
        ...(table.is_forced === generated.isForced ? [] : [said(forced)]),
        ...table.grants
          .filter((grant) => !wanted.includes(grant))
          .map((grant) => said(`${grant} is held and not declared`)),
        ...wanted
          .filter((grant) => !table.grants.includes(grant))
          .map((grant) => said(`${grant} is declared and not held`)),
        ...table.to_classify
          .filter((column) => !Object.hasOwn(declaration.text, column))
          .map((column) => said(`the column ${column} is not classified in tables.ts`)),
        ...[...named]
          .filter((column) => !has(column))
          .map((column) => said(`tables.ts names the column ${column}, which is not there`)),
        ...lacking.map((column) =>
          said(`its shape needs the column ${column}, which is not there`),
        ),
        ...(isOfAFirm && table.nullable.includes('firm_id') ? [said('firm_id may be empty')] : []),
        ...(shape.by === 'platform'
          ? ['firm_id', 'practice_id']
              .filter(has)
              .map((column) => said(`holds ${column} and is declared a platform table`))
          : []),
        ...(table.has_id_without_default ? [said('id does not default to uuidv7()')] : []),
        ...(table.owner === owner
          ? []
          : [said(`belongs to ${table.owner}, and tables.ts says ${owner}`)]),
      ];
    });
    const missing = tables
      .filter(({ name }) => !found.has(name))
      .map(({ name }) => `${name}: declared in tables.ts and not in the database`);

    const elsewhere = [];
    for (const query of [
      keys,
      indexes,
      below,
      otherRelations(names),
      strangeOwners(names),
      functionRights,
      switchedOffAndRules,
      schemaRights(names),
      defaultRights(names),
      outsideSchemas(names),
    ]) {
      const { rows } = await client.query<{ difference: string }>(query);
      elsewhere.push(...rows.map(({ difference }) => difference));
    }
    const tenants = tables.filter(({ shape }) => shape.by === 'tenant').map(({ name }) => name);
    const { rows: holders } = await client.query<FirmHolder>(firmHolders);
    elsewhere.push(...withoutAFirm(holders, tenants));
    const { rows: telling } = await client.query<{ difference: string }>(tenantIndexes, [tenants]);
    elsewhere.push(...telling.map(({ difference }) => difference));
    const { rows: triggers } = await client.query<LiveTrigger>(triggersQuery);
    elsewhere.push(...triggerDifferences(triggers, tables));
    const policies = await policyDifferences(client, comparable);
    const { rows: divided } = await client.query<Divided>(dividedQuery);
    const monthly = [
      ...divided.flatMap((table) => monthDifferences(table, declared.get(table.name), months)),
      ...tables
        .filter(({ name, monthly }) => monthly && found.has(name))
        .filter(({ name }) => !divided.some((table) => table.name === name))
        .map((table) => notByItsKey(table)),
    ];
    const system = systemDifferences(await liveSystemRights(client), roles);
    const routines = functionDifferences(
      await liveFunctionsOf(client),
      functions,
      names.tablesOwner,
    );
    return [
      ...perTable,
      ...missing,
      ...policies,
      ...elsewhere,
      ...monthly,
      ...routines,
      ...system,
    ].sort();
  } finally {
    await client.end();
  }
}

const wantedGrants = ({ grants }: Generated): string[] =>
  grants.flatMap(({ role, right, columns }) =>
    columns === null
      ? [`${role} ${right}`]
      : columns.map((column) => `${role} ${right}(${column})`),
  );

const tablesQuery = `
  SELECT n.nspname || '.' || c.relname AS name,
         pg_catalog.pg_get_userbyid(c.relowner)::text AS owner,
         c.relrowsecurity AND c.relforcerowsecurity AS is_forced,
         ARRAY(SELECT ${grantText()}
                 FROM pg_catalog.aclexplode(c.relacl) a
                 LEFT JOIN pg_catalog.pg_roles g ON g.oid = a.grantee
                WHERE a.grantee <> c.relowner
               UNION ALL
               SELECT ${grantText(`'(' || t.attname || ')'`)}
                 FROM pg_catalog.pg_attribute t, pg_catalog.aclexplode(t.attacl) a
                 LEFT JOIN pg_catalog.pg_roles g ON g.oid = a.grantee
                WHERE t.attrelid = c.oid AND NOT t.attisdropped) AS grants,
         ARRAY(SELECT t.attname::text
                 FROM pg_catalog.pg_attribute t
                 JOIN pg_catalog.pg_type y ON y.oid = t.atttypid
                 JOIN pg_catalog.pg_type b ON b.oid =
                      CASE WHEN y.typcategory = 'A' AND y.typelem <> 0 THEN y.typelem ELSE y.oid END
                WHERE t.attrelid = c.oid AND t.attnum > 0 AND NOT t.attisdropped
                  AND NOT (b.typtype = 'e'
                           OR (b.typnamespace = 'pg_catalog'::pg_catalog.regnamespace
                               AND b.typname = ANY (${plainTypes})))
                ORDER BY 1) AS to_classify,
         ARRAY(SELECT t.attname::text FROM pg_catalog.pg_attribute t
                WHERE t.attrelid = c.oid AND t.attnum > 0 AND NOT t.attisdropped) AS columns,
         ARRAY(SELECT t.attname::text FROM pg_catalog.pg_attribute t
                WHERE t.attrelid = c.oid AND t.attnum > 0 AND NOT t.attisdropped
                  AND NOT t.attnotnull) AS nullable,
         EXISTS (SELECT FROM pg_catalog.pg_attribute t
                   LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = t.attrelid AND d.adnum = t.attnum
                  WHERE t.attrelid = c.oid AND t.attname = 'id' AND NOT t.attisdropped
                    AND pg_catalog.pg_get_expr(d.adbin, d.adrelid) IS DISTINCT FROM 'uuidv7()'
                ) AS has_id_without_default
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
   -- A table below another is not declared by itself: the query of tables below others looks at it.
   WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition AND ${ours}`;

const policiesOf = `
  SELECT p.polname AS name,
         pg_catalog.concat_ws(' | ', p.polcmd, p.polpermissive,
           ARRAY(SELECT coalesce(g.rolname, 'PUBLIC') FROM pg_catalog.unnest(p.polroles) r (oid)
                   LEFT JOIN pg_catalog.pg_roles g ON g.oid = r.oid ORDER BY 1)::text,
           coalesce(pg_catalog.pg_get_expr(p.polqual, p.polrelid), '-'),
           coalesce(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid), '-')) AS body
    FROM pg_catalog.pg_policy p
   WHERE p.polrelid = $1::pg_catalog.regclass`;

/**
 * The policies that are not the generated ones: by name, command, kind, roles and both
 * conditions. A policy that lets every row through is found here too, because the only
 * generated ones that do are those of an owner the declaration names.
 */
async function policyDifferences(client: Client, tables: Table[]): Promise<string[]> {
  const read = async (table: string): Promise<Map<string, string>> => {
    const { rows } = await client.query<{ name: string; body: string }>(policiesOf, [table]);
    return new Map(rows.map(({ name, body }) => [name, body]));
  };
  const differences: string[] = [];
  await client.query('BEGIN');
  try {
    await client.query('CREATE SCHEMA rcm_compare');
    for (const [index, table] of tables.entries()) {
      const copy = `rcm_compare.t${String(index)}`;
      await client.query(`CREATE TABLE ${copy} (LIKE ${table.name})`);
      const policies = render(table, copy)
        .split('\n')
        .filter((statement) => statement.startsWith('CREATE POLICY'));
      for (const policy of policies) await client.query(policy);

      const [lives, generated] = [await read(table.name), await read(copy)];
      for (const name of new Set([...lives.keys(), ...generated.keys()])) {
        if (lives.get(name) === generated.get(name)) continue;
        const what = !generated.has(name)
          ? 'is not a generated one'
          : !lives.has(name)
            ? 'is missing'
            : 'differs from the generated one';
        differences.push(`${table.name}: the policy ${name} ${what}`);
      }
    }
  } finally {
    await client.query('ROLLBACK');
  }
  return differences;
}

// Each query below returns one column, `difference`.

/**
 * Foreign keys. One that changes or removes rows by itself would do to a fact what no role
 * may. One that is not enforced holds nothing. One to a table of a firm pairs the firm on
 * both sides, at the same place, or a row could point into another firm.
 */
const keys = `
  SELECT n.nspname || '.' || c.relname || ': the foreign key ' || k.conname || ' ' || w.what AS difference
    FROM pg_catalog.pg_constraint k
    JOIN pg_catalog.pg_class c ON c.oid = k.conrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
   CROSS JOIN LATERAL (
         SELECT 'changes or removes rows by itself' AS what
          WHERE k.confdeltype NOT IN ('a', 'r') OR k.confupdtype NOT IN ('a', 'r')
         UNION ALL
         SELECT 'is not enforced' WHERE NOT k.conenforced
         UNION ALL
         SELECT 'is not validated' WHERE k.conenforced AND NOT k.convalidated
         UNION ALL
         SELECT 'does not pair firm_id with firm_id'
          WHERE EXISTS (SELECT FROM pg_catalog.pg_attribute a
                         WHERE a.attrelid = k.confrelid AND a.attname = 'firm_id' AND NOT a.attisdropped)
            AND NOT EXISTS (SELECT FROM pg_catalog.generate_subscripts(k.conkey, 1) i
                              JOIN pg_catalog.pg_attribute a
                                ON a.attrelid = k.conrelid AND a.attnum = k.conkey[i]
                              JOIN pg_catalog.pg_attribute b
                                ON b.attrelid = k.confrelid AND b.attnum = k.confkey[i]
                             WHERE a.attname = 'firm_id' AND b.attname = 'firm_id')) w
   WHERE k.contype = 'f' AND k.conparentid = 0 AND ${ours}`;

interface FirmHolder {
  name: string;
  /**
   * What `firm_id` is paired with in each foreign key that is enforced, validated and
   * asked for every row.
   */
  parents: { parent: string; column: string }[];
}

/** Every table that holds `firm_id`, with what that column refers to. A part is not asked. */
const firmHolders = `
  SELECT n.nspname || '.' || c.relname AS name,
         ARRAY(SELECT pg_catalog.json_build_object(
                        'parent', pn.nspname || '.' || pc.relname, 'column', b.attname)
                 FROM pg_catalog.pg_constraint k
                CROSS JOIN LATERAL pg_catalog.generate_subscripts(k.conkey, 1) i
                 JOIN pg_catalog.pg_attribute b
                   ON b.attrelid = k.confrelid AND b.attnum = k.confkey[i]
                 JOIN pg_catalog.pg_class pc ON pc.oid = k.confrelid
                 JOIN pg_catalog.pg_namespace pn ON pn.oid = pc.relnamespace
                WHERE k.conrelid = c.oid AND k.contype = 'f' AND k.conenforced AND k.convalidated
                  AND k.conkey[i] = f.attnum
                  -- With an empty column in it a key is not asked at all, unless it is
                  -- matched in full: then firm_id beside it could hold anything.
                  AND (k.confmatchtype = 'f'
                       OR NOT EXISTS (SELECT FROM pg_catalog.pg_attribute o
                                       WHERE o.attrelid = k.conrelid AND o.attnum = ANY (k.conkey)
                                         AND o.attnum <> f.attnum AND NOT o.attnotnull))) AS parents
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_attribute f
      ON f.attrelid = c.oid AND f.attname = 'firm_id' AND NOT f.attisdropped
   WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition AND ${ours}
   ORDER BY 1`;

/**
 * A `firm_id` is the key of a firm, or it is only a number: it refers to the `id` of a
 * table declared as the table of the firms, or to the `firm_id` of a table of which that
 * already holds. A table that refers only to itself, or to one that refers to no firm,
 * names no firm.
 */
function withoutAFirm(holders: FirmHolder[], tenants: string[]): string[] {
  const held = new Set<string>();
  for (let grew = true; grew;) {
    grew = false;
    for (const { name, parents } of holders) {
      const holds = parents.some(({ parent, column }) =>
        column === 'id' ? tenants.includes(parent) : column === 'firm_id' && held.has(parent),
      );
      if (holds && !held.has(name)) {
        held.add(name);
        grew = true;
      }
    }
  }
  return holders
    .filter(({ name }) => !held.has(name))
    .map(({ name }) => `${name}: firm_id is not part of a foreign key to a firm`);
}

/**
 * The table of the firms is read by every firm for its own row. A unique index on it
 * other than the key of its `id` would tell one firm, by a refused row, what another firm holds.
 */
const tenantIndexes = `
  SELECT n.nspname || '.' || c.relname || ': the unique index ' || x.relname
         || ' would tell one firm what another holds' AS difference
    FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class c ON c.oid = i.indrelid
    JOIN pg_catalog.pg_class x ON x.oid = i.indexrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
   WHERE i.indisunique
     AND NOT (i.indisprimary AND i.indnkeyatts = 1
              AND EXISTS (SELECT FROM pg_catalog.pg_attribute a
                           WHERE a.attrelid = c.oid AND a.attnum = i.indkey[0]
                             AND a.attname = 'id'))
     AND n.nspname || '.' || c.relname = ANY ($1::text[])`;

/** From which instant the months ahead are counted, and how many are asked at least. */
export interface MonthsAsked {
  now: Date;
  atLeast: number;
}

interface Divided {
  name: string;
  is_part: boolean;
  /** The one column whose ranges divide it, or null when it is divided in another way. */
  range_key: string | null;
  key_type: string | null;
  has_default: boolean;
  /** Those that are whole: one that is not is reported with the other indexes. */
  unique_indexes: number;
  parts: { name: string; bound: string; is_detaching: boolean }[];
}

/** Every table that is divided into parts, with the parts as PostgreSQL states them. */
const dividedQuery = `
  SELECT n.nspname || '.' || c.relname AS name,
         c.relispartition AS is_part,
         CASE WHEN p.partstrat = 'r' AND p.partnatts = 1
              THEN (SELECT a.attname::text FROM pg_catalog.pg_attribute a
                     WHERE a.attrelid = c.oid AND a.attnum = p.partattrs[0]) END AS range_key,
         (SELECT pg_catalog.format_type(a.atttypid, NULL) FROM pg_catalog.pg_attribute a
           WHERE a.attrelid = c.oid AND a.attnum = p.partattrs[0]) AS key_type,
         p.partdefid <> 0 AS has_default,
         (SELECT count(*)::integer FROM pg_catalog.pg_index i
           WHERE i.indrelid = c.oid AND i.indisunique AND i.indisvalid) AS unique_indexes,
         ARRAY(SELECT pg_catalog.json_build_object(
                        'name', k.relname, 'bound', pg_catalog.pg_get_expr(k.relpartbound, k.oid),
                        'is_detaching', h.inhdetachpending)
                 FROM pg_catalog.pg_inherits h
                 JOIN pg_catalog.pg_class k ON k.oid = h.inhrelid
                WHERE h.inhparent = c.oid AND h.inhrelid <> p.partdefid
                ORDER BY k.relname) AS parts
    FROM pg_catalog.pg_partitioned_table p
    JOIN pg_catalog.pg_class c ON c.oid = p.partrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
   WHERE ${ours}`;

const notByItsKey = ({ name, monthly }: Table): string =>
  `${name}: is declared monthly and is not divided by ranges of ${monthly?.key ?? ''}`;

/**
 * A table that grows by month: divided by its declared key and by nothing else, every
 * part one UTC month and named for it, no part for rows without a month, one unique
 * index, and the months ahead that were asked, counted without a gap from the current one.
 */
function monthDifferences(
  table: Divided,
  declaration: Table | undefined,
  months: MonthsAsked | null,
): string[] {
  const said = (text: string): string => `${table.name}: ${text}`;
  if (table.is_part) return [said('is a part of a table and is divided again')];
  // A table that is not declared at all is already reported as such.
  if (declaration === undefined) return [];
  const { monthly } = declaration;
  if (monthly === undefined) return [said('is divided into parts and is not declared monthly')];
  if (table.range_key !== monthly.key) return [notByItsKey(declaration)];
  if (table.key_type !== 'uuid') return [said(`its key ${monthly.key} is not a uuid`)];

  const made = new Set<string>();
  const parts = table.parts.flatMap(({ name, bound, is_detaching }) => {
    // It is still below the parent and takes no row: it is not a month that is made.
    if (is_detaching) return [said(`the part ${name} is half detached`)];
    const [, from = '', to = ''] =
      /^FOR VALUES FROM \('([^']*)'\) TO \('([^']*)'\)$/.exec(bound) ?? [];
    const label = monthOf(from, to);
    if (label === null) return [said(`the part ${name} does not hold one month`)];
    if (name !== `${table.name.split('.')[1] ?? ''}_${label}`) {
      return [said(`the part ${name} holds the month ${label} and is not named for it`)];
    }
    made.add(label);
    return [];
  });
  const ahead = (): string[] => {
    if (months === null) return [];
    const [current, ...later] = monthsFrom(months.now, months.atLeast);
    if (current === undefined || !made.has(current.label)) {
      return [said('the current month has no table')];
    }
    const gap = later.findIndex(({ label }) => !made.has(label));
    return gap === -1
      ? []
      : [said(`months made ahead: ${String(gap)}; asked: ${String(months.atLeast)}`)];
  };
  return [
    ...(table.has_default
      ? [said('has a default part, so a row with no month would be stored')]
      : []),
    ...(table.unique_indexes === 1
      ? []
      : [said(`has ${String(table.unique_indexes)} unique indexes; a monthly table has one`)]),
    ...parts,
    ...ahead(),
  ];
}

/**
 * A unique index of a table of a firm holds the firm among its key columns, or one firm
 * could learn from a refused row what another firm has. The key of `id` alone is the
 * exception. An exclusion constraint needs the same care: only when the firm is compared with
 * `=` does a refused row tell a firm of its own rows alone.
 */
const indexes = `
  SELECT n.nspname || '.' || c.relname || ': ' || w.what AS difference
    FROM pg_catalog.pg_index i
    JOIN pg_catalog.pg_class c ON c.oid = i.indrelid
    JOIN pg_catalog.pg_class x ON x.oid = i.indexrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
   CROSS JOIN LATERAL (
         SELECT 'the exclusion constraint ' || x.relname || ' does not hold firm_id with =' AS what
          WHERE i.indisexclusion AND NOT c.relispartition
            AND NOT EXISTS (SELECT FROM pg_catalog.pg_constraint k
                             CROSS JOIN LATERAL unnest(k.conkey, k.conexclop) AS e (attnum, operator)
                              JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum = e.attnum
                              JOIN pg_catalog.pg_operator o ON o.oid = e.operator
                             WHERE k.conindid = i.indexrelid AND k.contype = 'x'
                               AND a.attname = 'firm_id' AND o.oprname = '=')
         UNION ALL
         SELECT 'the unique index ' || x.relname || ' does not hold firm_id'
          WHERE i.indisunique AND NOT c.relispartition
            AND EXISTS (SELECT FROM pg_catalog.pg_attribute a
                         WHERE a.attrelid = c.oid AND a.attname = 'firm_id' AND NOT a.attisdropped)
            AND NOT EXISTS (SELECT FROM pg_catalog.pg_attribute a
                             WHERE a.attrelid = c.oid AND a.attname = 'firm_id'
                               AND a.attnum = ANY ((i.indkey::int2[])[0:i.indnkeyatts - 1]))
            AND NOT (i.indnkeyatts = 1
                     AND EXISTS (SELECT FROM pg_catalog.pg_attribute a
                                  WHERE a.attrelid = c.oid AND a.attnum = i.indkey[0]
                                    AND a.attname = 'id'))
         UNION ALL
         -- A build that was ended, or an index of a parent that a part of it lacks.
         SELECT 'the index ' || x.relname || ' is not valid' WHERE NOT i.indisvalid) w
   WHERE ${ours}`;

/**
 * A table below another. Read by its own name it is outside its parent's policies, so it
 * has row security forced and gives no role a right; and it has nothing of its own: no
 * policy, no check, no index and no other schema than its parent. Plain inheritance is not used: the
 * parent would show the rows of its child under its own policies.
 */
const below = `
  SELECT n.nspname || '.' || c.relname || ': ' || w.what AS difference
    FROM pg_catalog.pg_inherits h
    JOIN pg_catalog.pg_class c ON c.oid = h.inhrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_class pc ON pc.oid = h.inhparent
    JOIN pg_catalog.pg_namespace pn ON pn.oid = pc.relnamespace
   CROSS JOIN LATERAL (
         SELECT 'inherits from ' || pn.nspname || '.' || pc.relname AS what
          WHERE NOT c.relispartition
         UNION ALL
         SELECT 'row security is not enabled and forced'
          WHERE c.relispartition AND NOT (c.relrowsecurity AND c.relforcerowsecurity)
         UNION ALL
         SELECT ${grantText()} || ' is held on it'
           FROM pg_catalog.aclexplode(c.relacl) a
           LEFT JOIN pg_catalog.pg_roles g ON g.oid = a.grantee
          WHERE c.relispartition AND a.grantee <> c.relowner
         UNION ALL
         SELECT ${grantText(`'(' || t.attname || ')'`)} || ' is held on it'
           FROM pg_catalog.pg_attribute t, pg_catalog.aclexplode(t.attacl) a
           LEFT JOIN pg_catalog.pg_roles g ON g.oid = a.grantee
          WHERE c.relispartition AND t.attrelid = c.oid AND NOT t.attisdropped
         UNION ALL
         SELECT 'is in another schema than ' || pn.nspname || '.' || pc.relname
          WHERE c.relispartition AND pn.oid <> n.oid
         UNION ALL
         SELECT 'has the policy ' || y.polname || ' of its own'
           FROM pg_catalog.pg_policy y
          WHERE c.relispartition AND y.polrelid = c.oid
         UNION ALL
         SELECT 'has the check ' || k.conname || ' of its own'
           FROM pg_catalog.pg_constraint k
          WHERE c.relispartition AND k.conrelid = c.oid AND k.contype = 'c' AND k.conislocal
         UNION ALL
         -- A unique one would tell one firm what another firm holds in that part.
         SELECT 'the index ' || x.relname || ' is on this part only'
           FROM pg_catalog.pg_index i
           JOIN pg_catalog.pg_class x ON x.oid = i.indexrelid
          WHERE c.relispartition AND i.indrelid = c.oid
            AND NOT EXISTS (SELECT FROM pg_catalog.pg_inherits ih
                             WHERE ih.inhrelid = i.indexrelid)) w
   WHERE c.relkind IN ('r', 'p') AND ${ours}`;

/**
 * What is not a table. A view reads with its reader's rights and gives a login nothing but
 * SELECT; a sequence gives nothing; stored views and tables of another server are not used.
 */
const otherRelations = (names: RoleNames): string => `
  SELECT n.nspname || '.' || c.relname || ': ' || w.what AS difference
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
   CROSS JOIN LATERAL (
         SELECT 'a materialised view is not allowed' AS what WHERE c.relkind = 'm'
         UNION ALL
         SELECT 'a table of another server is not allowed' WHERE c.relkind = 'f'
         UNION ALL
         SELECT 'the view does not read with its reader''s rights: write security_invoker = true'
          WHERE c.relkind = 'v'
            AND NOT coalesce(c.reloptions @> ARRAY['security_invoker=true'], false)
         UNION ALL
         SELECT ${grantText()} || ' is held on it'
           FROM pg_catalog.aclexplode(c.relacl) a
           LEFT JOIN pg_catalog.pg_roles g ON g.oid = a.grantee
          WHERE a.grantee <> c.relowner
            AND NOT (c.relkind = 'v' AND a.privilege_type = 'SELECT' AND NOT a.is_grantable
                     AND coalesce(g.rolname IN (${names.logins}), false))
         UNION ALL
         SELECT ${grantText(`'(' || t.attname || ')'`)} || ' is held on it'
           FROM pg_catalog.pg_attribute t, pg_catalog.aclexplode(t.attacl) a
           LEFT JOIN pg_catalog.pg_roles g ON g.oid = a.grantee
          WHERE t.attrelid = c.oid AND NOT t.attisdropped) w
   WHERE c.relkind IN ('v', 'm', 'f', 'S') AND ${ours}`;

/** Whatever of ours belongs to a role that is not an owner of roles.ts: that role could change it. */
const strangeOwners = (names: RoleNames): string => `
  SELECT o.name || ': owned by ' || pg_catalog.pg_get_userbyid(o.owner)
         || ', which is not an owner of roles.ts' AS difference
    FROM (SELECT n.nspname || '.' || c.relname AS name, c.relowner AS owner
            FROM pg_catalog.pg_class c
            JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
           WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S') AND ${ours}
          UNION ALL
          SELECT p.oid::pg_catalog.regprocedure::text, p.proowner
            FROM pg_catalog.pg_proc p
            JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
           WHERE ${ours}
          UNION ALL
          SELECT 'schema ' || n.nspname, n.nspowner
            FROM pg_catalog.pg_namespace n
           WHERE ${ours} AND n.nspname <> 'public') o
   WHERE pg_catalog.pg_get_userbyid(o.owner) NOT IN (${names.owners})`;

/** Functions. None is for every role; what else holds of each is compared with functions.ts. */
const functionRights = `
  SELECT p.oid::pg_catalog.regprocedure || ': ' || w.what AS difference
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
   CROSS JOIN LATERAL (
         SELECT 'every role may run this function' AS what
          WHERE EXISTS (SELECT FROM pg_catalog.aclexplode(
                                 coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
                         WHERE a.grantee = 0)
         UNION ALL
         SELECT ${grantText()} || ' is held on it'
           FROM pg_catalog.aclexplode(p.proacl) a
           LEFT JOIN pg_catalog.pg_roles g ON g.oid = a.grantee
          WHERE a.is_grantable AND a.grantee <> p.proowner) w
   WHERE ${ours}`;

/**
 * Who may execute the functions of PostgreSQL that work across firms, in both directions: a
 * right too many opens a lock or a file to a login, and one too few stops the queue.
 */
const liveSystemRights = async (client: Client): Promise<string[]> => {
  const { rows } = await client.query<{ held: string }>(
    `SELECT p.oid::pg_catalog.regprocedure || ': ' || ${grantText()} AS held
       FROM pg_catalog.pg_proc p
      CROSS JOIN LATERAL pg_catalog.aclexplode(
            coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
       LEFT JOIN pg_catalog.pg_roles g ON g.oid = a.grantee
      WHERE p.pronamespace = 'pg_catalog'::pg_catalog.regnamespace
        AND p.proname ~ $1 AND a.grantee <> p.proowner`,
    [revokedFunctions],
  );
  return rows.map(({ held }) => held);
};
function systemDifferences(
  held: string[],
  { owners, logins }: Pick<DeclaredRoles, 'owners' | 'logins'>,
): string[] {
  const declared = systemRights(owners, logins).flatMap(({ role, functions }) =>
    functions.map((one) => `${one}: ${role} EXECUTE`),
  );
  return [
    ...held
      .filter((one) => !declared.includes(one))
      .map((one) => `${one} is held and not declared in bootstrap.ts`),
    ...declared
      .filter((one) => !held.includes(one))
      .map((one) => `${one} is declared in bootstrap.ts and not held`),
  ];
}

interface LiveFunction {
  id: string;
  isAggregate: boolean;
  owner: string;
  definer: boolean;
  /** Whether PostgreSQL reads the names in its body when it runs, and not when it is made. */
  late: boolean;
  path: string | null;
  marks: string;
  execute: string[];
  body: string;
}

const fixedPath = 'search_path=pg_catalog, pg_temp';

/**
 * Every function of ours as it stands. The definition is printed with nothing in the
 * search path, so that every name in it carries its schema whoever asks.
 */
const liveFunctions = `
  SELECT p.oid::pg_catalog.regprocedure::text AS id,
         p.prokind = 'a' AS "isAggregate",
         pg_catalog.pg_get_userbyid(p.proowner) AS owner,
         p.prosecdef AS definer,
         p.prosqlbody IS NULL AS late,
         (SELECT s.setting FROM pg_catalog.unnest(p.proconfig) s (setting)
           WHERE s.setting LIKE 'search_path=%') AS path,
         p.provolatile::text || p.proparallel::text AS marks,
         ARRAY(SELECT g.rolname::text
                 FROM pg_catalog.aclexplode(p.proacl) a
                 JOIN pg_catalog.pg_roles g ON g.oid = a.grantee
                WHERE a.privilege_type = 'EXECUTE' AND a.grantee <> p.proowner
                ORDER BY 1) AS execute,
         CASE WHEN p.prokind IN ('f', 'p')
              THEN pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
                     pg_catalog.pg_get_functiondef(p.oid), 'UTF8')), 'hex')
              ELSE '' END AS body
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
   WHERE ${ours}
   ORDER BY 1`;

async function liveFunctionsOf(client: Client): Promise<LiveFunction[]> {
  await client.query('BEGIN');
  try {
    await client.query('SET LOCAL search_path = pg_catalog');
    return (await client.query<LiveFunction>(liveFunctions)).rows;
  } finally {
    await client.query('ROLLBACK');
  }
}

/** The definition of every function of a database, by its name: what `pnpm schema` writes. */
export async function functionBodies(url: string): Promise<Record<string, string>> {
  const client = await openClient(url);
  try {
    return Object.fromEntries((await liveFunctionsOf(client)).map(({ id, body }) => [id, body]));
  } finally {
    await client.end();
  }
}

function functionDifferences(
  live: LiveFunction[],
  declared: DeclaredFunction[],
  tablesOwner: string,
): string[] {
  const wanted = new Map(declared.map((one) => [functionId(one), one]));
  const found = new Set(live.map(({ id }) => id));
  return [
    ...live.flatMap((one) => {
      const said = (text: string): string => `${one.id}: ${text}`;
      // An aggregate has no definition to pin, so its parts could change unseen.
      if (one.isAggregate) return [said('an aggregate, and the list of functions holds none')];
      const declaration = wanted.get(one.id);
      if (declaration === undefined) {
        return [
          said(
            one.definer
              ? "runs with its owner's rights and is not declared in functions.ts"
              : 'not declared in functions.ts',
          ),
        ];
      }
      const rights = (definer: boolean): string => (definer ? "its owner's" : "its caller's");
      return [
        ...(one.body === declaration.body
          ? []
          : [said('its definition is not the one in function-bodies.json')]),
        ...(one.owner === declaration.owner
          ? []
          : [said(`belongs to ${one.owner}, and functions.ts says ${declaration.owner}`)]),
        // The owner of tables owns the schemas and could drop what stands in them: nothing
        // may run as that role but a migration.
        ...(one.definer && one.owner === tablesOwner
          ? [
              said(
                `runs with the rights of ${tablesOwner}, and nothing may run as the owner of tables`,
              ),
            ]
          : []),
        ...(one.definer === declaration.definer
          ? []
          : [
              said(
                `runs with ${rights(one.definer)} rights, and functions.ts says ${rights(declaration.definer)}`,
              ),
            ]),
        // A name without its schema is looked up along the path, and a caller sets the path.
        ...((one.definer || one.late) && one.path !== fixedPath
          ? [said('its search path is not fixed to pg_catalog, pg_temp')]
          : []),
        ...(declaration.reader && one.marks !== 'sr'
          ? [said('a scope reader is stable and parallel restricted, and this one is not')]
          : []),
        ...one.execute
          .filter((role) => !declaration.execute.includes(role))
          .map((role) => said(`${role} may execute it, and functions.ts does not say so`)),
        ...declaration.execute
          .filter((role) => !one.execute.includes(role))
          .map((role) => said(`${role} may not execute it, and functions.ts says so`)),
      ];
    }),
    ...declared
      .map(functionId)
      .filter((id) => !found.has(id))
      .map((id) => `${id}: declared in functions.ts and not in the database`),
  ];
}

interface LiveTrigger {
  table: string;
  name: string;
  definition: string;
}
const triggersQuery = `
  SELECT n.nspname || '.' || c.relname AS "table", t.tgname AS name,
         pg_catalog.pg_get_triggerdef(t.oid) AS definition
    FROM pg_catalog.pg_trigger t
    JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
   WHERE NOT t.tgisinternal AND ${ours}`;

/** A trigger changes what a statement does: each is one that its table declares, as it is declared. */
function triggerDifferences(live: LiveTrigger[], tables: Table[]): string[] {
  const declared = new Map(
    tables.flatMap(({ name: table, triggers = {} }) =>
      Object.entries(triggers).map(([name, definition]) => [`${table} ${name}`, definition]),
    ),
  );
  const found = new Set(live.map(({ table, name }) => `${table} ${name}`));
  return [
    ...live.flatMap(({ table, name, definition }) => {
      const wanted = declared.get(`${table} ${name}`);
      if (wanted === undefined) return [`${table}: has the trigger ${name}`];
      return wanted === definition
        ? []
        : [`${table}: the trigger ${name} is not the one that tables.ts declares`];
    }),
    ...[...declared.keys()]
      .filter((key) => !found.has(key))
      .map((key) => {
        const [table = '', name = ''] = key.split(' ');
        return `${table}: the trigger ${name} is declared in tables.ts and not in the database`;
      }),
  ];
}

/** A trigger that is there and does not fire, and rules: none is declared, so none is allowed. */
const switchedOffAndRules = `
  SELECT n.nspname || '.' || c.relname || ': ' || w.what AS difference
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
   CROSS JOIN LATERAL (
         SELECT 'the trigger ' || t.tgname || ' is switched off' AS what
           FROM pg_catalog.pg_trigger t WHERE t.tgrelid = c.oid AND t.tgenabled <> 'O'
         UNION ALL
         SELECT 'has the rule ' || r.rulename
           FROM pg_catalog.pg_rewrite r WHERE r.ev_class = c.oid AND r.rulename <> '_RETURN') w
   WHERE ${ours}`;

/**
 * On a schema a login or an owner holds USAGE and nothing else, and no other role holds
 * anything. In the schema of the platform every owner also makes its own things.
 */
const schemaRights = (names: RoleNames): string => `
  SELECT 'schema ' || n.nspname || ': ' || ${grantText()} || ' is held on it' AS difference
    FROM pg_catalog.pg_namespace n
   CROSS JOIN LATERAL pg_catalog.aclexplode(
         coalesce(n.nspacl, pg_catalog.acldefault('n', n.nspowner))) a
    LEFT JOIN pg_catalog.pg_roles g ON g.oid = a.grantee
   WHERE ${ours} AND a.grantee <> n.nspowner
     AND NOT (a.privilege_type = 'USAGE' AND NOT a.is_grantable
              AND coalesce(g.rolname IN (${names.logins}, ${names.owners}), false))
     AND NOT (a.privilege_type = 'CREATE' AND NOT a.is_grantable AND n.nspname = 'platform'
              AND coalesce(g.rolname IN (${names.owners}), false))`;

/** Nothing that is made later comes with a right for anybody but its maker. */
const defaultRights = (names: RoleNames): string => `
  SELECT 'what ' || pg_catalog.pg_get_userbyid(d.defaclrole) || ' makes later'
         || coalesce(' in ' || n.nspname, '') || ': ' || ${grantText()} || ' comes with it' AS difference
    FROM pg_catalog.pg_default_acl d
    LEFT JOIN pg_catalog.pg_namespace n ON n.oid = d.defaclnamespace
   CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) a
    LEFT JOIN pg_catalog.pg_roles g ON g.oid = a.grantee
   WHERE a.grantee <> d.defaclrole
  UNION ALL
  -- The bootstrap file takes EXECUTE on later functions from PUBLIC. That stands as a row
  -- here; when the row is gone, the built-in default is back and gives it to everybody.
  SELECT 'what ' || o.name || ' makes later: every role may run its functions'
    FROM pg_catalog.unnest(ARRAY[${names.owners}]) o (name)
   WHERE NOT EXISTS (SELECT FROM pg_catalog.pg_default_acl d
                      WHERE pg_catalog.pg_get_userbyid(d.defaclrole) = o.name
                        AND d.defaclnamespace = 0 AND d.defaclobjtype = 'f')`;

/**
 * What belongs to no schema. An event trigger runs on every change of the schema. A right
 * to set a server parameter can switch off what the rules of a table rest on: with
 * `session_replication_role` a role would switch off foreign keys and triggers.
 */
const outsideSchemas = (names: RoleNames): string => `
  SELECT 'the event trigger ' || e.evtname || ' is not allowed' AS difference
    FROM pg_catalog.pg_event_trigger e
  UNION ALL
  SELECT 'parameter ' || p.parname || ': ' || ${grantText()} || ' is held on it'
    FROM pg_catalog.pg_parameter_acl p
   CROSS JOIN LATERAL pg_catalog.aclexplode(p.paracl) a
    LEFT JOIN pg_catalog.pg_roles g ON g.oid = a.grantee
   WHERE NOT coalesce(g.rolsuper, false)
  UNION ALL
  -- Whoever may use a procedural language may run any block of it: owners only.
  SELECT 'language ' || l.lanname || ': ' || ${grantText()} || ' is held on it'
    FROM pg_catalog.pg_language l
   CROSS JOIN LATERAL pg_catalog.aclexplode(
         coalesce(l.lanacl, pg_catalog.acldefault('l', l.lanowner))) a
    LEFT JOIN pg_catalog.pg_roles g ON g.oid = a.grantee
   WHERE l.lanispl AND a.grantee <> l.lanowner
     AND NOT (NOT a.is_grantable AND coalesce(g.rolname IN (${names.owners}), false))`;
