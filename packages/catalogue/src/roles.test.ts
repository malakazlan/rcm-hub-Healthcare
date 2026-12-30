import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import {
  access,
  accessList,
  AccessRefused,
  secondPersonPermissions,
  type Access,
  type RoleCell,
  type ScopeMark,
} from './index.ts';

/** How many entries there are of each word. */
function counted(words: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const word of words) counts[word] = (counts[word] ?? 0) + 1;
  return counts;
}
const { permissions, roles, cells } = access;

// Every number below was counted in the table of the requirements, and not in these lists.

test('permissions: the list holds what the requirements hold, and no more [FR-P2-020, SR-P2-052]', () => {
  assert.equal(permissions.length, 253);
  assert.equal(new Set(permissions.map(({ name }) => name)).size, 253);
  assert.deepEqual(counted(permissions.map(({ group }) => group)), {
    ...{ own: 6, read: 22, work: 84, quality: 3, approval: 8, take_out: 6, settings: 39 },
    ...{ administration: 27, compliance: 11, client: 10, operator: 37 },
  });
  assert.deepEqual(counted(permissions.map(({ grantable }) => grantable)), {
    ...{ yes: 181, role_only: 29, no: 43 },
  });
  assert.deepEqual(counted(permissions.map(({ dataClass }) => dataClass)), {
    ...{ C2: 7, C3: 125, C4: 119, C5: 1, 'C3, C5': 1 },
  });
  assert.deepEqual(counted(permissions.map(({ agent }) => String(agent))), {
    ...{ true: 41, false: 212 },
  });
  assert.equal(Math.max(...permissions.map(({ allows }) => allows.length)), 498);
  // Permissions of families that are not built yet are in no role, and not here.
  for (const name of [
    ...['notification.delegate.set', 'notification.rules.manage', 'report.fee.manage'],
    ...['client.pattern.share', 'portal.sign', 'agent.portal.use'],
  ]) {
    assert.ok(!permissions.some((one) => one.name === name), name);
  }
});

test('roles: the fourteen hold what the matrix gives them, each with its mark [FR-P2-021, SR-P2-052]', () => {
  assert.deepEqual(
    roles.map(({ code, side }) => `${code} ${side}`),
    [
      ...['biller firm', 'payment_poster firm', 'coder firm', 'quality_auditor firm'],
      ...['client_account_manager firm', 'team_lead firm', 'manager firm'],
      ...['firm_administrator firm', 'compliance_reviewer firm', 'client_user client'],
      ...['platform_administrator operator', 'support operator', 'outside_reviewer operator'],
      'data_host_responder operator',
    ],
  );
  assert.equal(cells.length, 592);
  assert.deepEqual(counted(cells.map(({ role }) => role)), {
    ...{ biller: 63, payment_poster: 42, coder: 19, quality_auditor: 15 },
    ...{ client_account_manager: 35, team_lead: 117, manager: 159, firm_administrator: 54 },
    ...{ compliance_reviewer: 25, client_user: 15, platform_administrator: 35, support: 4 },
    ...{ outside_reviewer: 5, data_host_responder: 4 },
  });
  assert.deepEqual(
    counted(cells.map(({ mark, secondPerson }) => `${mark}${secondPerson ? ' of two' : ''}`)),
    {
      ...{ assigned: 331, 'assigned of two': 22, own: 74, firm: 64, 'firm of two': 36 },
      ...{ platform: 17, 'platform of two': 21, emergency_grant: 9, team: 8 },
      ...{ assigned_listed_kinds: 4, manager_preset: 4, support_grant: 2 },
    },
  );
  const ofTwo = cells.filter(({ secondPerson }) => secondPerson);
  assert.equal(new Set(ofTwo.map(({ permission }) => permission)).size, 59);
  // No permission is of no use to anybody.
  assert.equal(new Set(cells.map(({ permission }) => permission)).size, 253);
});

test('roles: nothing of the lists changes unseen [SR-P2-052]', () => {
  // The texts, the marks and who holds what, whatever order they are written in.
  const inOrder = (rows: unknown[][]): string[] =>
    rows.map((row) => JSON.stringify(row)).sort((one, other) => (one < other ? -1 : 1));
  const text = [
    ...inOrder(
      permissions.map(({ name, group, dataClass, grantable, agent, allows }) => [
        ...[name, group, dataClass, grantable, agent, allows],
      ]),
    ),
    ...inOrder(roles.map(({ code, side, name }) => [code, side, name])),
    ...inOrder(
      cells.map(({ role, permission, mark, secondPerson }) => [
        ...[role, permission, mark, secondPerson],
      ]),
    ),
  ].join('\n');
  assert.equal(
    createHash('sha256').update(text).digest('hex'),
    'f2eaf44a3e57b61602b1d6e6fcf1a4b0d3e5b5fe5c6848241a0da6424725f2fe',
  );
});

/** Who holds a permission, as `role mark`. */
const holdersOf = (name: string): string[] =>
  cells
    .filter(({ permission }) => permission === name)
    .map(({ role, mark, secondPerson }) => `${role} ${mark}${secondPerson ? ' of two' : ''}`);

test('roles: every role of a firm reads its manuals, and two roles remove a file [D73, FR-P2-021]', () => {
  assert.deepEqual(holdersOf('playbook.view'), [
    ...['biller firm', 'payment_poster firm', 'coder firm', 'quality_auditor firm'],
    ...['client_account_manager firm', 'team_lead firm', 'manager firm'],
    ...['firm_administrator firm', 'compliance_reviewer firm'],
  ]);
  assert.deepEqual(holdersOf('file.remove'), ['team_lead assigned', 'manager assigned']);
  assert.deepEqual(holdersOf('user.role.assign'), ['firm_administrator firm of two']);
});

test('permissions: those that one administrator gives to nobody are the list of the requirements [FR-P2-128, SR-P2-052, LD-226]', () => {
  // Counted in the note of the requirements under its table of two people.
  const names = permissions.filter(({ secondPerson }) => secondPerson).map(({ name }) => name);
  assert.equal(secondPersonPermissions.length, 66);
  assert.deepEqual([...names].sort(), secondPersonPermissions);
  assert.equal(
    createHash('sha256').update(secondPersonPermissions.join('\n')).digest('hex'),
    'c84deb9013753c384ad58fe418e77a900c84c8ac04a9ab49beeb96b4a4c46c7d',
  );
  // No operator is among them, whose rules of two people are their own; and every one of the
  // matrix that a role of a firm holds with a second person is.
  assert.ok(
    permissions.every(({ group, secondPerson }) => !(group === 'operator' && secondPerson)),
  );
  const sideOf = new Map(roles.map(({ code, side }) => [code, side]));
  const ofTwo = new Set(
    cells
      .filter(({ role, secondPerson }) => secondPerson && sideOf.get(role) !== 'operator')
      .map(({ permission }) => permission),
  );
  assert.equal(ofTwo.size, 39);
  assert.deepEqual(
    [...ofTwo].filter((name) => !secondPersonPermissions.includes(name)),
    [],
  );
});

test('roles: a list that does not hold together is refused, with every problem [FR-P2-020, FR-P2-021]', () => {
  assert.equal(accessList(access), access);
  const refused = (given: Partial<Access>, ...problems: string[]): void => {
    assert.throws(
      () => accessList({ ...access, ...given }),
      (error: unknown) => {
        assert.ok(error instanceof AccessRefused, String(error));
        assert.deepEqual(error.problems, problems);
        return true;
      },
    );
  };
  const taken = (given: Partial<Access>): void => {
    assert.doesNotThrow(() => accessList({ ...access, ...given }));
  };
  const first = permissions.find(({ name }) => name === 'self.account.manage');
  assert.ok(first);
  const sample = 'sample.note.read';
  const permission = (more: object, name = sample): Partial<Access> => ({
    permissions: [...permissions, { ...first, ...more, name }],
  });
  taken(permission({}));
  refused(permission({}, first.name), `permission ${first.name}: it is on the list twice`);
  const form = 'its name is not of small letters and underscores in parts, at most 80';
  const long = `a.${'b'.repeat(78)}`;
  taken(permission({}, long));
  for (const name of ['sample', 'Sample.read', 'sample.re-read', 'sample._read', `${long}b`]) {
    refused(permission({}, name), `permission ${name}: ${form}`);
  }
  const ofSample = (text: string): string => `permission ${sample}: ${text}`;
  refused(permission({ group: 'other' }), ofSample('its group is not on the list'));
  refused(
    permission({ grantable: 'maybe' }),
    ofSample('its grantable is not yes, role_only or no'),
  );
  for (const dataClass of ['', 'C3, C4, C5 ']) {
    refused(permission({ dataClass }), ofSample('its class is not of 1 to 10 characters'));
  }
  taken(permission({ allows: 'a'.repeat(600) }));
  // One that a role of a firm holds with a second person says so itself; an operator's does not.
  const ofTwo = (role: string, secondPerson: boolean): Partial<Access> => ({
    ...permission({ secondPerson }),
    cells: [...cells, { role, permission: sample, mark: 'own', secondPerson: true }],
  });
  taken(ofTwo('biller', true));
  taken(ofTwo('support', false));
  refused(
    ofTwo('biller', false),
    `cell biller ${sample}: it asks for a second person, and its permission is not on that list`,
  );
  for (const allows of ['', 'a'.repeat(601)]) {
    refused(permission({ allows }), ofSample('what it allows is not of 1 to 600 characters'));
  }

  const [biller, ...others] = roles;
  assert.ok(biller);
  const cellsOfOthers = cells.filter(({ role }) => role !== 'biller');
  const noBiller = 'role biller: it is not on the list, of the side firm';
  refused({ roles: others, cells: cellsOfOthers }, noBiller);
  refused({ roles: [...others, { ...biller, side: 'client' }], cells: cellsOfOthers }, noBiller);
  refused({ roles: [...roles, biller] }, 'role biller: it is on the list twice');
  refused(
    { roles: [...roles, { code: 'helper', side: 'firm', name: 'Helper' }] },
    'role helper: it is none of the fourteen',
  );

  const cell = (role: string, mark: string, grantable = 'no', name = sample): Partial<Access> => ({
    ...permission({ grantable }),
    cells: [...cells, { role, permission: name, mark: mark as ScopeMark, secondPerson: false }],
  });
  taken(cell('biller', 'team', 'yes'));
  refused(cell('helper', 'own'), `cell helper ${sample}: there is no such role`);
  refused(cell('biller', 'own', 'no', 'a.b'), 'cell biller a.b: there is no such permission');
  refused(
    cell('biller', 'team', 'no', first.name),
    `cell biller ${first.name}: it is on the list twice`,
  );
  /** The marks that a role of each side may not hold. */
  const kept: Record<string, [string, string[]]> = {
    biller: ['firm', ['platform', 'support_grant', 'manager_preset', 'all', '']],
    client_user: [
      'client',
      ['team', 'assigned_listed_kinds', 'firm', 'platform', 'support_grant', 'emergency_grant'],
    ],
    support: [
      'operator',
      ['team', 'assigned', 'assigned_listed_kinds', 'firm', 'emergency_grant', 'manager_preset'],
    ],
  };
  for (const [role, [side, marks]] of Object.entries(kept)) {
    for (const mark of marks) {
      refused(
        cell(role, mark),
        `cell ${role} ${sample}: a role of the side ${side} does not hold the mark ${mark}`,
      );
    }
  }
  const neverGiven = 'a permission of an operator role is never given by a firm';
  for (const grantable of ['yes', 'role_only']) {
    refused(cell('support', 'own', grantable), `cell support ${sample}: ${neverGiven}`);
  }
  taken(cell('client_user', 'own', 'role_only'));
  refused(
    cell('client_user', 'own', 'yes'),
    `cell client_user ${sample}: a permission of the client role is given only through the role`,
  );
  // Everything that is wrong at once, in order.
  const wrong: RoleCell = {
    ...{ role: 'support', permission: 'user.invite', mark: 'firm', secondPerson: false },
  };
  refused(
    { cells: [...cells, wrong], permissions: [...permissions, { ...first, name: 'sample' }] },
    `cell support user.invite: ${neverGiven}`,
    'cell support user.invite: a role of the side operator does not hold the mark firm',
    `permission sample: ${form}`,
  );
});
