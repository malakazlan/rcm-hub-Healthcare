import { setTimeout as pause } from 'node:timers/promises';
import { Client, type DatabaseError } from 'pg';
import { readExceptions, readMigrations, type Migration } from './files.ts';
import { checkMigration, withoutExcepted, type Finding } from './rules.ts';

export interface MigrateOptions {
  /** The address of the database, for the migration login. */
  url: string;
  /** The folder of the migration files. */
  folder: string;
  /** How often one file is tried when it could not get a lock in time. */
  attempts?: number;
  /** The pause before the second try; each later one is longer by the same amount. */
  pauseMs?: number;
  onRetry?: (file: string) => void;
}

/** Nothing was run: a file breaks a rule, or differs from what the database recorded. */
export class MigrationsRefused extends Error {
  readonly findings: Finding[];

  constructor(findings: Finding[]) {
    super(['migrations refused:', ...findings.map(describe)].join('\n  '));
    this.findings = findings;
  }
}

const describe = ({ file, line, rule, reason }: Finding): string =>
  `${file}:${String(line)} ${rule}: ${reason}`;

/** One number for all runs on a database, so that a second run waits for the first. */
const runLock = 7_041_000_001;
const lockNotAvailable = '55P03';

const reasons = {
  changed: 'this file was applied and has changed since: restore it and write a new migration',
  missing: 'this file was applied and is gone: restore it',
  'out-of-order':
    'a later file was applied before this one: give it a name after the newest applied file',
};

/**
 * Applies the files that the database has not recorded, in the order of their names, each
 * as the owner its header names, and returns their names. Every file is checked before the
 * first one runs. A failing file stops the run; the files before it stay applied.
 */
export async function migrate({
  url,
  folder,
  attempts = 5,
  pauseMs = 1000,
  onRetry,
}: MigrateOptions): Promise<string[]> {
  const files = readMigrations(folder);
  refuseIfAny(withoutExcepted(files.flatMap(checkMigration), readExceptions(folder)));

  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    // Held by the session, so it is given back when the connection ends, however it ends.
    await client.query('SELECT pg_catalog.pg_advisory_lock($1)', [runLock]);
    const { rows } = await client.query<{ name: string; sha256: string }>(
      'SELECT name, sha256 FROM platform.schema_migration ORDER BY name',
    );
    const recorded = new Map(rows.map(({ name, sha256 }) => [name, sha256]));
    const pending = files.filter(({ name }) => !recorded.has(name));
    refuseIfAny(differences(files, recorded, pending));

    for (const file of pending) {
      for (let attempt = 1; ; attempt += 1) {
        try {
          await apply(client, file);
          break;
        } catch (error) {
          const gaveUpOnLock = (error as DatabaseError).code === lockNotAvailable;
          if (!gaveUpOnLock || attempt >= attempts) throw error;
          onRetry?.(file.name);
          await pause(pauseMs * attempt);
        }
      }
    }
    return pending.map(({ name }) => name);
  } finally {
    await client.end();
  }
}

function refuseIfAny(findings: Finding[]): void {
  if (findings.length > 0) throw new MigrationsRefused(findings);
}

function differences(
  files: Migration[],
  recorded: Map<string, string>,
  pending: Migration[],
): Finding[] {
  const hashes = new Map(files.map(({ name, sha256 }) => [name, sha256]));
  const newest = [...recorded.keys()].at(-1) ?? '';
  const found = (file: string, rule: keyof typeof reasons): Finding => ({
    file,
    line: 1,
    rule,
    reason: reasons[rule],
  });
  return [
    ...[...recorded].flatMap(([name, sha256]) => {
      if (!hashes.has(name)) return [found(name, 'missing')];
      return hashes.get(name) === sha256 ? [] : [found(name, 'changed')];
    }),
    ...pending.filter(({ name }) => name < newest).map(({ name }) => found(name, 'out-of-order')),
  ];
}

async function apply(
  client: Client,
  { name, sha256, owner, transactional, up }: Migration,
): Promise<void> {
  // The rules have passed, so the owner is a role of roles.ts and `up` is there.
  const statements = up ?? '';
  const record = async (): Promise<void> => {
    await client.query('INSERT INTO platform.schema_migration (name, sha256) VALUES ($1, $2)', [
      name,
      sha256,
    ]);
  };

  if (!transactional) {
    await client.query(`SET ROLE ${owner ?? ''}`);
    try {
      await client.query(statements);
    } finally {
      await client.query('RESET ROLE');
    }
    await record();
    return;
  }
  await client.query('BEGIN');
  try {
    await client.query(`SET LOCAL ROLE ${owner ?? ''}`);
    await client.query(statements);
    await client.query('RESET ROLE');
    await record();
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}
