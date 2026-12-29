/**
 * The one way a request or a step of a job reaches the database. `inScope` takes a
 * connection, begins a transaction, makes the opener of the scope its first statement,
 * hands the work a handle, and commits or rolls back. `act` does the same for work that has
 * to leave an audit event, and sees to it that one is left; `inStep` and `actStep` for a
 * step, and end it. Which role that is, the connection string says. The pool, the client and
 * the driver stay in this file.
 */
import { Pool, type PoolClient, type QueryResult } from 'pg';
import { DatabaseError, mapped, Refused } from './errors.ts';
import {
  lockHelper,
  lockRecord,
  type Lockable,
  type Locked,
  type LockRecord,
  type LockRequest,
} from './locks.ts';
import {
  answerOf,
  endOf,
  extensions,
  fails,
  finishes,
  isStepId,
  mostLeases,
  opener,
  openings,
  recordOf,
  retries,
  stepPrincipalOf,
  stops,
  withTokens,
  type ActStepTransaction,
  type StepDatabase,
  type StepEnd,
  type StepPrincipal,
  type StepResult,
} from './step.ts';

/** Who a transaction works for: what the opener read from the rows at its first statement. */
export interface Principal {
  sessionId: string;
  accountId: string;
  firmId: string;
  firmState: string;
  restrictedAdministration: boolean;
  everyPractice: boolean;
  /** Empty when `everyPractice`. */
  practices: string[];
  /** Every pair a role in force gives; which mark is the wider is the authorizer's to say. */
  permissions: { name: string; mark: string }[];
  abroadFirm: boolean;
  abroadPractices: string[];
  lastAuthenticatedAt: Date;
}

/**
 * What the work may do with its transaction. It ends with the call that made it, and it
 * carries one call at a time: a second one beside a running one is refused.
 */
export interface Transaction {
  principal: Principal;
  /** One statement that reads or writes rows, its values apart from its text. */
  query: <Row>(text: string, values?: readonly unknown[]) => Promise<Row[]>;
  /** Locks rows in the order of the product. */
  takeLocks: (requests: LockRequest[]) => Promise<Locked[]>;
  /**
   * Work that may fail without failing the transaction: what it wrote and locked is
   * undone when it throws, and its error is thrown on. The work gets a handle of its own,
   * and until it ends the handle outside it is not used.
   */
  attempt: <T>(work: (tx: Transaction) => Promise<T>) => Promise<T>;
}

/** What the request layer knows of the caller. */
export interface Origin {
  sourceAddress?: string;
  country?: string;
}

/** A value beside an event, under a name its action lists. */
type Detail = string | number | boolean | null;

/** What an event says beyond who acted, on what action, and how it ended. */
export interface AuditEvent {
  practice?: string;
  record?: { type: string; id: string; patient?: string };
  pageNumber?: number;
  /** Further records: at most 100, or 10,000 of an export. */
  records?: { type: string; id: string; patient?: string; practice?: string }[];
  versionBefore?: number;
  versionAfter?: number;
  /** 32 bytes. */
  contentHash?: Uint8Array;
  secondPerson?: string;
  reasonCode?: string;
  recordCount?: number;
  detail?: Record<string, Detail | Detail[]>;
}

export interface Act {
  /** The code of `audit.action`. One act, one action. */
  action: string;
  origin?: Origin;
  /** What a refused or failed event names: known before the work runs. */
  subject?: Pick<AuditEvent, 'practice' | 'record'>;
}

/** The transaction of an act. Its attempts are handles of an act too. */
export interface ActTransaction extends Transaction {
  /**
   * Writes one event of the act, which is kept when the act is, and returns its id. The
   * identifier of a subject new to the firm is held until the transaction ends, and
   * another act that names it waits: so this is the last statement where it can be.
   */
  audit: (event?: AuditEvent) => Promise<string>;
  attempt: <T>(work: (tx: ActTransaction) => Promise<T>) => Promise<T>;
}

export type Opened<T> = { opened: true; value: T } | { opened: false };

/** Whether the database was reached, and by a short code, never by a message, why not. */
export type Reach = { reached: true } | { reached: false; why: string };

export interface Database {
  /**
   * Runs the work in one transaction under the scope of a session token. `opened: false`
   * when the token opens nothing: the work did not run, and no reason exists to give.
   *
   * A work that is not over at the limit (`workLimit`) is given up: the call is refused
   * with a `timeout`, nothing of the work is kept, and what it comes to later is dropped.
   */
  inScope: <T>(token: string, work: (tx: Transaction) => Promise<T>) => Promise<Opened<T>>;
  /**
   * Runs work that acts, or that shows data, and that writes its event with `audit`. The
   * value is returned when the act and its events are committed. Work that throws, that
   * cannot be committed or that leaves no event is undone; its refusal (`Refused`) or
   * failure is recorded in a transaction of its own, and the error is thrown on. When
   * even that cannot be recorded, the error carries the reason as `unrecorded`.
   *
   * When the connection was lost before the commit was answered, nobody here knows
   * whether the act was kept. No event says that it failed: the error is thrown with
   * `outcome: 'unknown'`, and `onUnrecorded` is told.
   */
  act: <T>(token: string, act: Act, work: (tx: ActTransaction) => Promise<T>) => Promise<Opened<T>>;
  /**
   * Whether a connection can be had and the database answers on it within the limit, in
   * milliseconds. It opens no scope and reads no table, and it never throws. A connection
   * that did not answer in time is ended; one that comes free later is left to the pool.
   */
  reachable: (limit: number) => Promise<boolean>;
  /**
   * The same question, with the reason when the answer is no: the code of the driver, the
   * system or the database where the error has one; `late` when the time ran out; `busy`
   * when it ran out while others had every connection; `unknown` for all else.
   */
  reach: (limit: number) => Promise<Reach>;
  /** Closes every connection. */
  end: () => Promise<void>;
}

export interface DatabaseOptions {
  /** Whom it works as, through the pooler: the role is this address's to say. */
  connectionString: string;
  /** The declarations of the tables, for the lock order. */
  tables: Lockable[];
  /** How many connections this process may hold. */
  connections: number;
  /** Throw when a transaction breaks the lock order. Default: true. */
  checkLockOrder?: boolean;
  /**
   * How long a work may run, in milliseconds, before it is given up. Default: 16,000, and
   * 61,000 for the login of a job: a second above the limit that the role has on a
   * transaction, so that the database's own answer comes first where there is one.
   */
  workLimit?: number;
  /**
   * Told of a refused or failed act whose event could not be written, with the reason,
   * and of an act whose commit was not answered, with its error. What it throws is
   * dropped. Default: nothing is done.
   */
  onUnrecorded?: (told: { action: string; reason: unknown }) => unknown;
}

/** As long as a request waits for a connection before it is told "busy". */
const waitForConnection = 2000;

/** The logins that run the steps of jobs, whose transactions may last a minute. */
const jobLogins = ['rcm_job_interactive', 'rcm_job_normal', 'rcm_job_bulk'];
/** The limit of a work when none is stated, by the login that the address names to the driver. */
function defaultLimit(address: string): number {
  if (!URL.canParse(address)) return 16_000;
  const { searchParams, username } = new URL(address);
  return jobLogins.includes(searchParams.get('user') ?? username) ? 61_000 : 16_000;
}

/** The longest time a timer of the runtime holds; a longer one would end at once. */
const longestLimit = 2 ** 31 - 1;

/**
 * The words a statement of the work may begin with: those that read or write rows. Every
 * other statement is refused before it is sent: the ones that end or split the
 * transaction, the ones whose effect outlives it, and the ones that change the role
 * itself, which a role may do to its own settings. A guard against a mistake, not the
 * wall: the walls are the role's rights, the signed scope, and the pooler that clears a
 * connection after every transaction. The function of audit events is called by `audit`
 * alone, which states the outcome, the session and the job. A function that runs a text as a
 * statement (`query_to_xml` and its like, `ts_stat`, `ts_rewrite`) and a name or a text
 * written in escapes (`U&`) would go past the list, and no statement of ours needs either.
 */
const sentWords = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'WITH', 'VALUES'];
const notSent = `a statement of the work begins with ${sentWords.slice(0, -1).join(', ')} or ${sentWords.at(-1) ?? ''}`;
const refusedInside =
  /set_config|pg_(?:try_)?advisory|(?:platform\.)?audit_append|_to_xml|ts_stat|ts_rewrite|(?<![\w'"$])u&["']/i;

/**
 * Where the statement starts: after space and comments, as the server reads them. A
 * comment may hold comments, and a line comment ends at either end-of-line character.
 */
function start(text: string): number {
  let at = 0;
  let depth = 0;
  while (at < text.length) {
    if (depth > 0) {
      if (text.startsWith('*/', at)) {
        depth -= 1;
        at += 2;
      } else if (text.startsWith('/*', at)) {
        depth += 1;
        at += 2;
      } else at += 1;
    } else if (text.startsWith('/*', at)) {
      depth = 1;
      at += 2;
    } else if (text.startsWith('--', at)) {
      const end = text.slice(at).search(/[\r\n]/);
      at = end === -1 ? text.length : at + end + 1;
    } else if (/\s/.test(text.charAt(at))) at += 1;
    else break;
  }
  return at;
}

/** The code of an error, which can be any text: one that has not the form of a code is not told. */
export function whyOf(error: unknown): string {
  const { code } = (error ?? {}) as { code?: unknown };
  return typeof code === 'string' && /^[A-Z0-9_]{2,40}$/.test(code) ? code : 'unknown';
}

/**
 * What the handle of a step refuses beside what every handle does: the ends of a step, the
 * stop of a job, an opener, and whatever hands out or lengthens leases, settles jobs or
 * queues steps. A list of words, and so a second fence. The wall is that the ends ask for a
 * token, which the work is not given.
 */
const refusedInStep =
  /step_finish|step_retry|step_fail|job_stop|job_settle|job_open|scope_begin|enqueue/i;
/** Three more have names that are ordinary words, and are refused with their schema alone. */
const schemaOfSteps = /(?<![\w$])queue(?![\w$])"?/gi;
const plainName = /^"?(take|extend|sweep)(?![\w$])/i;

/** The word of a step's list that a text holds, however it is written, or undefined. */
function heldInStep(text: string): string | undefined {
  const word = refusedInStep.exec(text)?.[0];
  if (word !== undefined) return word;
  for (const { 0: schema, index } of text.matchAll(schemaOfSteps)) {
    // Space and comments may stand before the point and after it, as before a statement.
    const point = text.slice(index + schema.length);
    const after = point.slice(start(point));
    if (!after.startsWith('.')) continue;
    const name = plainName.exec(after.slice(1 + start(after.slice(1))))?.[1];
    if (name !== undefined) return `queue.${name}`;
  }
  return undefined;
}

/** The reason a text is not sent, or null. A step's handle refuses more than a request's. */
export function refusal(text: string, inStep = false): string | null {
  const word = /^[(\s]*([A-Za-z]+)/.exec(text.slice(start(text)))?.[1]?.toUpperCase() ?? '';
  if (!sentWords.includes(word)) return notSent;
  const inside = (
    refusedInside.exec(text)?.[0] ?? (inStep ? heldInStep(text) : undefined)
  )?.toLowerCase();
  return inside === undefined ? null : `a statement of the work may not hold ${inside}`;
}

interface OpenerRow {
  session_id: string;
  account_id: string;
  firm_id: string;
  firm_state: string;
  restricted_administration: boolean;
  every_practice: boolean;
  practices: string[];
  permissions: string[];
  marks: string[];
  abroad_firm: boolean;
  abroad_practices: string[];
  last_authenticated_at: Date;
}

const principalOf = (row: OpenerRow): Principal => ({
  sessionId: row.session_id,
  accountId: row.account_id,
  firmId: row.firm_id,
  firmState: row.firm_state,
  restrictedAdministration: row.restricted_administration,
  everyPractice: row.every_practice,
  practices: row.practices,
  permissions: row.permissions.map((name, index) => ({ name, mark: row.marks[index] ?? '' })),
  abroadFirm: row.abroad_firm,
  abroadPractices: row.abroad_practices,
  lastAuthenticatedAt: row.last_authenticated_at,
});

/** The driver's configuration of one statement; its own type does not name the mode. */
interface Statement {
  text: string;
  values: unknown[];
  queryMode: 'extended';
}

/** The one place that sends: every statement by the extended protocol, unnamed. */
export function sendOn(
  client: PoolClient,
  text: string,
  values: readonly unknown[] = [],
): Promise<QueryResult<Record<string, unknown>>> {
  const statement: Statement = { text, values: [...values], queryMode: 'extended' };
  return client.query<Record<string, unknown>>(statement);
}

/** What every event of one transaction has in common; not for the work to say. */
interface Writing {
  action: string;
  origin: Origin | undefined;
  outcome: 'done' | 'refused' | 'failed';
}
/** The same when the scope is open: the events name its session, or the job of a step. */
interface WritingIn extends Writing {
  sessionId: string | null;
  jobId: string | null;
}

/** How far the transaction of an act came. */
interface Progress {
  wasOpened: boolean;
  /** Its commit was sent and the connection was lost before the answer. */
  isUnanswered: boolean;
}

const audited = `SELECT platform.audit_append(
  action => $1, outcome => $2, session => $3, source_address => $4, country => $5,
  practice => $6, record_type => $7, record => $8, patient => $9, page_number => $10,
  records => $11, version_before => $12, version_after => $13, content_hash => $14,
  second_person => $15, reason_code => $16, record_count => $17, detail => $18, job => $19) AS id`;

/** Whether a further value is written as it is. Of another, JSON makes `null` or a text. */
const isWritten = (value: unknown): boolean =>
  value === null ||
  typeof value === 'string' ||
  typeof value === 'boolean' ||
  Number.isFinite(value);

function detailOf(detail: NonNullable<AuditEvent['detail']>): string {
  for (const value of Object.values(detail)) {
    // A copy of the list, in which a hole is a value like any other.
    if (![...(Array.isArray(value) ? value : [value])].every(isWritten)) {
      throw new Error(
        'a further value of an event is a text, a finite number, true, false or null',
      );
    }
  }
  return JSON.stringify(detail);
}

function recordsOf(records: NonNullable<AuditEvent['records']>): string {
  // Asked of what was given, which the types may not have seen.
  if (records.some(({ type, id }: { type?: unknown; id?: unknown }) => !type || !id)) {
    throw new Error('a record of an event has its type and its key');
  }
  return JSON.stringify(
    records.map(({ type, id, patient, practice }) => ({ type, id, patient, practice })),
  );
}

/** The values of `audited`: the named ones of the event and nothing else it may carry. */
const valuesOf = (
  { action, origin, outcome, sessionId, jobId }: WritingIn,
  event: AuditEvent,
): unknown[] => [
  action,
  outcome,
  sessionId,
  origin?.sourceAddress,
  origin?.country,
  event.practice,
  event.record?.type,
  event.record?.id,
  event.record?.patient,
  event.pageNumber,
  // As text: the driver would send a list as an array of the database.
  event.records && recordsOf(event.records),
  event.versionBefore,
  event.versionAfter,
  event.contentHash,
  event.secondPerson,
  event.reasonCode,
  event.recordCount,
  event.detail && detailOf(event.detail),
  jobId,
];

/** Copied before the work runs, which may hold what the caller gave and change it. */
function copied({ action, origin, subject }: Act) {
  // Asked of what was given, which the types may not have seen.
  if (typeof (action as unknown) !== 'string' || action === '') {
    throw new TypeError('an act has the code of its action');
  }
  const { practice, record } = subject ?? {};
  return {
    action,
    origin: origin && Object.freeze({ ...origin }),
    subject: Object.freeze({
      ...(practice !== undefined && { practice }),
      ...(record && { record: Object.freeze({ ...record }) }),
    }),
  };
}

/**
 * Writes the event of a refusal or a failure with what the act was about, or without it when
 * that is outside the scope, which may be why it was refused.
 */
async function writeAbout(
  subject: NonNullable<Act['subject']>,
  write: (event: AuditEvent) => Promise<unknown>,
): Promise<void> {
  try {
    await write(subject);
  } catch (error) {
    const wasDenied = error instanceof DatabaseError && error.kind === 'denied';
    if (!wasDenied || Object.keys(subject).length === 0) throw error;
    await write({});
  }
}

/** What the work did wrong when it ended before everything it had started. */
const endedEarly = 'the work ended while a call or an attempt of its handle was still running';

/** Put beside an error by no assignment, which throws where the error takes no property. */
function beside(error: unknown, property: 'unrecorded' | 'outcome', value: unknown): void {
  if (typeof error !== 'object' || error === null) return;
  Reflect.defineProperty(error, property, { value, enumerable: true, configurable: true });
}

type Send = (text: string, values?: readonly unknown[]) => Promise<{ rows: unknown[] }>;

/**
 * What a handle is made with, for whomever it works. Without an act it has no `audit`, and it
 * leaves this file as a `Transaction` or a `StepTransaction`.
 */
interface Handle<Who> extends Pick<ActTransaction, 'query' | 'takeLocks' | 'audit'> {
  principal: Who;
  attempt: <T>(work: (tx: Handle<Who>) => Promise<T>) => Promise<T>;
}

/** The transaction's own handle, and what is left when it is closed. */
interface Made<Who> {
  tx: Handle<Who>;
  close: () => Promise<Closed>;
}
interface Closed {
  wasBusy: boolean;
  hasFailed: boolean;
  events: number;
  /** What the transaction has locked, for a second handle of it. */
  record: LockRecord | undefined;
}

/** One handle: the transaction's own, or that of an attempt. */
interface Frame<Who> {
  tx: Handle<Who>;
  /** The handle it was made inside; none for the transaction's own. */
  around: Frame<Who> | null;
  depth: number;
  /** What runs on it now. */
  busy: 'call' | 'attempt' | null;
  /** A statement of it was refused, by the server or by the driver before the server. */
  hasFailed: boolean;
  /** The events that stand in it: its own, and those of the attempts that were kept. */
  events: number;
  wasEnded: boolean;
}

/** A connection in the hand of one call. */
interface Line {
  send: Send;
  /** Ends the transaction, and gives back what the server says it did. */
  over: (word: 'COMMIT' | 'ROLLBACK') => Promise<string>;
  /**
   * How the connection stands: whether what was begun on it has ended, whether its work was
   * given up, after which nothing is sent on it, and what it reported of itself while no
   * statement was on the way.
   */
  state: { isOver: boolean; isGivenUp: boolean; lost: DatabaseError | null };
}

export function openDatabase({
  connectionString,
  tables,
  connections,
  checkLockOrder = true,
  workLimit = defaultLimit(connectionString),
  onUnrecorded = () => undefined,
}: DatabaseOptions): StepDatabase {
  if (!Number.isInteger(workLimit) || workLimit < 1 || workLimit > longestLimit) {
    throw new Error(
      `workLimit is a whole number of milliseconds, from 1 to ${String(longestLimit)}`,
    );
  }
  const pool = new Pool({
    connectionString,
    max: connections,
    connectionTimeoutMillis: waitForConnection,
  });
  // An idle client whose connection ended is removed by the pool. Without a listener its
  // error would end the process.
  pool.on('error', () => undefined);
  /** How many connections are in somebody's hand. One that is still being made is in none. */
  let lent = 0;
  pool.on('acquire', () => {
    lent += 1;
  });
  pool.on('release', () => {
    lent -= 1;
  });
  const { takeLocks } = lockHelper(tables);
  let ended: Promise<void> | undefined;

  async function taken(): Promise<PoolClient> {
    // A mistake of the caller, not a full house: no later call can succeed.
    if (ended !== undefined) throw new Error('this database was ended');
    try {
      return await pool.connect();
    } catch (error) {
      throw mapped(error, true);
    }
  }

  /**
   * Lends a connection to one call. One on which what was begun did not end for certain
   * serves nobody after it: it is ended, not given back. One that was lost is never ended
   * for certain, nor is one whose work was given up.
   */
  async function onLine<T>(call: (line: Line) => Promise<T>): Promise<T> {
    const client = await taken();
    const state: Line['state'] = { isOver: false, isGivenUp: false, lost: null };
    const onError = (error: unknown): void => {
      state.lost ??= mapped(error);
    };
    client.on('error', onError);

    const send = async (text: string, values?: readonly unknown[]) => {
      try {
        return await sendOn(client, text, values);
      } catch (error) {
        // What the connection said when it ended tells more than "it is not there".
        throw state.lost ?? mapped(error);
      }
    };
    const over = async (word: 'COMMIT' | 'ROLLBACK'): Promise<string> => {
      const { command } = await send(word);
      state.isOver = true;
      return command;
    };

    try {
      return await call({ send, over, state });
    } finally {
      client.removeListener('error', onError);
      client.release(state.isOver ? undefined : true);
    }
  }

  /** One transaction, which its call ends, or which is undone when the call throws. */
  const inTransaction = <T>(call: (line: Line) => Promise<T>): Promise<T> =>
    onLine(async (line) => {
      // Stated, not left to a default: the openers refuse every other level.
      await line.send('BEGIN ISOLATION LEVEL READ COMMITTED');
      try {
        return await call(line);
      } catch (error) {
        const { isOver, isGivenUp } = line.state;
        if (!isOver && !isGivenUp) await line.over('ROLLBACK').catch(() => undefined);
        throw error;
      }
    });

  /** Gives what runs a promise that is refused when the limit of a work has come. */
  async function limited<T>(
    state: Line['state'],
    run: (limit: Promise<never>) => Promise<T>,
  ): Promise<T> {
    const limit = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      state.isGivenUp = true;
      limit.reject(new DatabaseError('timeout'));
    }, workLimit);
    try {
      return await run(limit.promise);
    } finally {
      // Before the transaction is ended: a commit that was sent is not given up.
      clearTimeout(timer);
    }
  }

  /**
   * The work, and what it left on the way, against its limit. The race takes what comes
   * second, a rejection as well, and nobody hears of it.
   */
  async function worked<Who, T>(
    { tx, close }: Made<Who>,
    work: (tx: Handle<Who>) => Promise<T>,
    limit: Promise<never>,
  ): Promise<{ value: T } & Pick<Closed, 'events' | 'record'>> {
    let value;
    try {
      value = await Promise.race([work(tx), limit]);
    } catch (error) {
      // The handles are over at once, in the turn in which the limit came.
      await Promise.race([close(), limit]).catch(() => undefined);
      throw error;
    }
    const { wasBusy, hasFailed, events, record } = await Promise.race([close(), limit]);
    if (wasBusy) throw new Error(endedEarly);
    // A statement failed and the work went on: nothing of it is kept.
    if (hasFailed) throw new DatabaseError('defect');
    return { value, events, record };
  }

  async function commit(
    { over, state }: Line,
    progress: Pick<Progress, 'isUnanswered'> = { isUnanswered: false },
  ): Promise<void> {
    // Known to be lost before the commit: that one is not sent.
    const wasThere = state.lost === null;
    let answer;
    try {
      answer = await over('COMMIT');
    } catch (error) {
      const wasLost = state.lost !== null || mapped(error).kind === 'gone';
      progress.isUnanswered = wasThere && wasLost;
      throw error;
    }
    // A second wall, which no test reaches: a transaction that had failed answers
    // ROLLBACK to a commit.
    if (answer !== 'COMMIT') throw new DatabaseError('defect');
  }

  /** One transaction under the scope of a token: of an act when `writing` says of which. */
  const transaction = <T>(
    token: string,
    writing: Writing | null,
    work: (tx: ActTransaction) => Promise<T>,
    progress: Progress = { wasOpened: false, isUnanswered: false },
  ): Promise<Opened<T>> =>
    inTransaction(async (line) => {
      const { rows } = await line.send('SELECT * FROM platform.scope_begin($1)', [token]);
      const row = rows[0] as OpenerRow | undefined;
      if (row === undefined) {
        await line.over('ROLLBACK');
        return { opened: false };
      }
      const made = handle({
        principal: principalOf(row),
        send: line.send,
        writing: writing && { ...writing, sessionId: row.session_id, jobId: null },
      });
      progress.wasOpened = true;
      const { value, events } = await limited(line.state, (limit) => worked(made, work, limit));
      // Nothing is kept of an act that left no event.
      if (writing !== null && events === 0) throw new DatabaseError('defect');
      await commit(line, progress);
      return { opened: true, value };
    });

  /** One transaction of a step: of one that acts when `acting` holds what is said of it. */
  async function stepped<T>(
    step: string,
    given: Buffer,
    acting: { of: Act | ((principal: StepPrincipal) => Act) } | null,
    work: (tx: ActStepTransaction) => Promise<{ value: T } & StepEnd>,
    whenUsedUp?: (tx: ActStepTransaction) => Promise<void>,
  ): Promise<StepResult<T>> {
    if (!isStepId(step)) throw new DatabaseError('defect');
    const stated = acting && (typeof acting.of === 'function' ? acting.of : copied(acting.of));
    return withTokens([given], ([token]) =>
      inTransaction(async (line) => {
        const { send, over, state } = line;
        let row: unknown;
        let opening;
        try {
          [row] = (await send(opener, [step, token])).rows;
          opening = answerOf(row, openings);
        } catch (error) {
          const hasChanged = error instanceof DatabaseError && error.kind === 'serialization';
          if (!hasChanged) throw error;
          opening = 'changed' as const;
        }
        if (opening !== 'opened') {
          await over('ROLLBACK');
          return { answer: opening };
        }
        const its = { principal: stepPrincipalOf(row), send, isStep: true };
        // Of the row, and not of the principal, which others hold and could change.
        const { jobId } = its.principal;
        const act = typeof stated === 'function' ? copied(stated(its.principal)) : stated;
        const writing = (outcome: Writing['outcome']): WritingIn | null =>
          act && { action: act.action, origin: act.origin, outcome, sessionId: null, jobId };

        const { value, answer } = await limited(state, async (limit) => {
          const within = (text: string) => Promise.race([send(text), limit]);
          // No attempt of the work has this name, and no statement of the work reaches it.
          if (act) await within('SAVEPOINT of_the_work');
          const made = handle({ ...its, writing: writing('done') });
          const done = await worked(made, work, limit);
          const { value: returned } = done;
          let { events, record } = done;
          const how = endOf(returned);
          const { value } = returned;
          const recorded = act && recordOf(returned, how, events);
          if (act && recorded !== 'done') {
            await within('ROLLBACK TO SAVEPOINT of_the_work');
            // The locks that the work took went with it, and nobody took one before it: the
            // next handle begins a record of its own.
            record = undefined;
          }
          if (act) await within('RELEASE SAVEPOINT of_the_work');
          if (act && (recorded === 'refused' || recorded === 'failed')) {
            const own = handle({ ...its, writing: writing(recorded) });
            const write = ({ attempt }: ActStepTransaction): Promise<void> =>
              writeAbout(act.subject, (event) => attempt((tx) => tx.audit(event)));
            ({ events } = await worked(own, write, limit));
          }
          /** An end of the step, by the package's own step and token. The limit is for it too. */
          const ends = async <Answer extends string>(
            text: string,
            known: readonly Answer[],
            more: unknown[] = [],
          ): Promise<Answer> => {
            const { rows } = await Promise.race([send(text, [step, token, ...more]), limit]);
            return answerOf(rows[0], known);
          };
          if (how.end === 'finish') {
            return { value, answer: await ends(finishes, ['finished', 'job_done', 'gone']) };
          }
          if (how.end === 'retry') {
            const { waitSeconds, counted } = how;
            const known = ['waits', 'used_up', 'gone'] as const;
            const answer = await ends(retries, known, [waitSeconds, counted]);
            if (answer !== 'used_up') return { value, answer };
            // A handle of its own: that of the work is over, and what it locked is held.
            if (whenUsedUp) {
              const last = handle({ ...its, writing: writing('failed'), record });
              events += (await worked(last, whenUsedUp, limit)).events;
              if (act && events === 0) throw new DatabaseError('defect');
            }
          }
          return { value, answer: await ends(fails, ['failed', 'gone']) };
        });
        if (answer === 'gone') {
          await over('ROLLBACK');
          return { answer };
        }
        await commit(line);
        return { answer, value };
      }),
    );
  }

  /**
   * Records that an act was refused or failed, in a transaction of its own: that of the
   * act has ended and its connection was given back.
   */
  async function recorded(
    token: string,
    writing: Writing,
    subject: NonNullable<Act['subject']>,
  ): Promise<void> {
    await writeAbout(subject, async (event) => {
      const { opened } = await transaction(token, writing, (tx) => tx.audit(event));
      if (!opened) throw new Error('the token opens nothing any more');
    });
  }

  /** How far a question came: whether its time is over, and whether it has its connection. */
  interface Asking {
    isOver: boolean;
    hasConnection: boolean;
  }

  /** Asks on a connection of the pool, and until `over` comes. */
  async function answers(over: Promise<Reach>, asking: Asking): Promise<Reach> {
    const client = await pool.connect();
    if (asking.isOver) {
      // It came free after the limit, and nothing is wrong with it.
      client.release();
      return over;
    }
    asking.hasConnection = true;
    // A connection that is lost says so, and without a listener that ends the process.
    const onError = (): void => undefined;
    client.on('error', onError);
    let hasAnswered = false;
    try {
      const answer = sendOn(client, 'SELECT 1').then((): Reach => ({ reached: true }));
      const first = await Promise.race([answer, over]);
      hasAnswered = first.reached;
      return first;
    } finally {
      client.removeListener('error', onError);
      client.release(hasAnswered ? undefined : true);
    }
  }

  const reach: Database['reach'] = async (limit) => {
    const over = Promise.withResolvers<Reach>();
    const asking: Asking = { isOver: false, hasConnection: false };
    const outOfTime = (): Reach => ({
      reached: false,
      why: !asking.hasConnection && lent >= connections ? 'busy' : 'late',
    });
    const timer = setTimeout(() => {
      asking.isOver = true;
      over.resolve(outOfTime());
    }, limit);
    try {
      return await Promise.race([answers(over.promise, asking), over.promise]);
    } catch (error) {
      const why = whyOf(error);
      // The pool's own wait can end before the limit, and its error has no code.
      if (why === 'unknown' && mapped(error, true).kind === 'busy') return outOfTime();
      return { reached: false, why };
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    end: () => (ended ??= pool.end()),

    reach,
    reachable: async (limit) => (await reach(limit)).reached,

    inScope: (token, work) => transaction(token, null, work),

    async act(token, act, work) {
      const { action, origin, subject } = copied(act);
      const tell = (reason: unknown): void => {
        void new Promise((resolve) => {
          resolve(onUnrecorded({ action, reason }));
        }).catch(() => undefined);
      };
      const progress: Progress = { wasOpened: false, isUnanswered: false };
      try {
        return await transaction(token, { action, origin, outcome: 'done' }, work, progress);
      } catch (error) {
        // Without a scope nobody is known whose event it would be.
        if (!progress.wasOpened) throw error;
        // The act may have been kept, with its event: one that says it failed could lie.
        if (progress.isUnanswered) {
          beside(error, 'outcome', 'unknown');
          tell(error);
          throw error;
        }
        const outcome = error instanceof Refused ? 'refused' : 'failed';
        try {
          await recorded(token, { action, origin, outcome }, subject);
        } catch (reason) {
          beside(error, 'unrecorded', reason);
          tell(reason);
        }
        throw error;
      }
    },

    inStep: (step, token, work, whenUsedUp) => stepped(step, token, null, work, whenUsedUp),
    actStep: (step, token, act, work, whenUsedUp) =>
      stepped(step, token, { of: act }, work, whenUsedUp),

    async extendLeases(leases) {
      if (leases.length === 0) return [];
      if (leases.length > mostLeases) throw new DatabaseError('defect');
      const steps = leases.map(({ step }) => step);
      if (!steps.every(isStepId)) throw new DatabaseError('defect');
      const given = leases.map(({ token }) => token);
      const rows = await withTokens(given, (tokens) =>
        onLine(async ({ send, state }) => {
          const answered = await send(extensions, [steps, tokens]);
          state.isOver = true;
          return answered.rows as { id: string }[];
        }),
      );
      // The rows come in the order of the steps. Those of a step that was given twice stand
      // among them as they were given.
      return steps.map((step) => {
        const at = rows.findIndex(({ id }) => id === step);
        const [row] = at === -1 ? [] : rows.splice(at, 1);
        return { step, answer: answerOf(row, ['extended', 'held', 'ended', 'gone']) };
      });
    },

    async stopJob(step, given) {
      if (!isStepId(step)) throw new DatabaseError('defect');
      return withTokens([given], ([token]) =>
        inTransaction(async (line) => {
          const { rows } = await line.send(stops, [step, token]);
          const answer = answerOf(rows[0], ['stopped', 'removed', 'not_stopped', 'gone']);
          await commit(line);
          return answer;
        }),
      );
    },
  };

  function handle<Who>({
    principal,
    send,
    writing = null,
    isStep = false,
    record = checkLockOrder ? lockRecord() : undefined,
  }: {
    principal: Who;
    send: Send;
    /** Of an act. Kept apart from the principal, which the work holds and could change. */
    writing?: WritingIn | null;
    /** Whether it refuses what only the handle of a step does. */
    isStep?: boolean;
    /** What an earlier handle of the same transaction has locked. */
    record?: LockRecord | undefined;
  }): Made<Who> {
    /** The last statement sent. One is on the way at most: each handle carries one call. */
    let last: Promise<unknown> = Promise.resolve();

    /** What is still on the way has ended, one way or the other. */
    const settled = async (): Promise<void> => {
      await last.catch(() => undefined);
    };

    /**
     * A handle is over when it was ended, or when the one around it is. The transaction's
     * own is around every other, so that none outlives the transaction: not one made
     * after its end either.
     */
    const isOver = (frame: Frame<Who>): boolean =>
      frame.wasEnded || (frame.around !== null && isOver(frame.around));
    const over = (frame: Frame<Who>): Error =>
      new Error(`the ${frame.around === null ? 'transaction' : 'attempt'} of this handle is over`);

    /**
     * Runs one call of a handle, when the handle is free. An attempt is one call of the
     * handle around it, from its savepoint to the end of that savepoint.
     */
    async function alone<T>(
      frame: Frame<Who>,
      as: 'call' | 'attempt',
      call: () => Promise<T>,
    ): Promise<T> {
      if (isOver(frame)) throw over(frame);
      if (frame.busy === 'attempt') {
        throw new Error('an attempt is open on this handle: use the one the attempt was given');
      }
      if (frame.busy === 'call') {
        throw new Error('a call of this handle has not ended: one call at a time');
      }
      frame.busy = as;
      try {
        return await call();
      } finally {
        frame.busy = null;
      }
    }

    function frameOf(around: Frame<Who> | null): Frame<Who> {
      /**
       * A statement of this handle, which is the one place where the work sends. Nothing
       * is sent on a handle that is over. That a statement failed is kept, however the
       * work takes it.
       */
      const sent: Send = async (text, values) => {
        if (isOver(frame)) throw over(frame);
        const promise = send(text, values);
        last = promise;
        try {
          return await promise;
        } catch (error) {
          frame.hasFailed = true;
          throw error;
        }
      };
      const depth: number = around === null ? 0 : around.depth + 1;
      const frame: Frame<Who> = {
        around,
        depth,
        busy: null,
        hasFailed: false,
        events: 0,
        wasEnded: false,
        tx: {
          principal,
          async query<Row>(text: string, values?: readonly unknown[]) {
            const why = refusal(text, isStep);
            if (why !== null) throw new Error(why);
            return alone(frame, 'call', async () => (await sent(text, values)).rows as Row[]);
          },
          takeLocks: (requests) =>
            alone(frame, 'call', () =>
              takeLocks({ query: ({ text, values }) => sent(text, values) }, requests, record),
            ),
          attempt: <T>(work: (tx: Handle<Who>) => Promise<T>): Promise<T> =>
            alone(frame, 'attempt', async () => {
              // The locks held now are still held after a rollback to here; those taken
              // inside are not.
              const before = record && { ...record, rows: new Map(record.rows), taking: false };
              // Its depth in its name: when an attempt left open inside it has a
              // savepoint of its own, the rollback must not meet that one.
              const savepoint = `attempt_${String(depth)}`;
              await sent(`SAVEPOINT ${savepoint}`);
              // The transaction may have ended while the savepoint was on the way.
              if (isOver(frame)) throw over(frame);
              const inner = frameOf(frame);
              let outcome: { value: T } | { error: unknown };
              try {
                outcome = { value: await work(inner.tx) };
              } catch (error) {
                outcome = { error };
              }
              const wasBusy = inner.busy !== null;
              // Ended first, so that nothing new begins while the last statement comes
              // to its end. When the attempt was ended from outside, with what is around
              // it, nothing below is sent: there is nothing left to undo.
              inner.wasEnded = true;
              await settled();
              if (!('error' in outcome)) {
                // A statement that failed while the work went on is a failure all the same.
                if (wasBusy) outcome = { error: new Error(endedEarly) };
                else if (inner.hasFailed) outcome = { error: new DatabaseError('defect') };
              }
              if (!('error' in outcome)) {
                await sent(`RELEASE SAVEPOINT ${savepoint}`);
                frame.events += inner.events;
                return outcome.value;
              }
              try {
                await sent(`ROLLBACK TO SAVEPOINT ${savepoint}`);
                await sent(`RELEASE SAVEPOINT ${savepoint}`);
              } catch {
                // The attempt could not be undone, so the transaction cannot be kept, which
                // this handle now knows. The first error says more than this one.
              }
              // Not when the handle around it is over: what undid that one put the record
              // back already, and the copy made here is older than what was locked since.
              if (!isOver(frame)) record = before;
              throw outcome.error;
            }),
          ...(writing !== null && {
            audit: (event: AuditEvent = {}) =>
              alone(frame, 'call', async () => {
                let values;
                try {
                  values = valuesOf(writing, event);
                } catch (error) {
                  // An event that cannot even be sent is one that was refused.
                  frame.hasFailed = true;
                  throw error;
                }
                const [row] = (await sent(audited, values)).rows as [{ id: string }];
                frame.events += 1;
                return row.id;
              }),
          }),
        } as Handle<Who>,
      };
      return frame;
    }

    const root = frameOf(null);
    return {
      tx: root.tx,
      async close() {
        const wasBusy = root.busy !== null;
        root.wasEnded = true;
        await settled();
        return { wasBusy, hasFailed: root.hasFailed, events: root.events, record };
      },
    };
  }
}
