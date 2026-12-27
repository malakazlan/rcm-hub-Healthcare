import type { Exception, Migration } from './files.ts';
import { owners as declaredOwners, type Owner } from './roles.ts';
import { nameAt, readStatements, Unreadable, type Statement } from './statements.ts';

export interface Finding {
  file: string;
  line: number;
  /** The name an exception uses for it. */
  rule: string;
  /** What is wrong and what to do instead. It never repeats the statement. */
  reason: string;
}

/** Every rule a migration file keeps, by the name an exception uses. */
const reasons = {
  name: 'name the file <14 digits of UTC time>_<words>.sql, in lower case',
  owner: 'start the file with "-- owner: <role>", one of',
  markers:
    'give the file one "-- migrate:up" line, then one "-- migrate:down" line, and nothing before the first but comments',
  'way-back': 'leave "-- migrate:down" empty: a release goes forward only',
  empty: 'the file holds no statement',
  unreadable: 'close what is open: the check passes nothing it cannot read to the end',
  removal:
    'a release only adds; a removal ships in a later release, with a line in exceptions.json',
  rows: 'a migration changes no rows: old rows are filled by a job, in batches',
  'type-change': 'add a new column, fill it by a job, and remove the old one in a later release',
  'index-not-online':
    'build an index on an existing table with CONCURRENTLY, under a plain name of its own, on a table named with its schema, alone in a file marked "transaction:false"',
  'not-alone':
    'a file marked "transaction:false" holds one statement, an index built with CONCURRENTLY, and CONCURRENTLY needs such a file',
  'constraint-not-valid':
    'end the constraint with NOT VALID, then VALIDATE CONSTRAINT in a later file; a key is built as an index first and added as "UNIQUE USING INDEX <name>"',
  'column-default':
    'a new column on an existing table has a plain type and is nullable or has a constant default, and carries no constraint; fill old rows by a job',
  'second-lock':
    'this file already locks an existing table against its readers: give this statement a file of its own',
  grant:
    'a migration grants SELECT, INSERT, UPDATE, DELETE, USAGE or EXECUTE on tables, sequences, functions and schemas to named roles, never to PUBLIC and never with the grant option',
  'row-security-off': 'row security is never switched off, and no role may bypass it',
  definer:
    "a function runs with its caller's rights; one that needs its owner's rights needs a line in exceptions.json",
  'function-replaced': 'a function whose behaviour changes gets a new name: use CREATE FUNCTION',
  role: 'roles are declared in roles.ts; a migration acts only as the owner of its header',
  transaction: 'the runner opens and ends the transaction',
  'view-not-invoker':
    'write "WITH (security_invoker = true)" right after the name of the view, so that it reads with its reader\'s rights',
  'not-listed':
    'not on the list of allowed statements (see rules.ts); another kind needs a line in exceptions.json',
  'unused-exception':
    'this exception matches nothing, or has no reason: remove it from exceptions.json',
} as const;

type Rule = keyof typeof reasons;

const fileName = /^\d{14}_[a-z0-9_]+\.sql$/;
const constant = /^(?:'\?'|[0-9.]+|TRUE|FALSE|NULL)$/;
const constraintStart = /^(?:CONSTRAINT|CHECK|FOREIGN|UNIQUE|PRIMARY|EXCLUDE)$/;
const plainName = /^[a-z_][a-z0-9_]*$/;
/** The types a new column of an existing table may have: none of them brings a default, a sequence or a check. */
const plainType =
  /^(?:TEXT|INTEGER|INT|BIGINT|SMALLINT|BOOLEAN|UUID|DATE|TIMESTAMPTZ|TIMESTAMP|TIME|WITH|WITHOUT|ZONE|NUMERIC|JSONB|BYTEA|INET|INTERVAL|[0-9]+|[(),[\]])$/;
const grantable = /^(?:SELECT|INSERT|UPDATE|DELETE|USAGE|EXECUTE|,)$/;

/**
 * Everything wrong with one migration file. A file with a finding is never run. The owners
 * are those of the product, unless the file is of a database that has its own.
 */
export function checkMigration(migration: Migration, owners: Owner[] = declaredOwners): Finding[] {
  const ownerNames = owners.map(({ name }) => name);
  const found = (rule: Rule, line = 1): Finding => ({
    file: migration.name,
    line,
    rule,
    reason: rule === 'owner' ? `${reasons.owner} ${ownerNames.join(', ')}` : reasons[rule],
  });
  const read = (sql: string, firstLine: number): Statement[] | Finding => {
    try {
      return readStatements(sql, firstLine);
    } catch (error) {
      if (error instanceof Unreadable) return found('unreadable', error.line);
      throw error;
    }
  };

  const form: Finding[] = [
    ...(fileName.test(migration.name) ? [] : [found('name')]),
    ...(ownerNames.includes(migration.owner ?? '') ? [] : [found('owner')]),
  ];
  if (migration.up === null) return [...form, found('markers')];

  const up = read(migration.up, migration.upLine);
  const before = read(migration.before, 2);
  const down = read(migration.down, 1);
  for (const part of [before, up, down]) if (!Array.isArray(part)) return [...form, part];
  if (!Array.isArray(up) || !Array.isArray(before) || !Array.isArray(down)) return form;

  return [
    ...form,
    ...(before.length > 0 ? [found('markers')] : []),
    ...(down.length > 0 ? [found('way-back')] : []),
    ...(up.length === 0 ? [found('empty')] : []),
    ...statementFindings(up, migration.transactional).map(([rule, line]) => found(rule, line)),
  ];
}

/** Takes away the findings that an approved exception covers, and names an exception that covers none. */
export function withoutExcepted(findings: Finding[], exceptions: Exception[]): Finding[] {
  const covers = (exception: Exception, finding: Finding): boolean =>
    exception.reason !== '' && exception.file === finding.file && exception.rule === finding.rule;
  return [
    ...findings.filter((finding) => !exceptions.some((exception) => covers(exception, finding))),
    ...exceptions
      .filter((exception) => !findings.some((finding) => covers(exception, finding)))
      .map(({ file }) => ({
        file,
        line: 1,
        rule: 'unused-exception',
        reason: reasons['unused-exception'],
      })),
  ];
}

/** The index that a file marked `transaction:false` builds, or null when it holds anything else. */
export function onlineIndexOf(migration: Migration): { schema: string; name: string } | null {
  try {
    const statements = readStatements(migration.up ?? '');
    const [only] = statements;
    return only && statements.length === 1 ? plainOnlineIndex(only.words) : null;
  } catch {
    return null;
  }
}

/** An index built online in the one form the runner can look for afterwards: plain names, schema given. */
function plainOnlineIndex(words: string[]): { schema: string; name: string } | null {
  const index = indexOf(words);
  if (!index?.isOnline || index.name === null) return null;
  const [schema = '', table = '', ...more] = index.table.split('.');
  const isPlain = [schema, table, index.name].every((part) => plainName.test(part));
  return isPlain && more.length === 0 ? { schema, name: index.name } : null;
}

function statementFindings(statements: Statement[], isTransactional: boolean): [Rule, number][] {
  const created = new Set(
    statements.flatMap(({ words }) =>
      startOf(words) === 'CREATE TABLE' ? [nameAt(words, 2).name] : [],
    ),
  );
  const findings: [Rule, number][] = [];
  /** The table of the one statement that may lock an existing table against its readers. */
  let locked: string | null = null;
  const sharing: { line: number; tables: string[] }[] = [];

  const [first] = statements;
  const isOneOnlineIndex = statements.length === 1 && first && indexOf(first.words)?.isOnline;
  if (!isTransactional && !isOneOnlineIndex) findings.push(['not-alone', first?.line ?? 1]);

  for (const { words, line } of statements) {
    const rule = ruleBroken(words, created);
    const locks = locksOf(words, created);
    if (rule !== null) {
      findings.push([rule, line]);
    } else if (isTransactional && indexOf(words)?.isOnline) {
      findings.push(['not-alone', line]);
    } else if (locks.against !== null) {
      if (locked !== null) findings.push(['second-lock', line]);
      locked ??= locks.against;
    } else if (locks.shared.length > 0) {
      sharing.push({ line, tables: locks.shared });
    }
  }
  // A statement that only references an existing table waits for its writers. Beside a
  // statement that shuts another table, the two locks are held together.
  for (const { line, tables } of sharing) {
    if (locked !== null && tables.some((table) => table !== locked)) {
      findings.push(['second-lock', line]);
    }
  }
  return findings.sort(([, a], [, b]) => a - b);
}

/**
 * The existing tables a statement locks: `against` every reader and writer (a change of the
 * table, a policy on it), and `shared` with readers (a foreign key that points at it).
 */
function locksOf(
  words: string[],
  created: Set<string>,
): { against: string | null; shared: string[] } {
  const start = startOf(words);
  const existing = (name: string): string[] => (created.has(name) ? [] : [name]);
  const referenced = words.flatMap((word, at) =>
    word === 'REFERENCES' ? existing(nameAt(words, at + 1).name) : [],
  );
  const target =
    start === 'ALTER TABLE'
      ? existing(nameAt(words, words[2] === 'ONLY' ? 3 : 2).name)
      : start === 'CREATE POLICY'
        ? existing(nameAt(words, 4).name)
        : [];
  return { against: target[0] ?? null, shared: referenced };
}

/** The first two words, which say what kind of statement it is. */
const startOf = (words: string[]): string => words.slice(0, 2).join(' ');

const has = (words: string[], ...sequence: string[]): boolean =>
  words.some((_, start) => sequence.every((word, offset) => words[start + offset] === word));

const startsWith = (words: string[], ...sequence: string[]): boolean =>
  sequence.every((word, at) => words[at] === word);

function ruleBroken(words: string[], created: Set<string>): Rule | null {
  const [first = ''] = words;
  const start = startOf(words);

  if (/^(?:BEGIN|START|COMMIT|ROLLBACK|END|ABORT|SAVEPOINT|RELEASE|PREPARE)$/.test(first))
    return 'transaction';
  if (/^(?:UPDATE|DELETE|INSERT|TRUNCATE|COPY|MERGE)$/.test(first)) return 'rows';
  if (first === 'DROP') return 'removal';
  if (/^(?:CREATE|ALTER) (?:ROLE|USER|GROUP)$/.test(start)) return 'role';
  if (/^(?:SET|RESET) (?:ROLE|SESSION)$/.test(start)) return 'role';
  if (first === 'GRANT') return grantRule(words);
  if (first === 'REVOKE') return words.includes('ON') ? null : 'role';
  if (has(words, 'OWNER', 'TO') || words.includes('BYPASSRLS')) return 'role';
  if (has(words, 'DISABLE', 'ROW', 'LEVEL', 'SECURITY')) return 'row-security-off';
  if (has(words, 'NO', 'FORCE', 'ROW', 'LEVEL', 'SECURITY')) return 'row-security-off';
  if (has(words, 'SECURITY', 'DEFINER')) return 'definer';

  if (start === 'ALTER TABLE') return alterTableRule(words, created);
  if (start === 'CREATE INDEX' || startsWith(words, 'CREATE', 'UNIQUE', 'INDEX')) {
    const index = indexOf(words);
    if (index === null) return 'not-listed';
    if (created.has(index.table)) return null;
    return plainOnlineIndex(words) !== null ? null : 'index-not-online';
  }
  if (start === 'CREATE VIEW' || startsWith(words, 'CREATE', 'OR', 'REPLACE', 'VIEW')) {
    const { next } = nameAt(words, words.indexOf('VIEW') + 1);
    const asked = ['WITH', '(', 'SECURITY_INVOKER', '=', 'TRUE', ')', 'AS'];
    return startsWith(words.slice(next), ...asked) ? null : 'view-not-invoker';
  }
  if (startsWith(words, 'CREATE', 'OR', 'REPLACE', 'FUNCTION')) return 'function-replaced';
  if (start === 'CREATE TABLE') return createTableRule(words);
  // A schema alone: one that brings tables or views along would pass them unread.
  if (start === 'CREATE SCHEMA') return words.length === 3 ? null : 'not-listed';
  if (start === 'CREATE POLICY') return words[3] === 'ON' ? null : 'not-listed';
  if (start === 'CREATE FUNCTION' || start === 'COMMENT ON') return null;
  return 'not-listed';
}

interface Index {
  isOnline: boolean;
  /** Null when PostgreSQL is left to choose it. */
  name: string | null;
  table: string;
}

/** What a CREATE INDEX says before its columns, or null when it is not in the plain form. */
function indexOf(words: string[]): Index | null {
  let at = startsWith(words, 'CREATE', 'UNIQUE', 'INDEX') ? 3 : 2;
  if (words[at - 1] !== 'INDEX' || words[0] !== 'CREATE') return null;
  const isOnline = words[at] === 'CONCURRENTLY';
  if (isOnline) at += 1;
  let name: string | null = null;
  if (words[at] !== 'ON') ({ name, next: at } = nameAt(words, at));
  // "IF NOT EXISTS" ends here: it would pass over an index that a failed build left behind.
  if (words[at] !== 'ON') return null;
  at += words[at + 1] === 'ONLY' ? 2 : 1;
  const table = nameAt(words, at).name;
  return table === '' ? null : { isOnline, name, table };
}

/** A table is created by its columns, never from rows and never as a part of another table. */
function createTableRule(words: string[]): Rule | null {
  // CREATE TABLE ... AS copies rows; the AS of a generated column stands inside the brackets.
  if (outsideBrackets(words).includes('AS')) return 'rows';
  const { name, next } = nameAt(words, 2);
  if (name === '' || words[next] !== '(') return 'not-listed';
  const after = outsideBrackets(words.slice(next));
  return after.length === 0 || startsWith(after, 'PARTITION', 'BY') ? null : 'not-listed';
}

function grantRule(words: string[]): Rule | null {
  const on = words.indexOf('ON');
  if (on < 0) return 'role';
  const kind = words[on + 1] ?? '';
  const isWholeSchema =
    kind === 'ALL' &&
    /^(?:TABLES|SEQUENCES|FUNCTIONS)$/.test(words[on + 2] ?? '') &&
    startsWith(words.slice(on + 3), 'IN', 'SCHEMA');
  const isOther = /^(?:ALL|DATABASE|DOMAIN|FOREIGN|LANGUAGE|LARGE|PARAMETER|TABLESPACE|TYPE)$/;
  const isAllowed =
    outsideBrackets(words.slice(1, on)).every((word) => grantable.test(word)) &&
    (isWholeSchema || !isOther.test(kind)) &&
    !words.includes('PUBLIC') &&
    !has(words, 'GRANT', 'OPTION');
  return isAllowed ? null : 'grant';
}

/** An ALTER TABLE may hold several actions; each must be one of the allowed ones. */
function alterTableRule(words: string[], created: Set<string>): Rule | null {
  const { name, next } = nameAt(words, words[2] === 'ONLY' ? 3 : 2);
  const isNew = created.has(name);

  for (const action of actionsOf(words.slice(next))) {
    const [verb = '', what = ''] = action;
    if (verb === 'DROP' || action.includes('DROP')) return 'removal';
    if (has(action, 'TYPE') && verb === 'ALTER') return 'type-change';
    if (verb === 'ADD' && constraintStart.test(what)) {
      if (!isNew && !isSafeConstraint(action)) return 'constraint-not-valid';
    } else if (verb === 'ADD') {
      if (!isNew && !isSafeColumn(action)) return 'column-default';
    } else if (
      !(action.length === 3 && startsWith(action, 'VALIDATE', 'CONSTRAINT')) &&
      !(action.join(' ') === 'ENABLE ROW LEVEL SECURITY') &&
      !(action.join(' ') === 'FORCE ROW LEVEL SECURITY')
    ) {
      return 'not-listed';
    }
  }
  return null;
}

/** Cuts the actions of an ALTER TABLE at the commas that are not inside brackets. */
function actionsOf(words: string[]): string[][] {
  const actions: string[][] = [[]];
  let depth = 0;
  for (const word of words) {
    if (word === '(') depth += 1;
    if (word === ')') depth -= 1;
    if (word === ',' && depth === 0) actions.push([]);
    else actions.at(-1)?.push(word);
  }
  return actions;
}

const outsideBrackets = (words: string[]): string[] => {
  let depth = 0;
  return words.filter((word) => {
    if (word === '(') depth += 1;
    if (word === ')') depth -= 1;
    return depth === 0 && word !== ')';
  });
};

/**
 * On a table in use a constraint is added without reading the rows: it ends with NOT VALID,
 * or it is a key over an index that was built before.
 */
function isSafeConstraint(action: string[]): boolean {
  const key = action.slice(3).join(' ');
  const isKeyOverIndex =
    action.length <= 8 &&
    startsWith(action, 'ADD', 'CONSTRAINT') &&
    /^(?:UNIQUE|PRIMARY KEY) USING INDEX \S+$/.test(key);
  // Inside brackets the two words are a condition on a column that is named "valid".
  return isKeyOverIndex || outsideBrackets(action).slice(-2).join(' ') === 'NOT VALID';
}

/**
 * A new column of a table in use rewrites no row and reads none: a plain type, then a
 * constant default or none, then NOT NULL only beside a default. Nothing else may follow,
 * so a key, a check, a reference or a generated value is refused.
 */
function isSafeColumn(action: string[]): boolean {
  let at = action[1] === 'COLUMN' ? 3 : 2;
  const typeStart = at;
  while (plainType.test(action[at] ?? '')) at += 1;
  if (at === typeStart) return false;

  let hasDefault = false;
  let isRequired = false;
  while (at < action.length) {
    if (action[at] === 'DEFAULT' && !hasDefault) {
      at += action[at + 1] === '-' ? 2 : 1;
      if (!constant.test(action[at] ?? '')) return false;
      hasDefault = true;
      at += 1;
    } else if (action[at] === 'NOT' && action[at + 1] === 'NULL') {
      isRequired = true;
      at += 2;
    } else if (action[at] === 'NULL') {
      at += 1;
    } else {
      return false;
    }
  }
  return hasDefault || !isRequired;
}
