/**
 * What the taker and a runner say to each other: one JSON object a line. The runner begins
 * with its hello. Whatever is not one of these, whole and with nothing beside it, is no
 * message.
 */
import * as z from 'zod';

/** The words of the runners that there are. A step kind is registered to one of them. */
export const runnerWords = ['job_interactive', 'job_normal', 'job_bulk'] as const;
export type RunnerWord = (typeof runnerWords)[number];

/** What becomes of a step: the outcomes of the dispatcher, and a step that was not run. */
export const outcomes = [
  ...['finished', 'job_done', 'waits', 'failed', 'stopped', 'removed', 'not_stopped'],
  ...['gone', 'again', 'unknown', 'refused'],
] as const;
export type Outcome = (typeof outcomes)[number];

/** The most places that a runner can say it has. */
export const mostPlaces = 100;
/** The most bytes of a line, without its end. */
export const longestLine = 4096;

const id = z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
const free = z.int().min(0).max(mostPlaces);
/** 32 bytes, in the one way of writing them. */
const token = z
  .string()
  .regex(/^[A-Za-z0-9+/]{43}=$/)
  .refine((text) => Buffer.from(text, 'base64').toString('base64') === text);

const hello = z.strictObject({
  t: z.literal('hello'),
  v: z.literal(1),
  word: z.enum(runnerWords),
  /** The kinds of step that this runner can run. */
  kinds: z.array(z.string().regex(/^[a-z][a-z0-9_.]{0,62}$/)),
  /** All the places that it has. How many of them are free now, the beat after it says. */
  free,
});
const end = z.strictObject({ t: z.literal('end'), id, outcome: z.enum(outcomes), free });
const beat = z.strictObject({ t: z.literal('beat'), free });
const step = z.strictObject({ t: z.literal('step'), id, token });

const messages = {
  runner: z.discriminatedUnion('t', [hello, end, beat]),
  taker: step,
};
export type Hello = z.infer<typeof hello>;
export type StepMessage = z.infer<typeof step>;
export type FromRunner = z.infer<(typeof messages)['runner']>;
export type FromTaker = StepMessage;
/** Who says something. */
export type Side = keyof typeof messages;
export interface Said {
  runner: FromRunner;
  taker: FromTaker;
}

/** The message that a line of this side holds, or null. Why it is none is not told. */
export function messageOf<From extends Side>(from: From, line: string): Said[From] | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  const { success, data } = messages[from].safeParse(value);
  return success ? (data as Said[From]) : null;
}

/** A message as its line. One that no line holds is a mistake of ours, and is not sent. */
export function encoded(message: FromRunner | FromTaker): string {
  const line = JSON.stringify(message);
  if (Buffer.byteLength(line) > longestLine) {
    throw new Error(`a message is of ${String(longestLine)} bytes at the most`);
  }
  return `${line}\n`;
}

export function stepMessage(step: string, lease: Buffer): StepMessage {
  if (lease.length !== 32) throw new Error('the token of a lease is of 32 bytes');
  return { t: 'step', id: step, token: lease.toString('base64') };
}
export const tokenOf = ({ token: text }: StepMessage): Buffer => Buffer.from(text, 'base64');
