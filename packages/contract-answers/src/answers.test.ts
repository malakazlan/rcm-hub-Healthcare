import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as exported from './index.ts';
import { answerOf, answers, type Answer } from './index.ts';

/** The whole list by hand: the status, and whether the same call may be sent again. */
const expected: Record<Answer, [status: number, retry: boolean]> = {
  ok: [200, false],
  invalid_input: [400, false],
  key_missing: [400, false],
  signed_out: [401, false],
  reauthenticate: [401, false],
  refused: [403, false],
  firm_state: [403, false],
  needs_second_person: [403, false],
  proof_stale: [403, false],
  not_found: [404, false],
  in_progress: [409, true],
  conflict: [409, false],
  key_reused: [422, false],
  busy: [503, true],
  failed: [500, false],
};

test('answers: the list is closed, and each has its status and its words [ADR-040]', () => {
  assert.deepEqual(Object.keys(exported).sort(), ['answerOf', 'answers']);
  assert.deepEqual(
    Object.entries(answers).map(([name, { status, retry }]) => [name, [status, retry]]),
    Object.entries(expected),
  );
  assert.equal(Object.keys(answers).length, 15);

  assert.ok(Object.isFrozen(answers), 'no answer can be added');
  for (const [name, answer] of Object.entries(answers)) {
    assert.ok(Object.isFrozen(answer), `${name} can be changed`);
    assert.deepEqual(Object.keys(answer), ['status', 'retry', 'words'], name);
  }
});

test('answers: the words are one plain sentence that gives no reason away [ADR-040, SR-P2-030]', () => {
  const statuses = [200, 400, 401, 403, 404, 409, 422, 500, 503];
  // The reasons of @rcm/authorize, as the log writes them, and what they are about.
  const kept =
    /unknown|operation|caller|state|permission|scope|freshness|defect|practice|firm|role|table/i;
  for (const [name, { status, words }] of Object.entries(answers)) {
    assert.ok(statuses.includes(status), name);
    assert.match(words, /^[A-Z][A-Za-z ,]+\.$/, `${name}: one sentence with a full stop`);
    assert.doesNotMatch(words, kept, name);
    assert.doesNotMatch(words, /_/, name);
  }
  assert.equal(answers.not_found.words, 'This was not found.');
  assert.equal(answers.needs_second_person.words, 'This needs the approval of a second person.');
  assert.equal(answers.proof_stale.words, 'Please try that again.');
  const all = Object.values(answers).map(({ words }) => words);
  assert.equal(new Set(all).size, 15, 'two answers say the same');
});

test('answers: each kind of database error has its answer, and any other word is a defect of ours [ADR-040]', () => {
  // The kinds of `ErrorKind` in @rcm/data, which this package does not import.
  const kinds: Record<string, Answer> = {
    busy: 'busy',
    timeout: 'busy',
    lock_timeout: 'busy',
    deadlock: 'busy',
    serialization: 'busy',
    unique: 'conflict',
    reference: 'conflict',
    check: 'conflict',
    denied: 'not_found',
    gone: 'failed',
    defect: 'failed',
  };
  assert.equal(Object.keys(kinds).length, 11);
  for (const [kind, answer] of Object.entries(kinds)) assert.equal(answerOf(kind), answer, kind);

  for (const word of ['', 'BUSY', ' busy', 'other', 'ok', 'not_found', 'toString', '__proto__']) {
    assert.equal(answerOf(word), 'failed', word);
  }
  for (const value of [undefined, null, 1, ['busy']]) {
    assert.equal(answerOf(value as unknown as string), 'failed');
  }
});
