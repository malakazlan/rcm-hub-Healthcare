import { codes, type Code } from './codes.ts';
import { describeFailure, fingerprintOf } from './failure.ts';
import { safely } from './safely.ts';

export type { Code } from './codes.ts';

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
}

export interface Logger {
  info: (code: Code, fields?: Fields) => void;
  warn: (code: Code, fields?: Fields) => void;
  error: (code: Code, error: unknown, fields?: Fields) => void;
}

type Level = keyof Logger;

const isIdentifier = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(value);
const isCode = (value: unknown): boolean => codes.some((code) => code === value);

/** The fields in the order in which they are written, and what each accepts. */
const accepts: Record<keyof Fields, (value: unknown) => boolean> = {
  op: isIdentifier,
  firm: isIdentifier,
  request: isIdentifier,
  actor: isIdentifier,
  count: Number.isFinite,
  ms: Number.isFinite,
  bytes: Number.isFinite,
  length: Number.isFinite,
  status: Number.isFinite,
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
      service: checked(service, isIdentifier),
      build: checked(build, isIdentifier),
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
      const name = String(checked(failure.class, isIdentifier));
      line.error = {
        class: name,
        ...(isIdentifier(failure.code) ? { code: failure.code } : {}),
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
