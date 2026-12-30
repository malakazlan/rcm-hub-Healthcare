import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  catalogue,
  rows,
  stepKindList,
  stepKindRows,
  stepKinds,
  type Registry,
} from '@rcm/catalogue';
import {
  openDatabase,
  type Database,
  type DatabaseOptions,
  type StepDatabase,
  type Transaction,
} from '@rcm/data';
import { dispatcher, unrecordedTo, type Result } from '@rcm/dispatcher';
import { createLogger } from '@rcm/logger';
import { directoryStore } from '@rcm/object-store';
import { fileActions, fileOperations, placeNotKnown, type UploadPorts } from '../index.ts';
import { documentsSql, newPart, readerToken, type Reader, type WantedPart } from './documents.ts';
import { memoryKeys } from './memory-keys.ts';
import { memoryHashKeys, testQuarantine } from './quarantine.ts';
import { jobLogin } from './stages.ts';
import { a1, firmA, people } from './uploads.ts';

export type Row = Record<string, unknown>;
export type Answer = Result & { output?: Row; made?: Row };

/** The scope of a person or of a step, as a superuser writes it. */
export interface Stated {
  kind?: string;
  all?: boolean;
  practices?: string[];
  permissions?: string[];
  /** How far each of them reaches: the whole firm, where nothing is said. */
  marks?: string[];
  firm?: string;
}

/**
 * Returns as soon as one session waits for a lock. The transaction that holds it asks, over its
 * own connection and without a pause: whoever waits gives up after 300 ms, so the holder does
 * nothing after this but commit.
 */
export async function somebodyWaits({ query }: Pick<Transaction, 'query'>): Promise<void> {
  const deadline = Date.now() + 20_000;
  while ((await query('SELECT pid FROM pg_locks WHERE NOT granted')).length !== 1) {
    if (Date.now() > deadline) throw new Error('nobody waits for the lock');
  }
}

export interface Desk {
  /** What a release brings into the database, which the test does once. */
  release: ReturnType<typeof releaseOf>;
  db: Database;
  jobs: StepDatabase;
  /** What was logged since the last clearing. */
  lines: string[];
  clear: () => void;
  end: () => Promise<void>;
  call: (who: Reader, operation: string, input: unknown, key?: string) => Promise<Answer>;
  asked: (sql: string) => Row[];
  /** Puts a document there and gives its identifier. */
  placed: (wanted?: WantedPart) => string;
  /** The events of the trail, in order. */
  events: () => Row[];
  /** A query as a role in a scope, undone after it. */
  under: (role: string, stated: Stated, sql: string) => string;
  /** The day so many years and days before today, as UTC has it. */
  back: (years: number, days?: number) => string;
}

/** The database of the product that a test made, still empty. */
export interface Place {
  name: string;
  /** Runs SQL in it as the superuser. */
  sql: (database: string, text: string) => string;
  /** Its address for a login, through the pooler. */
  url: (login: string) => string;
  tables: (DatabaseOptions['tables'][number] & { name: string })[];
}

const releaseOf = (registry: Registry, tables: Place['tables']) => ({
  ...rows(registry),
  stepKinds: stepKindRows(
    stepKindList(
      stepKinds,
      tables.map((table) => table.name),
    ),
  ),
});

/**
 * The people of the documents in a database, and the operations of files on it, with the ports
 * that a test brings in the place of these.
 */
export function openDesk(
  { name, sql, url, tables }: Place,
  ports: Partial<UploadPorts> = {},
): Desk {
  const folder = mkdtempSync(join(tmpdir(), 'rcm-desk-'));
  for (const inside of ['store', 'quarantine']) mkdirSync(join(folder, inside));
  const lines: string[] = [];
  const logger = createLogger({ service: 'test', build: 'dev' }, (line) => void lines.push(line));
  const registry = catalogue(
    fileOperations({
      store: directoryStore(join(folder, 'store')),
      keys: memoryKeys(),
      hashKeys: memoryHashKeys(),
      quarantine: testQuarantine(join(folder, 'quarantine')),
      acceptedHashes: null,
      whereFrom: placeNotKnown,
      logger,
      ...ports,
    }),
    fileActions,
  );
  assert.ok(registry.ok, registry.ok ? '' : registry.problems.join('\n'));
  sql(name, documentsSql);
  const open = (login: string) =>
    openDatabase({
      connectionString: url(login),
      tables,
      connections: 3,
      onUnrecorded: unrecordedTo(logger),
    });
  const db = open('rcm_application');
  const jobs = open(jobLogin);
  const { dispatch } = dispatcher({ registry, database: db, logger });
  const asked = (ask: string): Row[] =>
    JSON.parse(sql(name, `SELECT coalesce(json_agg(t), '[]') FROM (${ask}) t`)) as Row[];
  return {
    release: releaseOf(registry, tables),
    db,
    jobs,
    lines,
    asked,
    clear: () => {
      lines.length = 0;
      sql(
        name,
        `TRUNCATE files.legal_hold, files.retention_rule;
         DELETE FROM files.classification_and_link; DELETE FROM files.part;
         DELETE FROM files.received_file; DELETE FROM files.received_file_live_key;
         DELETE FROM files.upload; DELETE FROM files.stored_object;
         DELETE FROM queue.step; DELETE FROM identity.job_practice; DELETE FROM identity.job;
         DELETE FROM audit.event_unsealed; DELETE FROM audit.event_record; DELETE FROM audit.event;`,
      );
    },
    end: async () => {
      await db.end();
      await jobs.end();
      rmSync(folder, { recursive: true, force: true });
    },
    call: (who, operation, input, key = randomUUID()) =>
      dispatch({
        name: operation,
        caller: 'session',
        token: readerToken(who),
        input,
        key,
      }) as Promise<Answer>,
    placed: (wanted = {}) => {
      const part = newPart(wanted);
      sql(name, part.sql);
      return sql(name, `SELECT id FROM files.part WHERE receipt_id = '${part.receipt}'`);
    },
    events: () =>
      asked(
        `SELECT e.action, e.outcome, e.practice_id AS practice, e.record_type AS type, r.subject_id AS record, e.detail
           FROM audit.event e LEFT JOIN audit.identity_record r
             ON r.firm_id = e.firm_id AND r.internal_identifier = e.record_identifier ORDER BY e.id`,
      ),
    under: (role, stated, ask) => {
      const {
        kind = 'staff',
        all = false,
        practices = [a1],
        permissions = [],
        marks = permissions.map(() => 'firm'),
        firm = firmA,
      } = stated;
      return sql(
        name,
        `BEGIN;
         DO $$ BEGIN PERFORM platform.scope_write('${firm}', '${people.biller.account}', '${kind}', 'person',
           ${String(all)}, '{${practices.join(',')}}', '{${permissions.join(',')}}', '{${marks.join(',')}}',
           ${['staff', 'portal', 'operator'].includes(kind) ? 'gen_random_uuid()' : 'NULL'}, 'file.check'); END $$;
         SET LOCAL ROLE ${role};
         ${ask};
         ROLLBACK;`,
      );
    },
    back: (years, days = 0) =>
      sql(
        name,
        `SELECT ((now() AT TIME ZONE 'UTC')::date - make_interval(years => ${String(years)}))::date - ${String(days)}`,
      ),
  };
}
