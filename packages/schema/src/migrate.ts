import { setTimeout as pause } from 'node:timers/promises';
import type { Client, DatabaseError } from 'pg';
import { askDatabase, openClient } from './connection.ts';
import { readExceptions, readMigrations, type Migration } from './files.ts';
import { declarationProblems } from './generate.ts';
import { countOfMonths, makeMonths, startProfile } from './months.ts';
import {
  logins as declaredLogins,
  owners as declaredOwners,
  type Login,
  type Owner,
} from './roles.ts';
import { checkMigration, onlineIndexOf, withoutExcepted, type Finding } from './rules.ts';
import { tables as declaredTables, type Table } from './tables.ts';

export interface MigrateOptions {
  /** The address of the database, for the migration login. */
  url: string;
  /** The name that database must have, asked before anything is done. Default: any. */
  database?: string;
  /** The folder of the migration files. */
  folder: string;
  /** How often one file is tried when it could not get a lock in time. */
  attempts?: number;
  /** The pause before the second try; each later one is longer by the same amount. */
  pauseMs?: number;
  /** How long this run waits for another run on the same database to end. */
  waitForRunMs?: number;
  onRetry?: (file: string) => void;
  /** The declared tables: those that grow by month get their months after the files. */
  tables?: Table[];
  /** The owners a file may name. Default: the product's. */
  owners?: Owner[];
  /** The logins the tables are declared for: that of `url` is one. Default: the product's. */
  logins?: Login[];
  /** How many months are made ahead of the current one; null makes none at all. */
  monthsAhead?: number | null;
  /** The instant the current month is read from. */
  now?: Date;
  /** False for a folder that does not hold the migration of the scope: no key is made. */
  scopeKey?: boolean;
  /** Ends the run where it stands: what it had not committed is gone. */
  signal?: AbortSignal;
}

/** Another run held the database for longer than this run was told to wait. */
export class AnotherRunIsActive extends Error {
  constructor() {
    super('another migration run is active on this database: wait for it, then run again');
  }
}

/** The address is of another role than the one that a release writes as. */
export class NotTheMigrationLogin extends Error {
  constructor() {
    super('only the migration login takes this step');
  }
}

/** Whether the connection is of the migration login, and acts as it. */
export async function isMigrationLogin(client: Client, login = 'rcm_migration'): Promise<boolean> {
  // Both names: an address can make one role stand in for another from the start.
  const { rows } = await client.query<{ holds: boolean }>(
    'SELECT session_user = $1 AND current_user = $1 AS holds',
    [login],
  );
  return rows[0]?.holds === true;
}

/** Nothing was run: a file breaks a rule, or differs from what the database recorded. */
export class MigrationsRefused extends Error {
  readonly findings: Finding[];

  constructor(findings: Finding[]) {
    super(['migrations refused:', ...findings.map(describe)].join('\n  '));
    this.findings = findings;
  }
}

export const describe = ({ file, line, rule, reason }: Finding): string =>
  `${file}:${String(line)} ${rule}: ${reason}`;

/** One number for all runs on a database, so that a second run waits for the first. */
export const runLock = 7_041_000_001;
const lockNotAvailable = '55P03';

const reasons = {
  changed: 'this file was applied and has changed since: restore it and write a new migration',
  missing: 'this file was applied and is gone: restore it',
  'out-of-order':
    'a later file was applied before this one: give it a name after the newest applied file',
  'not-recorded': 'this file is not recorded as applied: run `migrate`',
};

/**
 * Applies the files that the database has not recorded, in the order of their names, each
 * as the owner its header names, and returns their names. Every file is checked before the
 * first one runs. A failing file stops the run; the files before it stay applied. After
 * the files it makes the months that the monthly tables lack, one table a transaction,
 * and then a new key for the scope: a release replaces it (record 002, point 10).
 */
export async function migrate({
  url,
  database,
  folder,
  attempts = 5,
  pauseMs = 1000,
  waitForRunMs = 10 * 60_000,
  onRetry,
  tables = declaredTables,
  owners = declaredOwners,
  logins = declaredLogins,
  monthsAhead = startProfile.made,
  now = new Date(),
  scopeKey = true,
  signal,
}: MigrateOptions): Promise<string[]> {
  const files = readMigrations(folder);
  // The names of a declaration stand in statements, so only a sound one is used.
  const unsound = declarationProblems(tables, logins, owners);
  if (unsound.length > 0) throw new Error(['tables.ts:', ...unsound].join('\n  '));
  if (monthsAhead !== null) countOfMonths(monthsAhead);
  refuseIfAny(
    withoutExcepted(
      files.flatMap((file) => checkMigration(file, owners)),
      readExceptions(folder),
    ),
  );

  const client = await openClient(url, { signal });
  try {
    if (database !== undefined) await askDatabase(client, database);
    await waitForOtherRun(client, waitForRunMs);
    const { pending, refused } = againstRecord(files, await readRecord(client));
    refuseIfAny(refused);

    /** Tries again what could not get a lock in time: the next try waits longer. */
    const patiently = async (name: string, work: () => Promise<unknown>): Promise<void> => {
      for (let attempt = 1; ; attempt += 1) {
        try {
          await work();
          return;
        } catch (error) {
          if (!gaveUpOnLock(error) || attempt >= attempts) throw error;
          onRetry?.(name);
          await pause(pauseMs * attempt);
        }
      }
    };
    for (const file of pending) await patiently(file.name, () => apply(client, file));
    if (monthsAhead !== null) {
      for (const table of tables) {
        await patiently(table.name, () => makeMonths(client, table, monthsAhead, now));
      }
    }
    if (scopeKey) await client.query('SELECT platform.scope_key_renew()');
    // Only the migration login may give the lock back, so this also shows that the run
    // ended as itself and not as an owner.
    await client.query('SELECT pg_catalog.pg_advisory_unlock($1)', [runLock]);
    return pending.map(({ name }) => name);
  } finally {
    await client.end();
  }
}

const gaveUpOnLock = (error: unknown): boolean =>
  (error as DatabaseError).code === lockNotAvailable;

/**
 * Takes the lock of the run. It is held by the session, so it is given back when the
 * connection ends, however it ends. The login waits two seconds for any lock, so the
 * question is asked again until the other run has ended or the time is over.
 */
export async function waitForOtherRun(client: Client, waitMs: number): Promise<void> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      await client.query('SELECT pg_catalog.pg_advisory_lock($1)', [runLock]);
      return;
    } catch (error) {
      if (!gaveUpOnLock(error)) throw error;
      if (Date.now() >= deadline) throw new AnotherRunIsActive();
    }
  }
}

function refuseIfAny(findings: Finding[]): void {
  if (findings.length > 0) throw new MigrationsRefused(findings);
}

/** The files the database has recorded, in the order of their names, each with its hash. */
async function readRecord(client: Client): Promise<Map<string, string>> {
  const { rows } = await client.query<{ name: string; sha256: string }>(
    'SELECT name, sha256 FROM platform.schema_migration ORDER BY name',
  );
  return new Map(rows.map(({ name, sha256 }) => [name, sha256]));
}

/** What a run would apply, and what it would refuse to go on with. */
function againstRecord(
  files: Migration[],
  recorded: Map<string, string>,
): { pending: Migration[]; refused: Finding[] } {
  const pending = files.filter(({ name }) => !recorded.has(name));
  const hashes = new Map(files.map(({ name, sha256 }) => [name, sha256]));
  const newest = [...recorded.keys()].at(-1) ?? '';
  const refused = [
    ...[...recorded].flatMap(([name, sha256]) => {
      if (!hashes.has(name)) return [found(name, 'missing')];
      return hashes.get(name) === sha256 ? [] : [found(name, 'changed')];
    }),
    ...pending.filter(({ name }) => name < newest).map(({ name }) => found(name, 'out-of-order')),
  ];
  return { pending, refused };
}

const found = (file: string, rule: keyof typeof reasons): Finding => ({
  file,
  line: 1,
  rule,
  reason: reasons[rule],
});

/**
 * Names every file of a folder that the database has not recorded as it stands, and every
 * record without its file. After a run there is none. It only reads, so it needs no lock.
 */
export async function recordDifferences(client: Client, folder: string): Promise<Finding[]> {
  // Before the bootstrap file there is no record: then nothing was applied.
  const { rows } = await client.query<{ is_there: boolean }>(
    "SELECT pg_catalog.to_regclass('platform.schema_migration') IS NOT NULL AS is_there",
  );
  const recorded = rows[0]?.is_there ? await readRecord(client) : new Map<string, string>();
  const { pending, refused } = againstRecord(readMigrations(folder), recorded);
  const named = new Set(refused.map(({ file }) => file));
  return [
    ...refused,
    ...pending
      .filter(({ name }) => !named.has(name))
      .map(({ name }) => found(name, 'not-recorded')),
  ];
}

async function apply(client: Client, migration: Migration): Promise<void> {
  const { name, sha256, transactional, up } = migration;
  // The rules have passed, so the owner is one of the list and `up` is there.
  const owner = migration.owner ?? '';
  const statements = up ?? '';
  const record = async (): Promise<void> => {
    await client.query('INSERT INTO platform.schema_migration (name, sha256) VALUES ($1, $2)', [
      name,
      sha256,
    ]);
  };

  if (!transactional) {
    await buildOutsideTransaction(client, owner, statements, onlineIndexOf(migration));
    await record();
    return;
  }
  await client.query('BEGIN');
  try {
    await client.query(`SET LOCAL ROLE ${owner}`);
    await client.query(statements);
    await client.query('RESET ROLE');
    await record();
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

/**
 * Runs the one statement of a file marked `transaction:false`. A build that was ended
 * leaves an index behind that is there and is not used: it is removed before the next
 * try. An index that is whole is kept, because then only its record row was lost.
 */
async function buildOutsideTransaction(
  client: Client,
  owner: string,
  statement: string,
  index: { schema: string; name: string } | null,
): Promise<void> {
  const state = async (): Promise<boolean | null> => {
    if (index === null) return null;
    const { rows } = await client.query<{ is_valid: boolean }>(
      `SELECT i.indisvalid AS is_valid
         FROM pg_catalog.pg_index i
         JOIN pg_catalog.pg_class c ON c.oid = i.indexrelid
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = $1 AND c.relname = $2`,
      [index.schema, index.name],
    );
    return rows[0]?.is_valid ?? null;
  };
  const asOwner = async (sql: string): Promise<void> => {
    await client.query(`SET ROLE ${owner}`);
    try {
      await client.query(sql);
    } finally {
      await client.query('RESET ROLE');
    }
  };

  const before = await state();
  if (before === true) return;
  // The rules allow plain names only here, so the two can stand in a statement.
  if (before === false && index) {
    await asOwner(`DROP INDEX CONCURRENTLY ${index.schema}.${index.name}`);
  }
  await asOwner(statement);
  if ((await state()) === false) throw new Error('the index was built and is not valid');
}
