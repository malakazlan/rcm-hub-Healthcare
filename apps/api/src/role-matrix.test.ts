import assert from 'node:assert/strict';
import { test } from 'node:test';
import { authorize, type Subject } from '@rcm/authorize';
import { access, catalogue, type Operation, type Registry, type Target } from '@rcm/catalogue';
import { isReached } from '@rcm/test-product';
import { actions } from './actions.ts';
import { operations as productOperations } from './operations.ts';

const made = catalogue(productOperations, actions);
assert.ok(made.ok);
const registry: Registry = made;
const operations = Object.values(registry.operations);
const firmRoles = access.roles.filter(({ side }) => side === 'firm').map(({ code }) => code);

const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;
const [firm, own, other, record] = [uuid('0a'), uuid('a1'), uuid('a2'), uuid('c1')];

/** The permissions of which an operation asks for one, or none where everybody may call it. */
const codesOf = ({ permission }: Operation): readonly string[] | null =>
  typeof permission === 'string' ? [permission] : 'anyOf' in permission ? permission.anyOf : null;

/** What an operation names as its target for a practice, or for a document of the firm. */
function targetOf(operation: Operation, practice: string | null): Target | undefined {
  // One form of input leaves the practice out where the others say that there is none.
  const inputs = [practice, ...(practice === null ? [undefined] : [])].map((one) => ({
    ...{ practice: one, part: record, removal: record, upload: record, page: record },
    ...{ user_account: record, invitation: record, flag: record },
  }));
  return inputs
    .map((input) => operation.target(input))
    .find((target) => 'firm' in target === (practice === null));
}

/** Somebody of the staff with the released cells of these roles, assigned to one practice. */
const subjectOf = (...roles: string[]): Subject => ({
  ...{ firmId: firm, firmState: 'active', everyPractice: false, practices: [own] },
  permissions: access.cells
    .filter(({ role }) => roles.includes(role))
    .map(({ permission, mark }) => ({ name: permission, mark })),
});

/** Whether the operation is allowed, after `authorize` said what the marks and the codes say. */
function isAllowed(operation: Operation, roles: string[], practice: string | null): boolean {
  const target = targetOf(operation, practice);
  if (target === undefined) return false;
  const codes = codesOf(operation);
  const marks = access.cells
    .filter(({ role, permission }) => roles.includes(role) && codes?.includes(permission))
    .map(({ mark }) => mark);
  const place = 'firm' in target ? 'firm' : target.practices;
  const should = codes === null || isReached(marks, [own], place);
  const [caller] = operation.callers;
  const verdict = authorize({ registry, operation, caller, subject: subjectOf(...roles), target });
  assert.equal(verdict.allowed, should, `${operation.name}: ${roles.join(' ')}: ${String(place)}`);
  return should;
}

/** What a role may call an operation for: the practice assigned, the firm, both or nothing. */
function reachOfRole(operation: Operation, ...roles: string[]): string {
  const onOwn = isAllowed(operation, roles, own);
  const onFirm = isAllowed(operation, roles, null);
  // Another practice is reached with a permission of the firm alone, and never otherwise.
  if (isAllowed(operation, roles, other)) assert.ok(onOwn);
  return onOwn && onFirm ? 'both' : onOwn ? 'P1' : onFirm ? 'firm' : '-';
}

test('role matrix: what each role of a firm may call, operation by operation [FR-P2-021, SR-P2-050, SR-P2-052]', () => {
  assert.equal(operations.length, 46);
  const wide = Math.max(...operations.map(({ name }) => name.length)) + 2;
  const line = (first: string, words: string[], ...asked: string[]): string =>
    [first.padEnd(wide), ...words.map((one) => one.padEnd(6)), ...asked].join('').trimEnd();
  const short: Record<string, string> = {
    ...{ biller: 'Bil', payment_poster: 'Pos', coder: 'Cod', quality_auditor: 'QA' },
    ...{ client_account_manager: 'CAM', team_lead: 'TL', manager: 'Mgr' },
    ...{ firm_administrator: 'FA', compliance_reviewer: 'CR' },
  };
  const table = [
    line(
      '',
      firmRoles.map((role) => short[role] ?? role),
      'callers  one of',
    ),
    ...operations.map((operation) =>
      line(
        operation.name,
        firmRoles.map((role) => reachOfRole(operation, role)),
        operation.callers.join(', ').padEnd(9),
        codesOf(operation)?.join(', ') ?? 'everybody',
      ),
    ),
  ];
  // P1: for the practice that the person is assigned to. firm: for the firm itself, such as a
  // document of no practice. A practice of the firm that is not assigned is reached where a
  // permission of the firm gives `both`. Behind them stand who calls it and the permissions of
  // which it asks for one, so that another with the same holders is seen too. A line that
  // changes is a change of who may do what.
  assert.equal(
    `\n${table.join('\n')}\n`,
    `
                        Bil   Pos   Cod   QA    CAM   TL    Mgr   FA    CR    callers  one of
session.list_own        firm  firm  firm  firm  firm  firm  firm  firm  firm  session  everybody
session.sign_out        firm  firm  firm  firm  firm  firm  firm  firm  firm  session  everybody
session.end_own         firm  firm  firm  firm  firm  firm  firm  firm  firm  session  everybody
user.sessions.end       -     -     -     -     -     -     -     firm  -     session  user.session.end
practice.assign         -     -     -     -     -     -     -     firm  -     session  practice.assign
practice.unassign       -     -     -     -     -     -     -     firm  -     session  practice.assign
user.role.give          -     -     -     -     -     -     -     firm  -     session  user.role.assign
user.role.end           -     -     -     -     -     -     -     firm  -     session  user.role.assign
user.invite             -     -     -     -     -     -     -     firm  -     session  user.invite
user.invite.again       -     -     -     -     -     -     -     firm  -     session  user.invite
user.invite.revoke      -     -     -     -     -     -     -     firm  -     session  user.invite
notice.list_own         firm  firm  firm  firm  firm  firm  firm  firm  firm  session  everybody
notice.count_own        firm  firm  firm  firm  firm  firm  firm  firm  firm  session  everybody
notice.open_own         firm  firm  firm  firm  firm  firm  firm  firm  firm  session  everybody
file.upload.begin       P1    P1    -     -     -     P1    P1    -     -     session  file.upload
file.upload.chunk       P1    P1    -     -     -     P1    P1    -     -     session  file.upload
file.upload.view        P1    P1    -     -     -     P1    P1    -     -     session  file.upload
file.upload.complete    P1    P1    -     -     -     P1    P1    -     -     session  file.upload
file.upload.cancel      P1    P1    -     -     -     P1    P1    -     -     session  file.upload
file.check              -     -     -     -     -     -     -     -     -     job      file.upload
file.read               -     -     -     -     -     -     -     -     -     job      file.upload
document.open           both  both  both  both  both  both  both  both  both  session  file.view, feeschedule.view, coverage.answer.open, playbook.view
document.list           both  both  both  both  both  both  both  both  both  session  file.view, feeschedule.view, coverage.answer.open, playbook.view
page.image              both  both  both  both  both  both  both  both  both  session  file.view, feeschedule.view, coverage.answer.open, playbook.view
page.keep               both  both  both  both  both  both  both  both  both  machine  file.view, feeschedule.view, coverage.answer.open, playbook.view
document.kind.decide    P1    P1    -     -     -     P1    P1    -     -     session  file.classify.confirm
flag.view               P1    P1    P1    P1    -     P1    P1    -     P1    session  file.view
flag.resolve            P1    P1    -     -     -     P1    P1    -     -     session  file.classify.confirm
retention.lengthen      -     -     -     -     -     -     -     firm  -     session  file.retention.manage
retention.list          -     -     -     -     -     -     -     firm  -     session  file.retention.manage
retention.due           -     -     -     -     -     -     -     firm  firm  session  file.retention.manage, file.hold.manage
hold.set                -     -     -     -     -     -     P1    both  both  session  file.hold.manage
hold.list               -     -     -     -     -     -     P1    both  both  session  file.hold.manage
file.download.ticket    -     -     -     -     -     P1    P1    -     -     session  file.download
file.download.take      -     -     -     -     -     P1    P1    -     -     session  file.download
file.download.send      -     -     -     -     -     P1    P1    -     -     machine  file.download
file.download.withhold  -     -     -     -     -     P1    P1    -     -     machine  file.download
part.remove             -     -     -     -     -     P1    P1    -     -     session  file.remove
part.restore            -     -     -     -     -     P1    P1    -     -     session  file.remove
removal.list            -     -     -     -     -     P1    P1    -     -     session  file.remove
file.give_up            -     -     -     -     -     P1    P1    -     -     session  file.remove
mask.mark               P1    P1    -     -     -     P1    P1    -     -     session  file.classify.confirm
mask.confirm            P1    P1    -     -     -     P1    P1    -     -     session  file.classify.confirm
mask.correct            P1    P1    -     -     -     P1    P1    -     -     session  file.classify.confirm
mask.enlarge            P1    P1    -     -     -     P1    P1    -     -     session  file.classify.confirm
mask.view               P1    P1    -     -     -     P1    P1    -     -     session  file.classify.confirm
`,
  );
});

test('role matrix: without a role only the own sessions and the own notices are left [ST-P2-002, SR-P2-050]', () => {
  assert.deepEqual(
    operations.filter((one) => reachOfRole(one) !== '-').map(({ name }) => name),
    [
      ...['session.list_own', 'session.sign_out', 'session.end_own'],
      ...['notice.list_own', 'notice.count_own', 'notice.open_own'],
    ],
  );
});

/**
 * The operations that change something with permissions that nobody holds alone, and that do not
 * ask for the second person yet. Module 16 builds the confirmation, and empties the list.
 */
const waitsForModule16: Readonly<Record<string, string>> = {
  'hold.set': 'the hold is set by one person until a second can confirm it',
  'retention.lengthen': 'the period is lengthened by one person until a second can confirm it',
  // The second person of the permission is for some roles alone (FR-P2-128). With module 16 the
  // giving of those has its confirmation; the taking away of any is one person's act for good, and
  // is then left out by a word of its own here.
  'user.role.give':
    'every predefined role needs a second person: each is refused until module 16 lets one confirm it',
  'user.role.end': 'one person takes away any role, and the permission says that of none',
};

test('role matrix: what nobody may do alone declares its second person, or waits on the list [FR-P2-021, SR-P2-052, LD-219]', (t) => {
  const holders = new Map<string, { alone: string[]; ofTwo: string[] }>();
  for (const { permission, role, secondPerson } of access.cells) {
    const found = holders.get(permission) ?? { alone: [], ofTwo: [] };
    found[secondPerson ? 'ofTwo' : 'alone'].push(role);
    holders.set(permission, found);
  }
  const isOfTwo = (code: string): boolean => {
    const found = holders.get(code);
    return found !== undefined && found.ofTwo.length > 0 && found.alone.length === 0;
  };
  const waiting = operations.filter(
    (operation) =>
      operation.kind !== 'read' &&
      // `none` is all that an operation can say today: another word is a second person.
      (operation.secondPerson as string) === 'none' &&
      codesOf(operation)?.every(isOfTwo),
  );
  // Both ways: one that is on the list and no longer waits is taken off.
  assert.deepEqual(
    waiting.map(({ name }) => name).sort(),
    Object.keys(waitsForModule16).sort(),
    'declare the second person of the operation, or say why it waits',
  );

  const mixed = [...holders].filter(([, { alone, ofTwo }]) => alone.length > 0 && ofTwo.length > 0);
  t.diagnostic(
    `${String([...holders.keys()].filter(isOfTwo).length)} permissions are of two for all`,
  );
  t.diagnostic(`${String(mixed.length)} permissions are of two for some of their holders`);
  for (const [code, { alone, ofTwo }] of mixed) {
    t.diagnostic(`${code}: of two for ${ofTwo.join(', ')}; alone for ${alone.join(', ')}`);
  }
});

/**
 * The permissions of the acts that ask for a proof of identity, by the requirements (P1, table
 * A), and which: a new one for a change of a role, of a custom role or of a practice assignment,
 * one of the last ten minutes for an invitation. Written here by hand: what an operation says of
 * itself is held to it.
 */
const asksForProof: Readonly<Record<string, 'new' | 'recent'>> = {
  'user.role.assign': 'new',
  'role.custom.manage': 'new',
  'practice.assign': 'new',
  'user.invite': 'recent',
};

/**
 * The operations of such an act that do not ask for the proof yet, because `authorize` refuses
 * every one that does until a proof can be shown. No sign-in exists, so none reaches a server.
 * Module 15 builds the proof, lets each say which it asks for, and empties the list.
 */
const waitsForModule15: Readonly<Record<string, string>> = {
  'practice.assign': 'who may see a practice is changed without a new proof until one can be shown',
  'practice.unassign':
    'who may see a practice is changed without a new proof until one can be shown',
  'user.role.give': 'a role is given without a new proof until one can be shown',
  'user.role.end': 'a role is taken away without a new proof until one can be shown',
  'user.invite': 'a person is invited without a recent proof until one can be shown',
  'user.invite.again': 'a person is invited again without a recent proof until one can be shown',
  'user.invite.revoke': 'an invitation is revoked without a recent proof until one can be shown',
};

test('role matrix: what asks for a proof of identity says so, or waits on the list [FR-P2-004, FR-P1-022, SR-P2-052, LD-221]', () => {
  const known = new Set(access.cells.map(({ permission }) => permission));
  assert.deepEqual(
    Object.keys(asksForProof).filter((code) => !known.has(code)),
    [],
  );
  const silent = operations.filter(
    (operation) =>
      operation.kind !== 'read' &&
      codesOf(operation)?.some(
        (code) => (asksForProof[code] ?? operation.freshness) !== operation.freshness,
      ),
  );
  // Both ways: one that says which it asks for is taken off the list, and one that does not is
  // put on it.
  assert.deepEqual(
    silent.map(({ name }) => name),
    Object.keys(waitsForModule15),
    'declare the proof of the operation, or say why it waits',
  );
});
