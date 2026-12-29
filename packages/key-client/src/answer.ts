import type { KeyObject } from 'node:crypto';
import { isId } from './id.ts';
import { takeKeys } from './key-bytes.ts';
import { defect, NoAnswer } from './no-answer.ts';

/** The words of the door for a refusal, when the request itself was a good one. */
export interface Refusal {
  ok: false;
  reason: 'not_allowed' | 'not_found' | 'exists' | 'destroyed' | 'unavailable';
  /** With `exists`: that of the key which the object has. */
  reference?: string;
}

/** Every version of a key that is in use. */
export interface Versions {
  newest: number;
  keys: ReadonlyMap<number, KeyObject>;
}

export type Made = { ok: true } | Refusal;
export type LeafKeys = { ok: true; data: Versions; hash: Versions } | Refusal;
export type NewKey = { ok: true; reference: string; key: KeyObject } | Refusal;
export type OpenedKey = { ok: true; key: KeyObject } | Refusal;

type Members = Record<string, unknown>;
type KeyOf = ReturnType<typeof takeKeys>;
const reasons = ['not_allowed', 'not_found', 'exists', 'destroyed', 'unavailable'] as const;

const isObject = (value: unknown): value is Members =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
/** Whether a value is an object with these members and no other. */
const hasOnly = (value: unknown, ...names: string[]): value is Members =>
  isObject(value) && Object.keys(value).sort().join() === names.sort().join();

function refusalOf(value: unknown): Refusal | undefined {
  const isWithReference = hasOnly(value, 'ok', 'reason', 'reference');
  if (!isWithReference && !hasOnly(value, 'ok', 'reason')) return undefined;
  if (value.ok !== false) return undefined;
  // The client built the request, so the mistake is ours.
  if (value.reason === 'bad_request') throw defect('bad_request');
  const reason = reasons.find((one) => one === value.reason);
  if (reason === undefined) return undefined;
  if (!isWithReference) return { ok: false, reason };
  const { reference } = value;
  return reason === 'exists' && isId(reference) ? { ok: false, reason, reference } : undefined;
}

/** The versions as the door writes them: the newest is the last of them. */
function versionsOf(value: unknown, keyOf: KeyOf): Versions | undefined {
  if (!hasOnly(value, 'newest', 'keys') || !Array.isArray(value.keys)) return undefined;
  const keys = new Map<number, KeyObject>();
  let last = 0;
  for (const one of value.keys as unknown[]) {
    if (!hasOnly(one, 'version', 'key')) return undefined;
    const { version } = one;
    const key = keyOf(one.key);
    if (key === undefined || !Number.isInteger(version) || Number(version) <= last)
      return undefined;
    last = Number(version);
    keys.set(last, key);
  }
  return last > 0 && value.newest === last ? { newest: last, keys } : undefined;
}

/**
 * An answer without the name of its request, which has to be this one: another is the answer
 * to another request, or was sent before this one was read. The door reads no request of a
 * caller that its table does not know, so one refusal has no name. It can be believed: it only
 * has the keys dropped that are held.
 */
function withoutName(value: unknown, id: string): unknown {
  const isNameless = hasOnly(value, 'ok', 'reason') && !value.ok && value.reason === 'not_allowed';
  if (isNameless || !isObject(value)) return value;
  const { id: said, ...rest } = value;
  if (said !== id) throw new NoAnswer('key_client.wrong_id', {});
  return rest;
}

/**
 * Reads the body of an answer to the request of this name, which has to be one of the door's
 * to the letter. The keys are taken out and overwritten first.
 */
const reading =
  <Good>(goodOf: (value: unknown, keyOf: KeyOf) => Good | undefined) =>
  (body: Buffer, id: string): Good | Refusal => {
    const keyOf = takeKeys(body);
    const text = body.toString('latin1');
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      // The error of the runtime repeats the text.
    }
    // A member that comes twice, or a space, is lost on the way there and back.
    if (JSON.stringify(value) !== text) throw defect('body');
    const rest = withoutName(value, id);
    const answer = goodOf(rest, keyOf) ?? refusalOf(rest);
    if (answer === undefined) throw defect('body');
    return answer;
  };

export const readMade = reading<{ ok: true }>((value) =>
  hasOnly(value, 'ok') && value.ok === true ? { ok: true } : undefined,
);

export const readLeafKeys = reading<{ ok: true; data: Versions; hash: Versions }>(
  (value, keyOf) => {
    if (!hasOnly(value, 'ok', 'data', 'hash') || value.ok !== true) return undefined;
    const [data, hash] = [versionsOf(value.data, keyOf), versionsOf(value.hash, keyOf)];
    return data && hash && { ok: true, data, hash };
  },
);

export const readNewKey = reading<{ ok: true; reference: string; key: KeyObject }>(
  (value, keyOf) => {
    if (!hasOnly(value, 'ok', 'reference', 'key') || value.ok !== true) return undefined;
    const { reference } = value;
    const key = keyOf(value.key);
    return key && isId(reference) ? { ok: true, reference, key } : undefined;
  },
);

export const readOpenedKey = reading<{ ok: true; key: KeyObject }>((value, keyOf) => {
  if (!hasOnly(value, 'ok', 'key') || value.ok !== true) return undefined;
  const key = keyOf(value.key);
  return key && { ok: true, key };
});
