import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { a1, firmA, people, type Person } from './uploads.ts';

/** What is asked of the server of a test. */
interface Server {
  sql: (database: string, text: string) => string;
  script: (database: string, role: string, text: string) => string;
}

/** The login of the step kind `file.check`. */
export const jobLogin = 'rcm_job_normal';

/** The keyed hash of invented bytes, and the plain one, as the database reads them. */
export const keyedHash = (n: number): string => `\\x01${n.toString(16).padStart(64, '0')}`;
export const plainHash = (n: number): string => `\\x${n.toString(16).padStart(64, '0')}`;

/** A received file as the tests put it there, with its upload, its key and its object. */
export interface TestFile {
  file: string;
  upload: string;
  key: string;
  object: string;
}
export interface WantedFile {
  state?: string;
  attempts?: number;
  reason?: string | null;
  practice?: string;
  who?: Person;
  /** Of which bytes it is: two files of one number hold the same. */
  bytes?: number;
  isLive?: boolean;
  earlier?: string | null;
}
let made = 0;
export function newFile(
  server: Server,
  database: string,
  {
    state = 'received',
    attempts = 0,
    reason = null,
    practice = a1,
    who = 'biller',
    bytes = (made += 1),
    isLive = true,
    earlier = null,
  }: WantedFile = {},
): TestFile {
  const [file, upload, key, object] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const { firm, account } = people[who];
  const orNull = (text: string | null): string => (text === null ? 'NULL' : `'${text}'`);
  server.sql(
    database,
    `INSERT INTO files.upload (id, firm_id, account_id, practice_id, declared_size, bytes_stored, state, ended_at, received_file_id)
     VALUES ('${upload}', '${firm}', '${account}', '${practice}', 100, 100, 'complete', clock_timestamp(), '${file}');
     INSERT INTO files.received_file_live_key (id, firm_id, content_hash, is_live)
     VALUES ('${key}', '${firm}', '${keyedHash(bytes)}', ${String(isLive)});
     ${objectSql(object, 'received_file', file, firm)};
     INSERT INTO files.received_file (id, firm_id, receipt_id, upload_id, content_hash, size, file_name, origin,
                                      origin_account_id, received_at, earlier_receipt_id, object, state,
                                      failed_attempts, reason)
     VALUES ('${file}', '${firm}', '${key}', '${upload}', '${plainHash(bytes)}', 100, 'an invented name.pdf', 'upload',
             '${account}', '2027-01-15T23:30:00Z', ${orNull(earlier)}, '${object}', '${state}',
             ${String(attempts)}, ${orNull(reason)});`,
  );
  return { file, upload, key, object };
}

export const objectSql = (
  id: string,
  type: string,
  owner: string,
  firm: string = firmA,
  practice: string | null = null,
): string =>
  `INSERT INTO files.stored_object (id, firm_id, practice_id, owner_type, owner_id, object_token, size, content_hash, key_reference)
   VALUES ('${id}', '${firm}', ${practice === null ? 'NULL' : `'${practice}'`}, '${type}', '${owner}', gen_random_uuid(), 131, '${plainHash(1)}', gen_random_uuid())`;

/** The version of the drawing that the tests write down. */
export const drawnBy = 'pd1-pdfium7000-pil13.0.0';
/** Letter pages, as many as asked for, as the caller of `files.check_seal` states them. */
export const lettersOf = (count: number): Record<string, unknown> => ({
  pages: Array.from({ length: count }, (_, at) => ({
    number: at + 1,
    width: 1_700,
    height: 2_200,
  })),
  drawing_version: drawnBy,
});

/** A part as the caller of `files.check_seal` states it, with its object in the database. */
export function partOf(
  server: Server,
  database: string,
  number: number,
  more: Record<string, unknown> = {},
  practice: string = a1,
): Record<string, unknown> {
  const [id, object] = [randomUUID(), randomUUID()];
  server.sql(database, objectSql(object, 'part', id, firmA, practice));
  return {
    id,
    number,
    object,
    content_hash: plainHash(number),
    received_file_hash: keyedHash(7),
    byte_ranges: { method: 'stored', ranges: [[(number - 1) * 50, number * 50]] },
    // Without pages, as a table is.
    pages: [],
    drawing_version: null,
    file_name: `invented ${String(number)}.pdf`,
    ...more,
  };
}

/** A step of the check of a file, taken by the login that hands steps out. */
export function takenStep(
  server: Server,
  database: string,
  file: string,
  { who = 'biller', practice = a1 }: { who?: Person; practice?: string } = {},
): { step: string; token: Buffer } {
  const { firm, account } = people[who];
  const job = server.sql(
    database,
    `INSERT INTO identity.job (firm_id, started_by, purpose, all_practices, practice_count, practices_resolved, state)
     VALUES ('${firm}', '${account}', 'file.check', false, 1, true, 'queued') RETURNING id`,
  );
  server.sql(
    database,
    `INSERT INTO identity.job_practice (firm_id, job_id, practice_id) VALUES ('${firm}', '${job}', '${practice}');
     INSERT INTO queue.step (firm_id, job_id, class, runtime, step_kind, subject_kind, subject_id, step_key,
                             priority, due_at, crashes, failures, max_crashes, max_failures, state)
     VALUES ('${firm}', '${job}', 'reading', 'node', 'file.check', 'received_file', '${file}',
             sha256(uuid_send(gen_random_uuid())), 5, now(), 0, 0, 3, 3, 'ready');`,
  );
  const row = server.script(
    database,
    'rcm_queue',
    `SELECT t.id || ' ' || encode(t.token, 'hex')
       FROM queue.take('reading', 'node', '{file.check}', 100, 1000) AS t WHERE t.job = '${job}';`,
  );
  const [step, token] = row.split(' ');
  assert.ok(step && token, 'the step was not taken');
  return { step, token: Buffer.from(token, 'hex') };
}
