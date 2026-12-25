import { owners } from './roles.ts';
import { rightsOfKind, type Right, type Table } from './tables.ts';

export interface Grant {
  role: string;
  right: Right;
  /** Null for the whole table. */
  columns: string[] | null;
}

export interface Policy {
  name: string;
  command: Right;
  role: string;
  /** Which rows the command reaches; null for an insert. */
  using: string | null;
  /** What a written row must be; null for a read and a removal. */
  check: string | null;
}

export interface Generated {
  /** Row security enabled and forced. */
  isForced: boolean;
  grants: Grant[];
  policies: Policy[];
}

/** Where the scope readers of record 002 live. */
const scope = 'platform';
const plainName = /^[a-z_][a-z0-9_]*$/;
const permissionName = /^[a-z_]+(?:\.[a-z_]+)+$/;

/**
 * The condition of a shape. Every scope reader stands in a sub-select: it then runs once a
 * statement and its result can be an index condition. The list of practices is cast to an
 * array, because PostgreSQL reads `any((select ...))` as a query of rows and would compare
 * a practice with a whole list.
 */
function condition(shape: Table['shape']): string | null {
  const firm = `firm_id = (select ${scope}.scope_firm())`;
  if (shape.by === 'practice') {
    return `${firm} and ((select ${scope}.scope_all()) or practice_id = any((select ${scope}.scope_practices())::uuid[]))`;
  }
  if (shape.by === 'firm') return `${firm} and (select ${scope}.scope_has('${shape.permission}'))`;
  if (shape.by === 'account')
    return `${firm} and ${shape.column} = (select ${scope}.scope_account())`;
  return null;
}

/** The rights and policies of one table, as data. */
export function generate(table: Table): Generated {
  const rows = condition(table.shape);
  const entries = Object.entries(table.rights).sort(([a], [b]) => a.localeCompare(b));
  const isWrite = (right: Right): boolean => right === 'INSERT' || right === 'UPDATE';
  return {
    isForced: table.shape.by !== 'platform',
    grants: entries.flatMap(([role, rights]) =>
      rights.map((right) => ({
        role,
        right,
        columns: isWrite(right) ? (table.writableColumns ?? null) : null,
      })),
    ),
    policies:
      rows === null
        ? []
        : entries.flatMap(([role, rights]) =>
            rights.map((right) => ({
              name: `${role}_${right.toLowerCase()}`,
              command: right,
              role,
              using: right === 'INSERT' ? null : rows,
              check: isWrite(right) ? rows : null,
            })),
          ),
  };
}

/** The statements that give a table its row security, policies and rights. */
export function render(table: Table, as = table.name): string {
  const { isForced, grants, policies } = generate(table);
  return [
    ...(isForced ? [`ALTER TABLE ${as} ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;`] : []),
    ...policies.map(
      ({ name, command, role, using, check }) =>
        `CREATE POLICY ${name} ON ${as} FOR ${command} TO ${role}` +
        (using === null ? '' : ` USING (${using})`) +
        (check === null ? '' : ` WITH CHECK (${check})`) +
        ';',
    ),
    ...grants.map(
      ({ role, right, columns }) =>
        `GRANT ${right}${columns === null ? '' : ` (${columns.join(', ')})`} ON ${as} TO ${role};`,
    ),
  ].join('\n');
}

/** What is wrong with the declarations themselves, before any database is asked. */
export function declarationProblems(tables: Table[], loginNames: string[]): string[] {
  const seen = new Set<string>();
  return tables.flatMap((table) => {
    const said = (text: string): string => `${table.name}: ${text}`;
    const { shape, kind } = table;
    const isTwice = seen.has(table.name);
    seen.add(table.name);
    const names = [
      ...table.name.split('.'),
      ...(table.writableColumns ?? []),
      ...Object.keys(table.text),
      ...(shape.by === 'account' ? [shape.column] : []),
    ];
    const rights = Object.entries(table.rights);
    return [
      ...(isTwice ? [said('declared twice')] : []),
      ...(table.name.split('.').length === 2 ? [] : [said('name it with its schema')]),
      ...names
        .filter((name) => !plainName.test(name))
        .map((name) => said(`"${name}" is not a plain name`)),
      ...(shape.by === 'firm' && !permissionName.test(shape.permission)
        ? [said('name the permission as area.action')]
        : []),
      ...(shape.by === 'platform' && shape.reason.trim() === ''
        ? [said('say why it is not a customer table')]
        : []),
      ...(shape.by === 'none' && rights.length > 0
        ? [said('a table no role reads gives no role a right')]
        : []),
      ...rights.flatMap(([role, held]) => [
        ...(loginNames.includes(role) ? [] : [said(`${role} is not a login of roles.ts`)]),
        ...held
          .filter((right) => !rightsOfKind[kind].includes(right))
          .map((right) => said(`a table of the kind "${kind}" gives nobody ${right}`)),
        ...(new Set(held).size === held.length ? [] : [said(`${role} holds a right twice`)]),
      ]),
      ...('kept' in table.erase && table.erase.kept.trim() === ''
        ? [said('say why its rows are kept')]
        : []),
      ...(table.export !== true && table.export.not.trim() === ''
        ? [said('say why it is not exported')]
        : []),
    ];
  });
}

/**
 * A new migration file for tables that are already declared: its name, and a text that
 * holds for each table the place of its `CREATE TABLE` and, after it, what the generator
 * gives. The author writes the columns and nothing else.
 */
export function draftMigration(
  words: string,
  names: string[],
  at: Date,
  declared: Table[],
): { name: string; text: string } {
  if (!plainName.test(words))
    throw new Error(`"${words}" is not a name of small letters, digits and _`);
  const [owner] = owners;
  if (owner === undefined) throw new Error('roles.ts declares no owner');
  const parts = names.map((name) => {
    const table = declared.find((candidate) => candidate.name === name);
    if (table === undefined)
      throw new Error(`${name} is not declared in tables.ts: declare it first`);
    return `-- CREATE TABLE ${name} ( ... );\n${render(table)}`;
  });
  const stamp = at.toISOString().replaceAll(/\D/g, '').slice(0, 14);
  return {
    name: `${stamp}_${words}.sql`,
    text: [`-- owner: ${owner.name}`, '-- migrate:up', ...parts, '-- migrate:down', ''].join('\n'),
  };
}
