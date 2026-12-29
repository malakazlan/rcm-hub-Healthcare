import { codes, type Code } from './codes.ts';
import { describeFailure, fingerprintOf } from './failure.ts';
import { safely } from './safely.ts';

export type { Code } from './codes.ts';
export { processOutput, type Output } from './output.ts';

/** All that a log line can say besides its code. None of it is free text. */
export interface Fields {
  op?: string;
  firm?: string;
  practice?: string;
  /** The reference of an object's key, never the token of the object. */
  object?: string;
  request?: string;
  /** The process that asks, by its name in our own table. */
  identity?: string;
  /** The person, or the job that asks for nobody. */
  actor?: string;
  job?: string;
  /** The part of the product that asks: one word of our own list. */
  component?: string;
  count?: number;
  ms?: number;
  bytes?: number;
  length?: number;
  status?: number;
  /** What a call was answered, and why: each one word of our own lists. */
  answer?: string;
  reason?: string;
  /** What a program is allowed to hold: one word of our own list. */
  profile?: string;
  /** Why the database was not reached: the code of a system, or one word of ours. */
  why?: string;
}

export interface Logger {
  info: (code: Code, fields?: Fields) => void;
  warn: (code: Code, fields?: Fields) => void;
  error: (code: Code, error: unknown, fields?: Fields) => void;
}

/** Writes one line, or throws. */
export type Recorder = (level: Level, code: Code, fields?: Fields) => void;

type Level = keyof Logger;

/**
 * Each text value has the one form that our own code gives it. A looser form, such as "any
 * word", would also fit a date of birth, a family name or a member number.
 */
const hasForm =
  (form: RegExp) =>
  (value: unknown): value is string =>
    typeof value === 'string' && form.test(value);
/** An identifier that we made: a UUID. */
const isId = hasForm(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
/** A name from our own lists, such as an operation or an error code: `claim.not_found`. */
const isDottedName = hasForm(/^[a-z][a-z0-9_]{0,31}(?:\.[a-z][a-z0-9_]{0,31}){1,3}$/);
/** One word of our own lists, such as an answer or the reason for one: `not_found`. */
const isWord = hasForm(/^[a-z][a-z_]{0,31}$/);
/**
 * A code that a system gave a failure to connect: five characters of the database, a name
 * of the operating system (`ECONNREFUSED`) or words of the encryption (`CERT_HAS_EXPIRED`).
 * Or one of our own words where there is no such code, or where it is not told.
 */
const isReasonOfReach = hasForm(
  /^(?=.{4,40}$)(?:late|busy|unknown|not_believed|away|files|refused|[0-9A-Z]{5}|E[A-Z0-9]+|[A-Z]+(?:_[A-Z0-9]+)+)$/,
);
const isService = hasForm(/^[a-z][a-z0-9-]{1,31}$/);
/** `dev`, or the commit the program was built from. A server refuses to start by it, too. */
export const isBuild = hasForm(/^(?:dev|[0-9a-f]{7,40})$/);
/** A class is named in code. The name of a primitive that was thrown is its type. */
const isClassName = hasForm(/^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/);
const isCode = (value: unknown): boolean => codes.some((code) => code === value);

/** The fields in the order in which they are written, and what each accepts. */
const accepts: Record<keyof Fields, (value: unknown) => boolean> = {
  op: isDottedName,
  firm: isId,
  practice: isId,
  object: isId,
  request: isId,
  identity: isWord,
  actor: isId,
  job: isId,
  component: isWord,
  count: Number.isFinite,
  ms: Number.isFinite,
  bytes: Number.isFinite,
  length: Number.isFinite,
  status: Number.isFinite,
  answer: isWord,
  reason: isWord,
  profile: isWord,
  why: isReasonOfReach,
};

interface Program {
  service: string;
  build: string;
}

/** One line of the log, and how many of its parts were dropped. */
function lineOf(
  { service, build }: Program,
  level: Level,
  code: unknown,
  fields: unknown,
  thrown?: { error: unknown },
): { text: string; dropped: number } {
  let dropped = 0;
  const checked = (value: unknown, isAccepted: (value: unknown) => boolean): unknown => {
    if (isAccepted(value)) return value;
    dropped += 1;
    return '[dropped]';
  };

  const line: Record<string, unknown> = {
    time: new Date().toISOString(),
    level,
    service: checked(service, isService),
    build: checked(build, isBuild),
    code: checked(code, isCode),
  };
  const given = Object(fields) as Record<string, unknown>;
  const keys = safely(() => Object.keys(given)) ?? [];
  for (const [key, isAccepted] of Object.entries(accepts)) {
    if (keys.includes(key))
      line[key] = checked(
        safely(() => given[key]),
        isAccepted,
      );
  }
  dropped += keys.filter((key) => !Object.hasOwn(accepts, key)).length;

  if (thrown) {
    const failure = describeFailure(thrown.error);
    const name = String(checked(failure.class, isClassName));
    line.error = {
      class: name,
      // Only a code of our own lists is written; another's is known by class and frames.
      ...(isDottedName(failure.code) ? { code: failure.code } : {}),
      frames: failure.frames,
      fingerprint: fingerprintOf(name, failure.frames),
    };
  }
  if (dropped > 0) line.dropped = dropped;
  return { text: `${JSON.stringify(line)}\n`, dropped };
}

const toOutput = (line: string): unknown => process.stdout.write(line);

/**
 * The only writer of log lines. Types keep free text out; the same rules hold at run time,
 * for callers that the types do not reach.
 */
export function createLogger(program: Program, write: (line: string) => void = toOutput): Logger {
  function put(level: Level, code: unknown, fields: unknown, thrown?: { error: unknown }): void {
    write(lineOf(program, level, code, fields, thrown).text);
  }

  return {
    info: (code, fields) =>
      safely(() => {
        put('info', code, fields);
      }),
    warn: (code, fields) =>
      safely(() => {
        put('warn', code, fields);
      }),
    error: (code, error, fields) =>
      safely(() => {
        put('error', code, fields, { error });
      }),
  };
}

/**
 * For an act that may not be done without its line. It writes what the logger would, and
 * throws when `write` does or when a part of the line had to be dropped.
 */
export function createRecorder(program: Program, write: (line: string) => void): Recorder {
  return (level, code, fields) => {
    const { text, dropped } = lineOf(program, level, code, fields);
    write(text);
    if (dropped > 0) throw new Error('a part of the line was dropped');
  };
}
