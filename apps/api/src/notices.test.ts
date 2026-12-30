import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { access, catalogue, rows, type Operation } from '@rcm/catalogue';
import { notices } from '@rcm/notices';
import { startServer, type Pooler } from '@rcm/test-db';
import {
  bringRows,
  productPooler,
  releasedDatabase,
  type Person,
  type Released,
} from '@rcm/test-product';
import { actions } from './actions.ts';
import { raisedBy } from './notices.ts';
import { operations as productOperations } from './operations.ts';
import { runServer } from './test-support/run-server.ts';

const registry = catalogue(productOperations, actions);
assert.ok(registry.ok);
const operations: Operation[] = Object.values(registry.operations);
const actionOf = ({ audit }: Operation): string | null => ('action' in audit ? audit.action : null);

/** A role that one person may give: of those that the product brings, none is one. */
const helper = 'sample_helper';
const withHelper = {
  permissions: access.permissions,
  roles: [...access.roles, { code: helper, side: 'firm', name: 'Helper' }],
  cells: [
    ...access.cells,
    { role: helper, permission: 'practice.view', mark: 'assigned', secondPerson: false },
  ],
};

const server = startServer();
let released: Released;
let pooler: Pooler;
before(async () => {
  released = await releasedDatabase(server);
  await bringRows(server, released.database, { ...rows(registry), access: withHelper });
  pooler = await productPooler(server);
});
after(() => {
  server.stop();
});

/**
 * The acts that somebody has to be told of, by the action of their event, from the requirements:
 * a change of a role or of a practice assignment (FR-P2-081), and what an administrator does to
 * the account of a user (FR-P1-176, FR-P1-033).
 */
const mustTell: readonly string[] = [
  'user.sessions.ended',
  'practice.assigned',
  'practice.unassigned',
  'user.role.given',
  'user.role.ended',
];
/** The other changes of access or of an account. A new one is put on one of the two lists. */
const tellsNobody: Readonly<Record<string, string>> = {
  'session.signed_out': 'a person ends their own session',
  'session.ended_by_self': 'a person ends their own session',
  'invitation.made': 'telling of an invitation needs its own wording (LD 227, LD 228 point 10)',
  'invitation.sent_again':
    'telling of an invitation needs its own wording (LD 227, LD 228 point 10)',
  'invitation.revoked': 'telling of an invitation needs its own wording (LD 227, LD 228 point 10)',
};

test('notices of acts: which operation tells of which kinds [FR-P2-081, FR-P1-176, LD-224]', () => {
  assert.deepEqual(raisedBy, {
    'user.sessions.end': ['NT-02', 'NT-04'],
    'practice.assign': ['NT-09'],
    'practice.unassign': ['NT-09'],
    'user.role.give': ['NT-09'],
    'user.role.end': ['NT-09'],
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

/** What the words of each kind say, and the operations of which that is true. */
const trueOf: Readonly<Record<string, { says: string; of: readonly string[] }>> = {
  'NT-02': { says: 'an administrator ended the sessions of the reader', of: ['user.sessions.end'] },
  'NT-04': {
    says: 'an administrator made a change to a user of the firm',
    of: ['user.sessions.end'],
  },
  'NT-09': {
    says: 'a role or a practice assignment in the firm changed',
    of: ['practice.assign', 'practice.unassign', 'user.role.give', 'user.role.end'],
  },
};

test('notices of acts: a kind is raised by the operations of which its words are true, and by no other [FR-P5-001, FR-P1-033, LD-224]', () => {
  const raising = new Map<string, string[]>();
  for (const [operation, kinds] of Object.entries(raisedBy)) {
    for (const kind of kinds) raising.set(kind, [...(raising.get(kind) ?? []), operation]);
  }
  assert.deepEqual([...raising.keys()].sort(), Object.keys(trueOf).sort());
  for (const [kind, { says, of }] of Object.entries(trueOf)) {
    assert.deepEqual(
      raising.get(kind),
      of,
      `${kind} says that ${says}: an act of which that is not true needs its own wording or kind first`,
    );
  }
});

test('notices of acts: every change of access or of an account is one that tells or one that need not [FR-P2-081, FR-P1-176, LD-224]', () => {
  const classOf = new Map(
    rows(registry).actions.map(({ code, class: ofEvents }) => [code, ofEvents]),
  );
  /** An input that has an identifier under every name, whatever an operation calls its own. */
  const input = new Proxy({}, { get: () => randomUUID() });
  const isOfAccount = ({ target }: Operation): boolean =>
    (target(input).records ?? []).some(({ type }) => type === 'account');
  const isAsked = (operation: Operation): boolean =>
    operation.kind !== 'read' &&
    (operation.context === 'access' ||
      (classOf.get(actionOf(operation) ?? '') === 'change' && isOfAccount(operation)));
  assert.deepEqual(
    operations
      .filter(isAsked)
      .map((operation) => actionOf(operation) ?? operation.name)
      .sort(),
    [...mustTell, ...Object.keys(tellsNobody)].sort(),
    'say of the new act whether somebody has to be told of it, by the requirements',
  );
  // The record finds them by itself too, in whatever part of the product they are.
  assert.deepEqual(
    operations.filter(isOfAccount).map(actionOf),
    mustTell,
    'an act whose event names an account',
  );
});

/** Whom an operation is run on: a coder with a session, who is assigned to the first practice. */
interface On {
  user: Person;
  practices: string[];
}
/** The input by which each operation that tells somebody changes something. */
const runs: Readonly<Record<string, (on: On) => unknown>> = {
  'user.sessions.end': ({ user }) => ({ user_account: user.account }),
  'practice.assign': ({ user, practices }) => ({
    user_account: user.account,
    practice: practices[1],
  }),
  'practice.unassign': ({ user, practices }) => ({
    user_account: user.account,
    practice: practices[0],
  }),
  'user.role.give': ({ user }) => ({ user_account: user.account, user_role: helper }),
  'user.role.end': ({ user }) => ({ user_account: user.account, user_role: 'coder' }),
};

test('notices of acts: each operation of the table, when it is run, keeps notices of exactly the kinds that the table names [FR-P5-005, FR-P2-081, FR-P1-176, LD-224]', async (t) => {
  const { address } = await runServer(t, {
    RCM_DATABASE_URL: pooler.url(released.database, 'rcm_application'),
    TEST_OPERATIONS: 'product',
  });
  assert.deepEqual(
    Object.keys(raisedBy).sort(),
    Object.keys(runs).sort(),
    'an operation that tells somebody is run here: say with which input it changes something',
  );
  for (const [operation, kinds] of Object.entries(raisedBy)) {
    // A firm for each, so that every notice in it is of this act.
    const { id: firm, practices } = released.firm('active', 'active');
    const by = released.person(firm, ['firm_administrator'], []);
    const user = released.person(firm, ['coder'], practices.slice(0, 1));
    const response = await fetch(`${address}/api/op/${operation}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-sample-token': by.token,
        'idempotency-key': randomUUID(),
      },
      body: JSON.stringify(runs[operation]?.({ user, practices })),
    });
    assert.equal(response.status, 200, `${operation}: ${await response.text()}`);
    assert.deepEqual(
      server
        .sql(
          released.database,
          `SELECT n.kind_code || ' ' || n.subject_id FROM notice.notification AS n
             JOIN audit.event AS e ON e.id::text = n.source_key AND e.outcome = 'done'
            WHERE n.firm_id = '${firm}' ORDER BY 1`,
        )
        .split('\n'),
      [...kinds].sort().map((kind) => `${kind} ${user.account}`),
      operation,
    );
  }
});
