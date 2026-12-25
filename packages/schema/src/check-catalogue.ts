import type { Client } from 'pg';
import { generate, render, type Generated } from './generate.ts';
import { tables as declaredTables, type Table } from './tables.ts';

/** Everything of ours: no system schema. */
const ours = `n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'`;

interface LiveTable {
  name: string;
  is_forced: boolean;
  /** Each as `role RIGHT` or `role RIGHT(column)`; the owner's own rights are left out. */
  grants: string[];
  /** Columns of text, JSON or bytes. */
  text_columns: string[];
  columns: string[];
  has_id_without_default: boolean;
}

/**
 * Compares the tables, rights, policies, keys, views and functions of the database with
 * `tables.ts` and names every difference. An empty list is the only good answer.
 *
 * The client must be able to create a schema: to compare policies it applies the generated
 * ones to an empty copy of each table and lets PostgreSQL say whether the two are the
 * same. That happens in a transaction that is rolled back.
 */
export async function catalogueDifferences(
  client: Client,
  tables: Table[] = declaredTables,
): Promise<string[]> {
  const { rows: live } = await client.query<LiveTable>(`
    SELECT n.nspname || '.' || c.relname AS name,
           c.relrowsecurity AND c.relforcerowsecurity AS is_forced,
           ARRAY(SELECT coalesce(g.rolname, 'PUBLIC') || ' ' || a.privilege_type
                   FROM pg_catalog.aclexplode(c.relacl) a
                   LEFT JOIN pg_catalog.pg_roles g ON g.oid = a.grantee
                  WHERE a.grantee <> c.relowner
                 UNION ALL
                 SELECT coalesce(g.rolname, 'PUBLIC') || ' ' || a.privilege_type || '(' || t.attname || ')'
                   FROM pg_catalog.pg_attribute t, pg_catalog.aclexplode(t.attacl) a
                   LEFT JOIN pg_catalog.pg_roles g ON g.oid = a.grantee
                  WHERE t.attrelid = c.oid AND NOT t.attisdropped
                  ORDER BY 1) AS grants,
           ARRAY(SELECT t.attname::text FROM pg_catalog.pg_attribute t
                   JOIN pg_catalog.pg_type y ON y.oid = t.atttypid
                   LEFT JOIN pg_catalog.pg_type e ON e.oid = y.typelem AND y.typcategory = 'A'
                  WHERE t.attrelid = c.oid AND t.attnum > 0 AND NOT t.attisdropped
                    AND (coalesce(e.typcategory, y.typcategory) = 'S'
                         OR coalesce(e.typname, y.typname) IN ('json', 'jsonb', 'bytea', 'xml'))
                  ORDER BY 1) AS text_columns,
           ARRAY(SELECT t.attname::text FROM pg_catalog.pg_attribute t
                  WHERE t.attrelid = c.oid AND t.attnum > 0 AND NOT t.attisdropped) AS columns,
           EXISTS (SELECT FROM pg_catalog.pg_attribute t
                     LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = t.attrelid AND d.adnum = t.attnum
                    WHERE t.attrelid = c.oid AND t.attname = 'id' AND NOT t.attisdropped
                      AND pg_catalog.pg_get_expr(d.adbin, d.adrelid) IS DISTINCT FROM 'uuidv7()'
                  ) AS has_id_without_default
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition AND ${ours}
     ORDER BY 1`);

  const declared = new Map(tables.map((table) => [table.name, table]));
  const found = new Map(live.map((table) => [table.name, table]));
  const isCustomer = (name: string): boolean => {
    const shape = declared.get(name)?.shape.by;
    return shape !== undefined && shape !== 'platform';
  };

  const perTable = live.flatMap((table) => {
    const said = (text: string): string => `${table.name}: ${text}`;
    const declaration = declared.get(table.name);
    if (declaration === undefined) return [said('not declared in tables.ts')];
    const generated = generate(declaration);
    const wanted = wantedGrants(generated);
    return [
      ...(table.is_forced === generated.isForced
        ? []
        : [
            said(
              generated.isForced
                ? 'row security is not enabled and forced'
                : 'has row security and is declared a platform table',
            ),
          ]),
      ...table.grants
        .filter((grant) => !wanted.includes(grant))
        .map((grant) => said(`${grant} is held and not declared`)),
      ...wanted
        .filter((grant) => !table.grants.includes(grant))
        .map((grant) => said(`${grant} is declared and not held`)),
      ...table.text_columns
        .filter((column) => !(column in declaration.text))
        .map((column) => said(`the text column ${column} is not classified in tables.ts`)),
      ...[...Object.keys(declaration.text), ...(declaration.writableColumns ?? [])]
        .filter((column) => !table.columns.includes(column))
        .map((column) => said(`tables.ts names the column ${column}, which is not there`)),
      ...(table.has_id_without_default ? [said('id does not default to uuidv7()')] : []),
    ];
  });
  const missing = tables
    .filter(({ name }) => !found.has(name))
    .map(({ name }) => `${name}: declared in tables.ts and not in the database`);

  const present = tables.filter(({ name }) => found.has(name));
  return [
    ...perTable,
    ...missing,
    ...(await policyDifferences(client, present)),
    ...(await keysWithoutFirm(client))
      .filter(({ from, to }) => isCustomer(from) && isCustomer(to))
      .map(
        ({ from, key }) => `${from}: the foreign key ${key} does not hold firm_id on both sides`,
      ),
    ...(await otherObjects(client)),
  ];
}

const wantedGrants = ({ grants }: Generated): string[] =>
  grants
    .flatMap(({ role, right, columns }) =>
      columns === null
        ? [`${role} ${right}`]
        : columns.map((column) => `${role} ${right}(${column})`),
    )
    .sort();

const policiesOf = `
  SELECT p.polname AS name,
         pg_catalog.concat_ws(' | ', p.polcmd, p.polpermissive,
           ARRAY(SELECT coalesce(g.rolname, 'PUBLIC') FROM pg_catalog.unnest(p.polroles) r (oid)
                   LEFT JOIN pg_catalog.pg_roles g ON g.oid = r.oid ORDER BY 1)::text,
           coalesce(pg_catalog.pg_get_expr(p.polqual, p.polrelid), '-'),
           coalesce(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid), '-')) AS body
    FROM pg_catalog.pg_policy p
   WHERE p.polrelid = $1::pg_catalog.regclass`;

/** The policies that are not the generated ones: by name, command, roles and both conditions. */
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
      const isOpen = [...lives.values()].some((body) =>
        body.split(' | ').slice(3).includes('true'),
      );
      if (isOpen) differences.push(`${table.name}: a policy lets every row through`);
    }
  } finally {
    await client.query('ROLLBACK');
  }
  return differences.sort();
}

/** Foreign keys that do not carry the firm on both sides. Without it a key can cross firms. */
async function keysWithoutFirm(
  client: Client,
): Promise<{ from: string; to: string; key: string }[]> {
  const { rows } = await client.query<{ from: string; to: string; key: string }>(`
    SELECT n.nspname || '.' || c.relname AS "from", fn.nspname || '.' || f.relname AS "to",
           k.conname AS key
      FROM pg_catalog.pg_constraint k
      JOIN pg_catalog.pg_class c ON c.oid = k.conrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_catalog.pg_class f ON f.oid = k.confrelid
      JOIN pg_catalog.pg_namespace fn ON fn.oid = f.relnamespace
     WHERE k.contype = 'f' AND ${ours}
       AND NOT (EXISTS (SELECT FROM pg_catalog.pg_attribute a
                         WHERE a.attrelid = k.conrelid AND a.attnum = ANY (k.conkey) AND a.attname = 'firm_id')
            AND EXISTS (SELECT FROM pg_catalog.pg_attribute a
                         WHERE a.attrelid = k.confrelid AND a.attnum = ANY (k.confkey) AND a.attname = 'firm_id'))
     ORDER BY 1, 3`);
  return rows;
}

/** Views that read with their owner's rights, stored views, and functions that every role may run. */
async function otherObjects(client: Client): Promise<string[]> {
  const { rows } = await client.query<{ difference: string }>(`
    SELECT n.nspname || '.' || c.relname || ': ' ||
           CASE c.relkind WHEN 'm' THEN 'a materialised view is not allowed'
                ELSE 'the view does not read with its reader''s rights (security_invoker)' END AS difference
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE ${ours}
       AND (c.relkind = 'm'
            OR (c.relkind = 'v' AND NOT coalesce(c.reloptions @> ARRAY['security_invoker=true'], false)))
    UNION ALL
    SELECT p.oid::pg_catalog.regprocedure || ': every role may run this function'
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
     WHERE ${ours}
       AND EXISTS (SELECT FROM pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
                    WHERE a.grantee = 0)
     ORDER BY 1`);
  return rows.map(({ difference }) => difference);
}
