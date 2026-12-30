import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { a1, firmA, people, type Person } from './uploads.ts';

/** What is asked of the server of a test. */
interface Server {
  sql: (database: string, text: string) => string;
  script: (database: string, role: string, text: string) => string;
}

/** The login of the step kinds `file.check` and `file.read`. */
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
    kind: 'pdf',
    // Without pages, as a table is.
    pages: [],
    drawing_version: null,
    file_name: `invented ${String(number)}.pdf`,
    ...more,
  };
}

/** Each kind of step of a file, with the program that it needs and what it is of. */
export const kindsOfSteps = {
  'file.check': { runtime: 'node', subject: 'received_file' },
  'file.read': { runtime: 'python', subject: 'part' },
} as const;
export type KindOfStep = keyof typeof kindsOfSteps;

/** A document with its pages as a seal leaves it, each page with an identifier of its own. */
export interface TestPart extends TestFile {
  part: string;
  /** The object of the document, where `object` is that of its file. */
  ofPart: string;
  pages: string[];
}
export interface WantedPart {
  state?: string;
  attempts?: number;
  reason?: string | null;
  practice?: string;
  who?: Person;
  pages?: number;
  /** Of the file that it came of. */
  file?: string;
  kind?: string | null;
}
export function newPart(
  server: Server,
  database: string,
  {
    state = 'waiting',
    attempts = 0,
    reason = null,
    practice = a1,
    who = 'biller',
    pages = 3,
    file: stateOfFile = 'sealed',
    kind = 'pdf',
  }: WantedPart = {},
): TestPart {
  const file = newFile(server, database, { state: stateOfFile, practice, who });
  const { firm, account } = people[who];
  const [part, ofPart] = [randomUUID(), randomUUID()];
  const ids = Array.from({ length: pages }, () => randomUUID());
  const orNull = (text: string | null): string => (text === null ? 'NULL' : `'${text}'`);
  server.sql(
    database,
    `${objectSql(ofPart, 'part', part, firm, practice)};
     INSERT INTO files.part (id, firm_id, practice_id, receipt_id, received_file_id, number, origin,
                             origin_account_id, received_at, received_file_hash, content_hash, byte_ranges,
                             page_count, file_kind, failed_attempts, reason, object, state)
     VALUES ('${part}', '${firm}', '${practice}', '${file.key}', '${file.file}', 1, 'upload', '${account}',
             '2027-01-15T23:30:00Z', '${keyedHash(7)}', '${plainHash(1)}',
             '{"method": "stored", "ranges": [[0, 100]]}', ${pages === 0 ? 'NULL' : String(pages)},
             ${orNull(kind)}, ${String(attempts)}, ${orNull(reason)}, '${ofPart}', '${state}');
     ${ids
       .map(
         (id, at) =>
           `INSERT INTO files.page (id, firm_id, practice_id, part_id, received_file_id, file_page_number,
                                    part_page_number, width, height, drawing_version)
            VALUES ('${id}', '${firm}', '${practice}', '${part}', '${file.file}', ${String(at + 1)},
                    ${String(at + 1)}, 1700, 2200, '${drawnBy}');`,
       )
       .join('\n')}`,
  );
  return { ...file, part, ofPart, pages: ids };
}

interface WantedStep {
  who?: Person;
  practice?: string;
  kind?: KindOfStep;
}
/** A step on a file or a document that is due, in a job of a person: the job. */
export function queuedStep(
  server: Server,
  database: string,
  subject: string,
  { who = 'biller', practice = a1, kind = 'file.check' }: WantedStep = {},
): string {
  const { firm, account } = people[who];
  const { runtime, subject: subjectKind } = kindsOfSteps[kind];
  const job = server.sql(
    database,
    `INSERT INTO identity.job (firm_id, started_by, purpose, all_practices, practice_count, practices_resolved, state)
     VALUES ('${firm}', '${account}', '${kind}', false, 1, true, 'queued') RETURNING id`,
  );
  server.sql(
    database,
    `INSERT INTO identity.job_practice (firm_id, job_id, practice_id) VALUES ('${firm}', '${job}', '${practice}');
     INSERT INTO queue.step (firm_id, job_id, class, runtime, step_kind, subject_kind, subject_id, step_key,
                             priority, due_at, crashes, failures, max_crashes, max_failures, state)
     VALUES ('${firm}', '${job}', 'reading', '${runtime}', '${kind}', '${subjectKind}', '${subject}',
             sha256(uuid_send(gen_random_uuid())), 5, now(), 0, 0, 3, 3, 'ready');`,
  );
  return job;
}

/** The same step, taken by the login that hands steps out. */
export function takenStep(
  server: Server,
  database: string,
  subject: string,
  wanted: WantedStep = {},
): { step: string; token: Buffer } {
  const kind = wanted.kind ?? 'file.check';
  const { runtime } = kindsOfSteps[kind];
  const job = queuedStep(server, database, subject, wanted);
  const row = server.script(
    database,
    'rcm_queue',
    `SELECT t.id || ' ' || encode(t.token, 'hex')
       FROM queue.take('reading', '${runtime}', '{${kind}}', 100, 1000) AS t WHERE t.job = '${job}';`,
  );
  const [step, token] = row.split(' ');
  assert.ok(step && token, 'the step was not taken');
  return { step, token: Buffer.from(token, 'hex') };
}
