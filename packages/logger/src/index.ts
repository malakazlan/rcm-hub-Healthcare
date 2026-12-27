import { codes, type Code } from './codes.ts';
import { describeFailure, fingerprintOf } from './failure.ts';
import { safely } from './safely.ts';

export type { Code } from './codes.ts';
export { processOutput, type Output } from './output.ts';

/** All that a log line can say besides its code. None of it is free text. */
export interface Fields {
  op?: string;
  firm?: string;
  request?: string;
  actor?: string;
  count?: number;
  ms?: number;
  bytes?: number;
  length?: number;
  status?: number;
  /** What a call was answered, and why: each one word of our own lists. */
  answer?: string;
  reason?: string;
  /** Why the database was not reached: the code of a system, or one word of ours. */
  why?: string;
}

export interface Logger {
  info: (code: Code, fields?: Fields) => void;
  warn: (code: Code, fields?: Fields) => void;
  error: (code: Code, error: unknown, fields?: Fields) => void;
}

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
 * Or one of our three words where there is no such code.
 */
const isReasonOfReach = hasForm(
  /^(?=.{4,40}$)(?:late|busy|unknown|[0-9A-Z]{5}|E[A-Z0-9]+|[A-Z]+(?:_[A-Z0-9]+)+)$/,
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
  request: isId,
  actor: isId,
  count: Number.isFinite,
  ms: Number.isFinite,
  bytes: Number.isFinite,
  length: Number.isFinite,
  status: Number.isFinite,
  answer: isWord,
  reason: isWord,
  why: isReasonOfReach,
};

/**
 * The only writer of log lines. Types keep free text out; the same rules hold at run time,
 * for callers that the types do not reach.
 */
export function createLogger(
  { service, build }: { service: string; build: string },
  write: (line: string) => void = (line) => process.stdout.write(line),
): Logger {
  function put(level: Level, code: unknown, fields: unknown, thrown?: { error: unknown }): void {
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
    write(`${JSON.stringify(line)}\n`);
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
