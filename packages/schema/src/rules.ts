import type { Exception, Migration } from './files.ts';
import { owners } from './roles.ts';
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
  owner: `start the file with "-- owner: <role>", one of ${owners.map(({ name }) => name).join(', ')}`,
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
    'build an index on an existing table with CONCURRENTLY, alone in a file marked "transaction:false"',
  'not-alone':
    'a file marked "transaction:false" holds exactly one statement, and CONCURRENTLY needs such a file',
  'constraint-not-valid': 'add the constraint NOT VALID, then VALIDATE CONSTRAINT in a later file',
  'column-default':
    'a new column on an existing table is nullable or has a constant default; fill old rows by a job',
  'second-lock':
    'this is the second statement that locks an existing table: give it a file of its own',
  'row-security-off': 'row security is never switched off, and no role may bypass it',
  definer:
    "a function runs with its caller's rights; one that needs its owner's rights needs a line in exceptions.json",
  'function-replaced': 'a function whose behaviour changes gets a new name: use CREATE FUNCTION',
  role: 'roles are declared in roles.ts; a migration acts only as the owner of its header',
  transaction: 'the runner opens and ends the transaction',
  'view-not-invoker':
    "create the view WITH (security_invoker = true), so that it reads with its reader's rights",
  'not-listed':
    'not on the list of allowed statements (see rules.ts); another kind needs a line in exceptions.json',
  'unused-exception':
    'this exception matches nothing, or has no reason: remove it from exceptions.json',
} as const;

type Rule = keyof typeof reasons;

const fileName = /^\d{14}_[a-z0-9_]+\.sql$/;
const constant = /^(?:'\?'|[0-9.]+|TRUE|FALSE|NULL)$/;
const constraintStart = /^(?:CONSTRAINT|CHECK|FOREIGN|UNIQUE|PRIMARY|EXCLUDE)$/;

/** Everything wrong with one migration file. A file with a finding is never run. */
export function checkMigration(migration: Migration): Finding[] {
  const found = (rule: Rule, line = 1): Finding => ({
    file: migration.name,
    line,
    rule,
    reason: reasons[rule],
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
    ...(owners.some(({ name }) => name === migration.owner) ? [] : [found('owner')]),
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

function statementFindings(statements: Statement[], isTransactional: boolean): [Rule, number][] {
  const created = new Set(
    statements.flatMap(({ words }) => {
      const kind = startOf(words);
      return kind === 'CREATE TABLE' ? [tableOf(words, 2)] : [];
    }),
  );
  const isOnline = (words: string[]): boolean => words.includes('CONCURRENTLY');
  const findings: [Rule, number][] = [];
  let locksTaken = 0;

  if (!isTransactional && statements.length !== 1)
    findings.push(['not-alone', statements[0]?.line ?? 1]);
  for (const { words, line } of statements) {
    const rule = ruleBroken(words, created);
    if (rule !== null) {
      findings.push([rule, line]);
    } else if (isOnline(words) && isTransactional) {
      findings.push(['not-alone', line]);
    } else if (startOf(words) === 'ALTER TABLE' && !created.has(tableOf(words, 2))) {
      // Each of these waits for every reader and writer of a table that is in use.
      locksTaken += 1;
      if (locksTaken > 1) findings.push(['second-lock', line]);
    }
  }
  return findings;
}

/** The first two words, which say what kind of statement it is. */
const startOf = (words: string[]): string => words.slice(0, 2).join(' ');

/** The table a statement names at a place, after the words that may stand before a name. */
function tableOf(words: string[], start: number): string {
  let at = start;
  while (/^(?:IF|NOT|EXISTS|ONLY)$/.test(words[at] ?? '')) at += 1;
  return nameAt(words, at).name;
}

const has = (words: string[], ...sequence: string[]): boolean =>
  words.some((_, start) => sequence.every((word, offset) => words[start + offset] === word));

function ruleBroken(words: string[], created: Set<string>): Rule | null {
  const [first = ''] = words;
  const start = startOf(words);

  if (/^(?:BEGIN|START|COMMIT|ROLLBACK|END|ABORT|SAVEPOINT|RELEASE|PREPARE)$/.test(first))
    return 'transaction';
  if (/^(?:UPDATE|DELETE|INSERT|TRUNCATE|COPY|MERGE)$/.test(first)) return 'rows';
  if (first === 'DROP') return 'removal';
  if (/^(?:CREATE|ALTER) (?:ROLE|USER|GROUP)$/.test(start)) return 'role';
  if (/^(?:SET|RESET) (?:ROLE|SESSION)$/.test(start)) return 'role';
  if (/^(?:GRANT|REVOKE)$/.test(first)) return words.includes('ON') ? null : 'role';
  if (has(words, 'OWNER', 'TO') || words.includes('BYPASSRLS')) return 'role';
  if (has(words, 'DISABLE', 'ROW', 'LEVEL', 'SECURITY')) return 'row-security-off';
  if (has(words, 'NO', 'FORCE', 'ROW', 'LEVEL', 'SECURITY')) return 'row-security-off';
  if (has(words, 'SECURITY', 'DEFINER')) return 'definer';

  if (start === 'ALTER TABLE') return alterTableRule(words, created);
  if (start === 'CREATE INDEX' || has(words.slice(0, 3), 'CREATE', 'UNIQUE', 'INDEX')) {
    const on = words.indexOf('ON');
    const isOnNewTable = created.has(tableOf(words, on + 1));
    return isOnNewTable || words.includes('CONCURRENTLY') ? null : 'index-not-online';
  }
  if (start === 'CREATE VIEW' || has(words.slice(0, 4), 'CREATE', 'OR', 'REPLACE', 'VIEW')) {
    const at = words.indexOf('SECURITY_INVOKER');
    const isOff = words[at + 1] === '=' && /^(?:FALSE|OFF|0|NO)$/.test(words[at + 2] ?? '');
    return at < 0 || isOff ? 'view-not-invoker' : null;
  }
  if (has(words.slice(0, 4), 'CREATE', 'OR', 'REPLACE', 'FUNCTION')) return 'function-replaced';
  // CREATE TABLE ... AS copies rows; the AS of a generated column stands inside the brackets.
  if (start === 'CREATE TABLE') return outsideBrackets(words).includes('AS') ? 'rows' : null;
  if (/^CREATE (?:SCHEMA|FUNCTION|POLICY)$/.test(start)) return null;
  if (start === 'COMMENT ON') return null;
  return 'not-listed';
}

/** An ALTER TABLE may hold several actions; each must be one of the allowed ones. */
function alterTableRule(words: string[], created: Set<string>): Rule | null {
  let at = 2;
  while (/^(?:IF|EXISTS|ONLY)$/.test(words[at] ?? '')) at += 1;
  const { name, next } = nameAt(words, at);
  const isNew = created.has(name);

  for (const action of actionsOf(words.slice(next))) {
    const [verb = '', what = ''] = action;
    if (verb === 'DROP' || action.includes('DROP')) return 'removal';
    if (has(action, 'TYPE') && verb === 'ALTER') return 'type-change';
    if (verb === 'ADD' && constraintStart.test(what)) {
      const isSafe = isNew || has(action, 'NOT', 'VALID') || has(action, 'USING', 'INDEX');
      if (!isSafe) return 'constraint-not-valid';
    } else if (verb === 'ADD') {
      if (!isNew && !hasSafeDefault(action)) return 'column-default';
    } else if (
      !has(action, 'VALIDATE', 'CONSTRAINT') &&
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

/** A new column rewrites no row when it may be empty or its default is a constant. */
function hasSafeDefault(action: string[]): boolean {
  const at = action.indexOf('DEFAULT');
  if (at < 0) return !has(action, 'NOT', 'NULL');
  const value = action[at + 1] === '-' ? action[at + 2] : action[at + 1];
  const after = action[at + 1] === '-' ? action[at + 3] : action[at + 2];
  // A constant is followed by the end or by the next clause, never by a call or an operator.
  return constant.test(value ?? '') && /^(?:|[A-Z_]+)$/.test(after ?? '');
}
