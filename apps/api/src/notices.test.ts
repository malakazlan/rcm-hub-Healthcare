import assert from 'node:assert/strict';
import { test } from 'node:test';
import { catalogue, type Operation } from '@rcm/catalogue';
import { notices } from '@rcm/notices';
import { actions } from './actions.ts';
import { raisedBy } from './notices.ts';
import { operations as productOperations } from './operations.ts';

const registry = catalogue(productOperations, actions);
assert.ok(registry.ok);
const operations: Operation[] = Object.values(registry.operations);
const actionOf = ({ audit }: Operation): string | null => ('action' in audit ? audit.action : null);

/**
 * The acts that somebody has to be told of, by the action of their event, from the requirements:
 * a change of a role or of a practice assignment (FR-P2-081), and what an administrator does to
 * the account of a user (FR-P1-176, FR-P1-033).
 */
const mustTell: readonly string[] = [
  'user.sessions.ended',
  'practice.assigned',
  'practice.unassigned',
];
/** The other changes of access. A new one is put on one of the two lists before it is built. */
const tellsNobody: Readonly<Record<string, string>> = {
  'session.signed_out': 'a person ends their own session',
  'session.ended_by_self': 'a person ends their own session',
};

test('notices of acts: which operation tells of which kinds [FR-P2-081, FR-P1-176, LD-224]', () => {
  assert.deepEqual(raisedBy, {
    'user.sessions.end': ['NT-02', 'NT-04'],
    'practice.assign': ['NT-09'],
    'practice.unassign': ['NT-09'],
  });
  const kindsOf = (name: string): readonly string[] =>
    (raisedBy as Record<string, readonly string[]>)[name] ?? [];
  const silent = operations.filter(
    (operation) =>
      mustTell.includes(actionOf(operation) ?? '') && kindsOf(operation.name).length === 0,
  );
  assert.deepEqual(
    silent.map(({ name }) => name),
    [],
    'the act has to tell somebody: give it its kinds of notice, and raise them in its handler',
  );
  // Both ways: every act of the list is of an operation, and only such an operation tells.
  assert.deepEqual(
    operations.filter(({ name }) => kindsOf(name).length > 0).map(actionOf),
    mustTell,
  );
  assert.deepEqual(
    Object.keys(raisedBy).filter((name) => registry.find(name) === undefined),
    [],
  );
  // What is raised is ready: a release brings its rules, and never without its wording.
  for (const kind of Object.values(raisedBy).flat()) {
    assert.notEqual(notices.wordingOf(kind), 'not_ready', kind);
  }
});

test('notices of acts: every change of access is one that tells or one that need not [FR-P2-081, FR-P1-176, LD-224]', () => {
  assert.deepEqual(
    operations
      .filter(({ context, kind }) => context === 'access' && kind === 'change')
      .map((operation) => actionOf(operation) ?? operation.name)
      .sort(),
    [...mustTell, ...Object.keys(tellsNobody)].sort(),
    'say of the new act whether somebody has to be told of it, by the requirements',
  );
});
