import assert from 'node:assert/strict';
import { ProtectedFieldError, type Place, type ProtectedFieldErrorKind } from '../index.ts';

export const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;

export const place: Place = {
  firm: uuid('0a'),
  table: 'audit.identity_record_version',
  column: 'display_reference',
  row: uuid('31'),
};

export function thrownBy(act: () => unknown): unknown {
  try {
    act();
  } catch (error) {
    return error;
  }
  return assert.fail('nothing was thrown');
}

/** The act ends in the error of this kind. */
export function refusedAs(kind: ProtectedFieldErrorKind, act: () => unknown, what?: string): void {
  const error = thrownBy(act);
  assert.ok(error instanceof ProtectedFieldError, what);
  assert.equal(error.kind, kind, what);
}

/** The act ends in a `TypeError` of the package with this message. */
export function refusedWith(message: string, act: () => unknown): void {
  const error = thrownBy(act);
  assert.ok(error instanceof TypeError);
  assert.equal(error.message, message);
  assert.equal(error.cause, undefined);
}
