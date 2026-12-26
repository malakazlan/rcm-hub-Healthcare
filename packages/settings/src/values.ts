import type { Setting, ValueType } from './setting.ts';

export type Stored =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: 'type' | 'range' | 'fixed' };

const longest = 2_000;
const wrongType: Stored = Object.freeze({ ok: false, reason: 'type' });

function wholeText(min: number, max: number, input: unknown): Stored {
  if (typeof input === 'number') {
    // `-0` is refused as a number as it is as a text: zero has no sign.
    if (!Number.isInteger(input) || Object.is(input, -0)) return wrongType;
  } else if (typeof input !== 'string' || !/^(?:0|-?[1-9][0-9]*)$/.test(input)) {
    return wrongType;
  }
  const value = Number(input);
  return value >= min && value <= max
    ? { ok: true, text: String(value) }
    : { ok: false, reason: 'range' };
}

/** The one stored text of a value of this type, whoever may set it. */
export function textOf(type: ValueType, input: unknown): Stored {
  if (typeof input === 'string' && input.length > longest) return wrongType;
  if (type.kind === 'whole') return wholeText(type.min, type.max, input);
  if (typeof input !== 'string') return wrongType;
  const isOne =
    type.kind === 'choice' ? type.values.includes(input) : /^\+[0-9]{8,15}$/.test(input);
  return isOne ? { ok: true, text: input } : wrongType;
}

/** Checks what a caller sent, and gives its one stored text. A fixed setting takes nothing. */
export function stored(entry: Setting, input: unknown): Stored {
  return entry.change.by === 'release' ? { ok: false, reason: 'fixed' } : textOf(entry.type, input);
}

/**
 * The value of a stored text. It throws for a text that `stored` could not have made; a
 * fixed setting, which nobody sets, has the text of its default alone.
 */
export function read(entry: Setting, text: string): number | string {
  const isStored =
    typeof text === 'string' &&
    textOf(entry.type, text).ok &&
    (entry.change.by === 'permission' || text === String(entry.default));
  if (!isStored) throw new Error(`settings: what is stored for ${entry.key} is not a value of it`);
  return entry.type.kind === 'whole' ? Number(text) : text;
}

/**
 * Whether the change from the text in force to the next one weakens a protection. `inForce` is
 * the value in force for the target of the change: its current row, or else the text of the
 * default. Whoever applies the change reads it and passes it, in the transaction that writes
 * the next one. It throws for a text it cannot judge; only a setting that protects nothing can
 * have `none` in force, and a change of it never weakens.
 */
export function weakens(entry: Setting, inForce: string, next: string): boolean {
  const { type, weaker } = entry;
  if (weaker === 'none') return false;
  // A number by its size, a code by its place on the list: never by the letters of its text.
  const rank = (text: string): number => {
    const value = read(entry, text);
    return type.kind === 'choice' ? type.values.indexOf(text) : Number(value);
  };
  const [before, after] = [rank(inForce), rank(next)];
  return weaker === 'higher' ? after > before : after < before;
}

/** Whether the change from the text in force to the next one needs a second person. */
export function secondPersonNeeded(entry: Setting, inForce: string, next: string): boolean {
  if (entry.secondPerson === 'to_weaken') return weakens(entry, inForce, next);
  return entry.secondPerson !== 'never';
}
