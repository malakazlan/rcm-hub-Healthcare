import {
  logins as declaredLogins,
  owners as declaredOwners,
  type Login,
  type Owner,
} from './roles.ts';
import { rightsOfKind, type Right, type Table } from './tables.ts';

/** What an owner that changes rows may do beside reading them. */
const changes = ['INSERT', 'UPDATE', 'DELETE'] as const;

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
 * The condition of every policy of a role that logs in: the rows of the table's shape, for a
 * scope that a member of the staff opened. A scope of a job or of the platform is served by
 * none of them (record 002 point 6). A role for another kind of scope gets a condition of its
 * own here, with the change that adds the role.
 */
function condition(shape: Table['shape']): string | null {
  const rows = rowsOf(shape);
  return rows === null ? null : `${rows} and (select ${scope}.scope_is_of_staff())`;
}

/** Stands for a practice where a scope of every practice is asked about one: no row has it. */
const anyPractice = '00000000-0000-0000-0000-000000000000';

/**
 * The rows of a shape. Every scope reader stands in a sub-select: it then runs once a
 * statement and its result can be an index condition. The list of practices is cast to an
 * array, because PostgreSQL reads `any((select ...))` as a query of rows and would compare
 * a practice with a whole list.
 */
function rowsOf(shape: Table['shape']): string | null {
  const firm = `firm_id = (select ${scope}.scope_firm())`;
  if (shape.by === 'tenant') return `id = (select ${scope}.scope_firm())`;
  if (shape.by === 'practice') {
    const column = practiceColumn(shape);
    const ofFirm = shape.firmRows === true ? `${column} is null or ` : '';
    return `${firm} and (${ofFirm}(select ${scope}.scope_all()) or ${column} = any((select ${scope}.scope_practices())::uuid[]))`;
  }
  if (shape.by === 'firm') {
    const reaches = (place: string): string =>
      `(select ${scope}.scope_reaches('${shape.permission}', ${place}))`;
    if (shape.practice === undefined) return `${firm} and ${reaches('null')}`;
    // Held for assigned practices it reaches each one that the scope holds, and is asked of one
    // of them. A scope of every practice lists none, and there any will do.
    const oneHeld = `coalesce((${scope}.scope_practices())[1], '${anyPractice}')`;
    const isHeld = `((select ${scope}.scope_all()) or ${shape.practice} = any((select ${scope}.scope_practices())::uuid[]))`;
    return `${firm} and (${reaches('null')} or (${shape.practice} is not null and ${reaches(oneHeld)} and ${isHeld}))`;
  }
  if (shape.by === 'account')
    return `${firm} and ${shape.column} = (select ${scope}.scope_account())`;
  return null;
}

/** The column of a practice table that holds the practice. */
export const practiceColumn = (shape: { column?: string }): string => shape.column ?? 'practice_id';

/** The rights and policies of one table, as data: the roles that log in, then the owners. */
export function generate(table: Table): Generated {
  const rows = condition(table.shape);
  const entries = Object.entries(table.rights).sort(([a], [b]) => a.localeCompare(b));
  const readers = [...(table.ownerReads ?? [])].sort((a, b) => a.owner.localeCompare(b.owner));
  const writers = [...(table.ownerWrites ?? [])].sort((a, b) => a.localeCompare(b));
  const changers = [...(table.ownerChanges ?? [])].sort((a, b) => a.localeCompare(b));
  const updaters = [...(table.ownerUpdates ?? [])].sort((a, b) => a.owner.localeCompare(b.owner));
  const ofTheFirm = `firm_id = (select ${scope}.scope_firm())`;
  // The table of the firms holds the firm as its own key.
  const ofItsFirm = table.shape.by === 'tenant' ? rowsOf(table.shape) : ofTheFirm;
  const isWrite = (right: Right): boolean => right === 'INSERT' || right === 'UPDATE';
  const isForced = table.shape.by !== 'platform';
  const stated = Array.isArray(table.writableColumns) ? table.writableColumns : null;
  const columnsOf = (right: Right): string[] | null => {
    if (right === 'UPDATE') return table.updatableColumns ?? stated;
    if (right === 'SELECT') return table.readableColumns ?? null;
    return right === 'INSERT' ? stated : null;
  };
  return {
    isForced,
    grants: [
      ...entries.flatMap(([role, rights]) =>
        rights.map((right) => ({
          role,
          right,
          columns: columnsOf(right),
        })),
      ),
      ...readers.map(({ owner, columns }) => ({
        role: owner,
        right: 'SELECT' as const,
        columns: columns === 'all' ? null : columns,
      })),
      ...writers.map((owner) => ({ role: owner, right: 'INSERT' as const, columns: null })),
      ...changers.flatMap((owner) =>
        changes.map((right) => ({ role: owner, right, columns: null })),
      ),
      ...updaters.map(({ owner, columns }) => ({ role: owner, right: 'UPDATE' as const, columns })),
    ],
    policies: [
      ...(rows === null
        ? []
        : entries.flatMap(([role, rights]) =>
            rights.map((right) => ({
              name: `${role}_${right.toLowerCase()}`,
              command: right,
              role,
              using: right === 'INSERT' ? null : rows,
              check: isWrite(right) ? rows : null,
            })),
          )),
      // Every row, unless it says less: what the owner's function asks for is the wall (record
      // 002 point 9).
      ...(isForced
        ? readers.map(({ owner, within }) => ({
            name: `${owner}_select`,
            command: 'SELECT' as const,
            role: owner,
            using: within === 'firm' ? ofItsFirm : 'true',
            check: null,
          }))
        : []),
      // The firm of the scope and no other: the wall of a function that adds rows.
      ...writers.map((owner) => ({
        name: `${owner}_insert`,
        command: 'INSERT' as const,
        role: owner,
        using: null,
        check: ofTheFirm,
      })),
      // Every row of every firm: here too the condition of the function is the wall.
      ...changers.flatMap((owner) =>
        changes.map((right) => ({
          name: `${owner}_${right.toLowerCase()}`,
          command: right,
          role: owner,
          using: right === 'INSERT' ? null : 'true',
          check: isWrite(right) ? 'true' : null,
        })),
      ),
      // The firm of the scope, of the row as it is and as it becomes.
      ...updaters.map(({ owner }) => ({
        name: `${owner}_update`,
        command: 'UPDATE' as const,
        role: owner,
        using: ofItsFirm,
        check: ofItsFirm,
      })),
    ],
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

/** Text about a person: it has no place in a table that is not a customer's. */
const personal = ['patient', 'patient-maskable', 'person'];

/**
 * What is wrong with the declarations themselves, before any database is asked. The
 * generator and the catalogue check trust a declaration only when this list is empty.
 */
export function declarationProblems(
  tables: Table[],
  logins: Login[] = declaredLogins,
  owners: Owner[] = declaredOwners,
): string[] {
  const seen = new Set<string>();
  const placed = new Map<string, string>();
  return tables.flatMap((table) => {
    const said = (text: string): string => `${table.name}: ${text}`;
    const { shape, kind, monthly, lockPlace } = table;
    const { writableColumns, updatableColumns, readableColumns } = table;
    const isPlace =
      lockPlace !== undefined &&
      Number.isInteger(lockPlace.place) &&
      lockPlace.place >= 0 &&
      lockPlace.place <= 8 &&
      Number.isInteger(lockPlace.within) &&
      lockPlace.within >= 0;
    const position = isPlace ? `${String(lockPlace.place)} ${String(lockPlace.within)}` : null;
    const sharedWith = position === null ? undefined : placed.get(position);
    if (position !== null && sharedWith === undefined) placed.set(position, table.name);
    const isTwice = seen.has(table.name);
    seen.add(table.name);
    const columns = Array.isArray(writableColumns) ? writableColumns : [];
    const changed = updatableColumns ?? [];
    const ownerReads = table.ownerReads ?? [];
    const ownerWrites = table.ownerWrites ?? [];
    const ownerChanges = table.ownerChanges ?? [];
    const ownerUpdates = table.ownerUpdates ?? [];
    const names = [
      ...table.name.split('.'),
      ...columns,
      ...changed,
      ...(readableColumns ?? []),
      ...Object.keys(table.text),
      ...ownerReads.flatMap((one) => (Array.isArray(one.columns) ? one.columns : [])),
      ...ownerUpdates.flatMap((one) => one.columns),
      ...(shape.by === 'account' ? [shape.column] : []),
      ...(shape.by === 'practice' && shape.column !== undefined ? [shape.column] : []),
      ...(shape.by === 'firm' && shape.practice !== undefined ? [shape.practice] : []),
      ...(monthly ? [monthly.key] : []),
    ];
    const rights = Object.entries(table.rights);
    const isGiven = (right: Right): boolean => rights.some(([, held]) => held.includes(right));
    const isStated = isGiven('INSERT') || (isGiven('UPDATE') && updatableColumns === undefined);
    const isPlatform = shape.by === 'platform';
    return [
      ...(isTwice ? [said('declared twice')] : []),
      ...(table.owner === undefined || owners.some(({ name }) => name === table.owner)
        ? []
        : [said(`${table.owner} is not an owner of roles.ts`)]),
      ...(table.name.split('.').length === 2 ? [] : [said('name it with its schema')]),
      ...names
        .filter((name) => !plainName.test(name))
        .map((name) => said(`"${name}" is not a plain name`)),
      ...(shape.by === 'firm' && !permissionName.test(shape.permission)
        ? [said('name the permission as area.action')]
        : []),
      ...(isPlatform && shape.reason.trim() === ''
        ? [said('say why it is not a customer table')]
        : []),
      ...ownerReads.flatMap((one, index) => [
        ...(owners.some(({ name }) => name === one.owner)
          ? []
          : [said(`${one.owner} reads as an owner and is not an owner of roles.ts`)]),
        ...(Array.isArray(one.columns) && one.columns.length === 0
          ? [said(`${one.owner} reads as an owner and no column is named`)]
          : []),
        ...(ownerReads.findIndex(({ owner }) => owner === one.owner) === index
          ? []
          : [said(`${one.owner} reads as an owner twice`)]),
        // Its policy would let the owner of the table past the table's own row security.
        ...(one.owner === (table.owner ?? owners[0]?.name)
          ? [said(`${one.owner} owns the table and needs no reading of its own`)]
          : []),
        ...(Array.isArray(one.columns) && new Set(one.columns).size !== one.columns.length
          ? [said(`${one.owner} reads a column twice`)]
          : []),
      ]),
      ...ownerWrites.flatMap((one, index) => [
        ...(owners.some(({ name }) => name === one)
          ? []
          : [said(`${one} writes as an owner and is not an owner of roles.ts`)]),
        ...(ownerWrites.indexOf(one) === index ? [] : [said(`${one} writes as an owner twice`)]),
        ...(one === (table.owner ?? owners[0]?.name)
          ? [said(`${one} owns the table and needs no writing of its own`)]
          : []),
      ]),
      ...ownerChanges.flatMap((one, index) => [
        ...(owners.some(({ name }) => name === one)
          ? []
          : [said(`${one} changes rows as an owner and is not an owner of roles.ts`)]),
        ...(ownerChanges.indexOf(one) === index
          ? []
          : [said(`${one} changes rows as an owner twice`)]),
        ...(one === (table.owner ?? owners[0]?.name)
          ? [said(`${one} owns the table and needs no right to change rows of its own`)]
          : []),
        ...(ownerReads.some(({ owner, columns: read }) => owner === one && read === 'all')
          ? []
          : [said(`${one} changes rows as an owner and does not read the whole table`)]),
        ...(ownerWrites.includes(one)
          ? [said(`${one} changes rows as an owner and adds them with that`)]
          : []),
      ]),
      ...ownerUpdates.flatMap(({ owner: one, columns: updated }, index) => [
        ...(owners.some(({ name }) => name === one)
          ? []
          : [said(`${one} updates as an owner and is not an owner of roles.ts`)]),
        ...(ownerUpdates.findIndex(({ owner }) => owner === one) === index
          ? []
          : [said(`${one} updates as an owner twice`)]),
        ...(updated.length > 0 ? [] : [said(`${one} updates as an owner and no column is named`)]),
        ...(new Set(updated).size === updated.length
          ? []
          : [said(`${one} updates a column twice`)]),
        // Its wall is the firm of the row: in the table of the firms that is the key.
        ...(updated.includes('firm_id') || (shape.by === 'tenant' && updated.includes('id'))
          ? [said('no owner updates the firm of a row')]
          : []),
        ...(one === (table.owner ?? owners[0]?.name)
          ? [said(`${one} owns the table and needs no updating of its own`)]
          : []),
        ...(ownerReads.some(({ owner }) => owner === one)
          ? []
          : [said(`${one} updates as an owner and reads no column to find its row by`)]),
        ...(ownerChanges.includes(one)
          ? [said(`${one} updates as an owner and changes every row with that`)]
          : []),
      ]),
      ...(ownerUpdates.length > 0 && !rightsOfKind[kind].includes('UPDATE')
        ? [said(`no owner updates a table of the kind "${kind}"`)]
        : []),
      ...(ownerChanges.length > 0 && !changes.every((right) => rightsOfKind[kind].includes(right))
        ? [said(`no owner changes rows of a table of the kind "${kind}"`)]
        : []),
      // Its policies show every row, which no login may lean on.
      ...(ownerChanges.length > 0 && shape.by !== 'none'
        ? [said('an owner changes rows only of a table that no role reads')]
        : []),
      ...(ownerReads.some(({ within }) => within === 'firm') && shape.by === 'platform'
        ? [said('an owner reads for a firm only of a table that holds a firm')]
        : []),
      // Its policy holds a row to the firm of the scope: the table has to hold the firm. That of
      // the firms holds it as its key, by which an owner may change a row and never add one.
      ...((ownerWrites.length > 0 && shape.by === 'tenant') ||
      (ownerWrites.length + ownerUpdates.length > 0 && shape.by === 'platform')
        ? [said('an owner writes only a table that holds firm_id')]
        : []),
      // A table that was given an owner of its own is kept from every other owner.
      ...(table.owner !== undefined &&
      ownerReads.length + ownerWrites.length + ownerChanges.length + ownerUpdates.length > 0
        ? [said(`a table with an owner of its own is read by no other owner`)]
        : []),
      // The firm is tested by every such policy already; as the column it would test nothing.
      ...((shape.by === 'practice' || shape.by === 'account') && shape.column === 'firm_id'
        ? [said(`the column of its ${shape.by} cannot be firm_id`)]
        : []),
      ...(shape.by === 'none' && rights.length > 0
        ? [said('a table no role reads gives no role a right')]
        : []),
      ...rights.flatMap(([role, held]) => {
        const login = logins.find(({ name }) => name === role);
        if (login === undefined) return [said(`${role} is not a login of roles.ts`)];
        return [
          ...held
            .filter((right) => !rightsOfKind[kind].includes(right))
            .map((right) => said(`a table of the kind "${kind}" gives nobody ${right}`)),
          ...(new Set(held).size === held.length ? [] : [said(`${role} holds a right twice`)]),
          ...(login.readOnly
            ? held
                .filter((right) => right !== 'SELECT')
                .map((right) => said(`${role} only reads and is given ${right}`))
            : []),
          ...(login.actsAsOwners && !isPlatform
            ? [said(`${role} applies migrations and holds no right on a customer table`)]
            : []),
        ];
      }),
      ...(isStated && writableColumns === undefined
        ? [said("state the columns a role may write, or 'all'")]
        : []),
      ...(Array.isArray(writableColumns) && writableColumns.length === 0
        ? [said('the list of columns a role may write is empty')]
        : []),
      ...(new Set(columns).size === columns.length
        ? []
        : [said('a column a role may write is listed twice')]),
      ...(updatableColumns !== undefined && !isGiven('UPDATE')
        ? [said('names columns that may be changed and gives nobody UPDATE')]
        : []),
      ...(updatableColumns?.length === 0
        ? [said('the list of columns a role may change is empty')]
        : []),
      ...(new Set(changed).size === changed.length
        ? []
        : [said('a column a role may change is listed twice')]),
      ...(readableColumns !== undefined && !isGiven('SELECT')
        ? [said('names columns that may be read and gives nobody SELECT')]
        : []),
      ...(readableColumns?.length === 0
        ? [said('the list of columns a role may read is empty')]
        : []),
      ...(new Set(readableColumns).size === (readableColumns ?? []).length
        ? []
        : [said('a column a role may read is listed twice')]),
      ...(monthly && (writableColumns === 'all' || [...columns, ...changed].includes(monthly.key))
        ? [said(`its months are divided by ${monthly.key}, which only the database writes`)]
        : []),
      ...(lockPlace !== undefined && !isPlace
        ? [said('its lock place is not a place from 0 to 8 with a position inside it')]
        : []),
      ...(sharedWith === undefined
        ? []
        : [said(`its place in the lock order is the place of ${sharedWith}`)]),
      // A name holds 63 characters, and a month adds eight to it.
      ...(monthly && (table.name.split('.')[1] ?? '').length > 55
        ? [said('its name leaves no room for the month')]
        : []),
      ...(isPlatform && (table.dataClass === 'C3' || table.dataClass === 'C4')
        ? [said(`data of the class ${table.dataClass} belongs in a customer table`)]
        : []),
      ...(isPlatform
        ? Object.entries(table.text)
            .filter(([, holds]) => personal.includes(holds))
            .map(([column]) =>
              said(`${column} holds text about a person: that belongs in a customer table`),
            )
        : []),
      ...(isPlatform && !('kept' in table.erase)
        ? [said('a table that is not of a customer is not erased with one')]
        : []),
      ...(isPlatform && table.export === true
        ? [said('a table that is not of a customer is not exported')]
        : []),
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
  const [owner] = declaredOwners;
  if (owner === undefined) throw new Error('roles.ts declares no owner');
  const [problem] = declarationProblems(declared);
  if (problem !== undefined) throw new Error(problem);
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
