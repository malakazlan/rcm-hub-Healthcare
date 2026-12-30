import { grantables, permissionGroups, permissions, type Permission } from './permissions.ts';

export type RoleSide = 'firm' | 'client' | 'operator';

/** The marks that a role of each side may hold a permission with. */
const marksOf = Object.freeze({
  firm: ['own', 'team', 'assigned', 'assigned_listed_kinds', 'firm', 'emergency_grant'],
  client: ['own', 'assigned', 'manager_preset'],
  operator: ['own', 'platform', 'support_grant'],
} as const satisfies Record<RoleSide, readonly string[]>);
/** How far a permission reaches for who holds the role. */
export type ScopeMark = (typeof marksOf)[RoleSide][number];

export interface Role {
  code: string;
  side: RoleSide;
  name: string;
}

/** That a role holds a permission: one filled cell of the matrix. */
export interface RoleCell {
  role: string;
  permission: string;
  mark: ScopeMark;
  /** A second person must confirm. */
  secondPerson: boolean;
}

/** The permissions, the roles and what each role holds. */
export interface Access {
  permissions: readonly Readonly<Permission>[];
  roles: readonly Readonly<Role>[];
  cells: readonly Readonly<RoleCell>[];
}

/** The fourteen roles that no firm changes (FR-P2-021). */
const roles: readonly Readonly<Role>[] = Object.freeze([
  { code: 'biller', side: 'firm', name: 'Biller' },
  { code: 'payment_poster', side: 'firm', name: 'Payment poster' },
  { code: 'coder', side: 'firm', name: 'Coder' },
  { code: 'quality_auditor', side: 'firm', name: 'Quality auditor' },
  { code: 'client_account_manager', side: 'firm', name: 'Client account manager' },
  { code: 'team_lead', side: 'firm', name: 'Team lead' },
  { code: 'manager', side: 'firm', name: 'Manager' },
  { code: 'firm_administrator', side: 'firm', name: 'Firm administrator' },
  { code: 'compliance_reviewer', side: 'firm', name: 'Compliance reviewer' },
  { code: 'client_user', side: 'client', name: 'Client user' },
  { code: 'platform_administrator', side: 'operator', name: 'Platform administrator' },
  { code: 'support', side: 'operator', name: 'Support' },
  { code: 'outside_reviewer', side: 'operator', name: 'Outside reviewer' },
  { code: 'data_host_responder', side: 'operator', name: 'Data-host responder' },
]);

const held = (
  role: string,
  mark: ScopeMark,
  people: 'one' | 'two',
  names: readonly string[],
): Readonly<RoleCell>[] =>
  names.map((permission) => ({ role, permission, mark, secondPerson: people === 'two' }));

/** What each role holds, with its marks: the matrix of the requirements, column by column. */
const cells: readonly Readonly<RoleCell>[] = Object.freeze([
  ...held('biller', 'own', 'one', [
    'self.account.manage',
    'role.view.own',
    'audit.view.own',
    'notification.preferences.manage',
    'incident.report',
    'agent.use',
    'report.view.own',
  ]),
  ...held('biller', 'team', 'one', ['view.share']),
  ...held('biller', 'assigned', 'one', [
    'practice.view',
    'queue.view',
    'queue.submit',
    'queue.withdraw',
    'approval.first',
    'release.approved',
    'file.upload',
    'file.view',
    'file.classify.confirm',
    'import.run',
    'import.mapping.manage',
    'export.notes',
    'clearinghouse.request',
    'clearinghouse.request.prepare',
    'claim.view',
    'claim.list.names',
    'claim.work',
    'claim.resolve.direct',
    'claim.resolve.request',
    'claim.match.confirm',
    'claim.family.edit',
    'denial.work',
    'denial.path.override',
    'denial.draft.create',
    'denial.draft.edit',
    'denial.decision.record',
    'denial.recipient.propose',
    'underpayment.work',
    'followup.work',
    'followup.contact.record',
    'rejection.work',
    'rejection.close.request',
    'status.request',
    'coverage.work',
    'coverage.answer.open',
    'coverage.patient.confirm',
    'authorization.work',
    'authorization.answer.record',
    'authorization.answer.confirm',
    'authorization.link.confirm',
    'packet.build',
    'packet.page.decide',
    'packet.request.record',
    'packet.consent.record',
    'statement.view',
    'client.request.view',
    'client.request.prepare',
    'client.answer.record',
    'statement.prepare',
    'playbook.flag.raise',
    'playbook.stated_date.record',
  ]),
  ...held('biller', 'assigned', 'two', [
    'authorization.determination.record',
    'packet.protected.mark',
  ]),
  ...held('biller', 'firm', 'one', ['playbook.view']),
  ...held('biller', 'emergency_grant', 'one', ['emergency.access.use']),

  ...held('payment_poster', 'own', 'one', [
    'self.account.manage',
    'role.view.own',
    'audit.view.own',
    'notification.preferences.manage',
    'incident.report',
    'agent.use',
    'report.view.own',
  ]),
  ...held('payment_poster', 'team', 'one', ['view.share']),
  ...held('payment_poster', 'assigned', 'one', [
    'practice.view',
    'queue.view',
    'queue.submit',
    'queue.withdraw',
    'release.approved',
    'file.upload',
    'file.view',
    'file.classify.confirm',
    'import.run',
    'import.mapping.manage',
    'import.match.confirm',
    'export.adjustments',
    'claim.view',
    'claim.list.names',
    'claim.work',
    'claim.match.confirm',
    'claim.family.edit',
    'credit.work',
    'statement.view',
    'statement.upload',
    'statement.sort',
    'statement.read.start',
    'statement.correct',
    'statement.confirm',
    'statement.confirm.second',
    'statement.codetable.manage',
    'statement.posting.export',
    'statement.posted.mark',
    'client.request.view',
    'client.request.prepare',
    'client.answer.record',
    'playbook.flag.raise',
  ]),
  ...held('payment_poster', 'firm', 'one', ['playbook.view']),
  ...held('payment_poster', 'emergency_grant', 'one', ['emergency.access.use']),

  ...held('coder', 'own', 'one', [
    'self.account.manage',
    'role.view.own',
    'audit.view.own',
    'notification.preferences.manage',
    'incident.report',
    'agent.use',
    'report.view.own',
  ]),
  ...held('coder', 'assigned', 'one', [
    'practice.view',
    'file.view',
    'claim.view',
    'claim.list.names',
    'claim.work',
    'denial.work',
    'denial.coder.decide',
    'denial.signoff.clinical',
    'client.request.view',
    'playbook.flag.raise',
  ]),
  ...held('coder', 'firm', 'one', ['playbook.view']),
  ...held('coder', 'emergency_grant', 'one', ['emergency.access.use']),

  ...held('quality_auditor', 'own', 'one', [
    'self.account.manage',
    'role.view.own',
    'audit.view.own',
    'notification.preferences.manage',
    'incident.report',
    'agent.use',
    'report.view.own',
  ]),
  ...held('quality_auditor', 'assigned', 'one', [
    'practice.view',
    'queue.view',
    'file.view',
    'claim.view',
    'quality.sample.draw',
    'quality.score',
  ]),
  ...held('quality_auditor', 'firm', 'one', ['playbook.view']),
  ...held('quality_auditor', 'emergency_grant', 'one', ['emergency.access.use']),

  ...held('client_account_manager', 'own', 'one', [
    'self.account.manage',
    'role.view.own',
    'audit.view.own',
    'notification.preferences.manage',
    'incident.report',
    'agent.use',
    'report.view.own',
  ]),
  ...held('client_account_manager', 'assigned', 'one', [
    'practice.view',
    'claim.view',
    'underpayment.work',
    'underpayment.pattern.raise',
    'feeschedule.view',
    'feeschedule.manage',
    'coverage.work',
    'coverage.list.approve',
    'authorization.work',
    'deposit.record',
    'report.view.practice',
    'report.definition.manage',
    'report.commentary.edit',
    'report.client.approve',
    'client.request.view',
    'client.request.prepare',
    'client.answer.record',
    'client.message.approve',
    'client.view.manage',
    'client.authority.record',
    'statement.prepare',
    'statement.signature.check',
  ]),
  ...held('client_account_manager', 'assigned_listed_kinds', 'one', [
    'queue.view',
    'queue.submit',
    'queue.withdraw',
    'release.approved',
  ]),
  ...held('client_account_manager', 'firm', 'one', ['playbook.view']),
  ...held('client_account_manager', 'emergency_grant', 'one', ['emergency.access.use']),

  ...held('team_lead', 'own', 'one', [
    'self.account.manage',
    'role.view.own',
    'audit.view.own',
    'notification.preferences.manage',
    'incident.report',
    'agent.use',
    'report.view.own',
  ]),
  ...held('team_lead', 'team', 'one', [
    'audit.view.team',
    'view.share',
    'followup.oversight.view',
    'report.view.team',
    'quality.item.close',
  ]),
  ...held('team_lead', 'assigned', 'one', [
    'practice.view',
    'queue.view',
    'queue.submit',
    'queue.withdraw',
    'approval.first',
    'approval.second',
    'approval.delegate',
    'release.approved',
    'file.upload',
    'file.view',
    'file.classify.confirm',
    'file.download',
    'file.remove',
    'agent.standing.manage',
    'import.run',
    'import.mapping.manage',
    'import.match.confirm',
    'import.outofbalance.accept',
    'import.conflict.decide',
    'import.closure.confirm',
    'import.work_in_progress.run',
    'export.notes',
    'export.adjustments',
    'clearinghouse.request',
    'clearinghouse.request.prepare',
    'claim.view',
    'claim.list.names',
    'claim.work',
    'claim.hold',
    'claim.assign.bulk',
    'claim.resolve.direct',
    'claim.resolve.request',
    'claim.match.confirm',
    'claim.family.edit',
    'credit.work',
    'credit.confirm',
    'denial.work',
    'denial.path.override',
    'denial.draft.create',
    'denial.draft.edit',
    'denial.decision.record',
    'denial.recipient.propose',
    'denial.recipient.confirm',
    'underpayment.work',
    'underpayment.pattern.raise',
    'feeschedule.view',
    'feeschedule.confirm',
    'followup.work',
    'followup.contact.record',
    'followup.group.assign',
    'rejection.work',
    'rejection.close.request',
    'status.request',
    'coverage.work',
    'coverage.list.confirm',
    'coverage.answer.open',
    'coverage.patient.confirm',
    'authorization.work',
    'authorization.determination.confirm',
    'authorization.answer.record',
    'authorization.answer.confirm',
    'authorization.link.confirm',
    'packet.build',
    'packet.page.decide',
    'packet.whole_document.include',
    'packet.request.record',
    'packet.consent.record',
    'statement.view',
    'statement.upload',
    'statement.sort',
    'statement.assign',
    'statement.read.start',
    'statement.correct',
    'statement.confirm',
    'statement.confirm.second',
    'statement.accept.unbalanced',
    'statement.codetable.manage',
    'statement.codetable.confirm',
    'statement.posting.export',
    'statement.posted.mark',
    'deposit.link',
    'client.request.view',
    'client.request.prepare',
    'client.answer.record',
    'statement.prepare',
    'statement.signature.check',
    'playbook.flag.raise',
    'playbook.stated_date.record',
    'playbook.stated_date.confirm',
  ]),
  ...held('team_lead', 'assigned', 'two', [
    'file.held.release',
    'import.reverse',
    'classification.override.manage',
    'underpayment.accept',
    'authorization.determination.record',
    'packet.protected.include',
    'packet.protected.mark',
  ]),
  ...held('team_lead', 'firm', 'one', [
    'followup.cadence.manage',
    'playbook.view',
    'playbook.policy.manage',
  ]),
  ...held('team_lead', 'firm', 'two', [
    'packet.outline.manage',
    'playbook.insurer.manage',
    'playbook.directory.manage',
    'playbook.rule.propose',
    'playbook.rule.manage',
  ]),
  ...held('team_lead', 'emergency_grant', 'one', ['emergency.access.use']),

  ...held('manager', 'own', 'one', [
    'self.account.manage',
    'role.view.own',
    'audit.view.own',
    'notification.preferences.manage',
    'incident.report',
    'agent.use',
    'report.view.own',
  ]),
  ...held('manager', 'team', 'one', ['view.share']),
  ...held('manager', 'assigned', 'one', [
    'practice.view',
    'audit.view.team',
    'queue.view',
    'queue.submit',
    'queue.withdraw',
    'approval.first',
    'approval.second',
    'approval.delegate',
    'release.approved',
    'export.bulk',
    'file.upload',
    'file.view',
    'file.classify.confirm',
    'file.download',
    'file.remove',
    'agent.standing.manage',
    'connection.profile.manage',
    'import.run',
    'import.mapping.manage',
    'import.match.confirm',
    'import.outofbalance.accept',
    'import.conflict.decide',
    'import.closure.confirm',
    'import.work_in_progress.run',
    'export.notes',
    'export.adjustments',
    'clearinghouse.request',
    'clearinghouse.request.prepare',
    'claim.view',
    'claim.list.names',
    'claim.work',
    'claim.hold',
    'claim.assign.bulk',
    'claim.resolve.direct',
    'claim.resolve.request',
    'claim.match.confirm',
    'claim.family.edit',
    'credit.work',
    'credit.confirm',
    'denial.work',
    'denial.path.override',
    'denial.draft.create',
    'denial.draft.edit',
    'denial.decision.record',
    'denial.recipient.propose',
    'denial.recipient.confirm',
    'underpayment.work',
    'underpayment.pattern.raise',
    'feeschedule.view',
    'feeschedule.manage',
    'feeschedule.confirm',
    'followup.work',
    'followup.contact.record',
    'followup.group.assign',
    'followup.oversight.view',
    'rejection.work',
    'rejection.close.request',
    'status.request',
    'coverage.work',
    'coverage.list.confirm',
    'coverage.answer.open',
    'coverage.patient.confirm',
    'coverage.list.approve',
    'authorization.work',
    'authorization.determination.confirm',
    'authorization.answer.record',
    'authorization.answer.confirm',
    'authorization.link.confirm',
    'packet.build',
    'packet.page.decide',
    'packet.whole_document.include',
    'packet.protected.confirm',
    'packet.request.record',
    'packet.consent.record',
    'statement.view',
    'statement.upload',
    'statement.sort',
    'statement.assign',
    'statement.read.start',
    'statement.correct',
    'statement.confirm',
    'statement.confirm.second',
    'statement.accept.unbalanced',
    'statement.codetable.manage',
    'statement.codetable.confirm',
    'statement.posting.export',
    'statement.posted.mark',
    'deposit.link',
    'report.view.team',
    'report.view.firm',
    'report.view.practice',
    'report.definition.manage',
    'report.month.close',
    'report.month.reopen',
    'report.commentary.edit',
    'report.client.approve',
    'quality.item.close',
    'client.request.view',
    'client.request.prepare',
    'client.answer.record',
    'client.message.approve',
    'client.view.manage',
    'client.authority.record',
    'client.authority.confirm',
    'statement.prepare',
    'statement.signature.check',
    'playbook.flag.raise',
    'playbook.stated_date.record',
    'playbook.stated_date.confirm',
  ]),
  ...held('manager', 'assigned', 'two', [
    'approval.standing_rule.manage',
    'file.held.release',
    'file.delete.permanent',
    'file.hold.manage',
    'file.received.open',
    'import.reverse',
    'underpayment.accept',
    'status.rules.manage',
    'coverage.rules.manage',
    'authorization.determination.record',
    'packet.protected.include',
    'packet.protected.mark',
  ]),
  ...held('manager', 'firm', 'one', [
    'firm.calendar.manage',
    'firm.settings.view',
    'usage.view',
    'billing.view',
    'billing.dispute',
    'billing.ceiling.manage',
    'queue.rules.manage',
    'followup.cadence.manage',
    'authorization.settings.manage',
    'quality.scorecard.manage',
    'quality.sampling.manage',
    'playbook.view',
    'playbook.rule.confirm',
    'playbook.policy.manage',
  ]),
  ...held('manager', 'firm', 'two', [
    'approval.rules.manage',
    'agent.preferences.manage',
    'import.rules.manage',
    'classification.override.manage',
    'denial.rules.manage',
    'letter.template.manage',
    'underpayment.settings.manage',
    'packet.outline.manage',
    'form.template.manage',
    'statement.rules.manage',
    'playbook.insurer.manage',
    'playbook.directory.manage',
    'playbook.rule.propose',
    'playbook.rule.manage',
    'playbook.insurer.merge',
  ]),
  ...held('manager', 'emergency_grant', 'one', ['emergency.access.use']),

  ...held('firm_administrator', 'own', 'one', [
    'self.account.manage',
    'role.view.own',
    'audit.view.own',
    'notification.preferences.manage',
    'incident.report',
    'agent.use',
  ]),
  ...held('firm_administrator', 'firm', 'one', [
    'user.list.view',
    'user.list.export',
    'user.invite',
    'user.suspend',
    'user.reenable',
    'user.deactivate',
    'user.compromise.report',
    'user.factor.reset',
    'user.session.end',
    'firm.signin.manage',
    'practice.view',
    'practice.assign',
    'client.org.manage',
    'team.manage',
    'role.custom.manage',
    'audit.view',
    'audit.export',
    'notification.delivery.view',
    'firm.settings.manage',
    'firm.profile.manage',
    'firm.settings.approve',
    'firm.calendar.manage',
    'firm.settings.view',
    'access.review.record',
    'support.grant.approve',
    'support.grant.end',
    'usage.view',
    'billing.view',
    'billing.dispute',
    'billing.ceiling.manage',
    'billing.contact.manage',
    'coverage.offshore.record',
    'playbook.view',
  ]),
  ...held('firm_administrator', 'firm', 'two', [
    'user.factor.reset.confirm',
    'firm.sso.manage',
    'user.role.assign',
    'practice.manage',
    'firm.location.manage',
    'departure.manage',
    'audit.alert.close',
    'audit.alertrules.manage',
    'approval.rules.manage',
    'approval.small_firm.record',
    'file.retention.manage',
    'file.hold.manage',
    'emergency.access.grant',
    'connection.credentials.manage',
  ]),
  ...held('firm_administrator', 'emergency_grant', 'one', ['emergency.access.use']),

  ...held('compliance_reviewer', 'own', 'one', [
    'self.account.manage',
    'role.view.own',
    'audit.view.own',
    'notification.preferences.manage',
    'incident.report',
    'agent.use',
  ]),
  ...held('compliance_reviewer', 'assigned', 'one', [
    'practice.view',
    'file.view',
    'incident.manage',
    'agent.history.review',
    'claim.view',
    'client.request.view',
  ]),
  ...held('compliance_reviewer', 'assigned', 'two', ['file.received.open']),
  ...held('compliance_reviewer', 'firm', 'one', [
    'user.list.view',
    'audit.view',
    'audit.export',
    'audit.view.restricted',
    'audit.verify',
    'audit.review.record',
    'firm.settings.view',
    'access.review.record',
    'playbook.view',
  ]),
  ...held('compliance_reviewer', 'firm', 'two', ['audit.alert.close', 'file.hold.manage']),
  ...held('compliance_reviewer', 'emergency_grant', 'one', ['emergency.access.use']),

  ...held('client_user', 'own', 'one', [
    'self.account.manage',
    'role.view.own',
    'audit.view.own',
    'notification.preferences.manage',
    'incident.report',
  ]),
  ...held('client_user', 'assigned', 'one', [
    'portal.view',
    'portal.file.view',
    'portal.file.upload',
    'portal.file.download',
    'portal.request.answer',
    'portal.thread.start',
  ]),
  ...held('client_user', 'manager_preset', 'one', [
    'portal.report.view',
    'portal.decision.give',
    'portal.users.confirm',
    'portal.export.request',
  ]),

  ...held('platform_administrator', 'own', 'one', ['self.account.manage', 'role.view.own']),
  ...held('platform_administrator', 'platform', 'one', [
    'operator.staff.deactivate',
    'operator.notice.publish',
    'audit.platform.view',
    'op.client.access.end',
    'op.breakglass.approve',
    'op.agreement.manage',
    'op.incident.manage',
    'op.evidence.manage',
    'op.notification.catalogue.manage',
    'op.runbook.run',
    'op.subscription.confirm',
    'op.invoice.issue',
    'op.credit.confirm',
  ]),
  ...held('platform_administrator', 'platform', 'two', [
    'operator.staff.invite',
    'operator.firm.delete',
    'audit.retention.remove',
    'op.client.access.restore',
    'op.firm.create',
    'op.firm.suspend',
    'op.plan.manage',
    'op.emergency.issue',
    'op.breakglass.request',
    'op.switch.manage',
    'op.rules.manage',
    'op.connection.hosts.manage',
    'op.announce',
    'op.extract.deliver',
    'op.firm.restore',
    'op.privileged.manage',
    'op.practice.export',
    'op.meter.manage',
    'op.subscription.manage',
    'op.credit.request',
  ]),

  ...held('support', 'own', 'one', ['self.account.manage', 'role.view.own']),
  ...held('support', 'platform', 'one', ['op.support.request']),
  ...held('support', 'support_grant', 'one', ['support.access.use']),

  ...held('outside_reviewer', 'own', 'one', ['self.account.manage', 'role.view.own']),
  ...held('outside_reviewer', 'platform', 'one', [
    'audit.platform.view',
    'op.breakglass.review',
    'op.recording.manage',
  ]),

  ...held('data_host_responder', 'own', 'one', ['self.account.manage', 'role.view.own']),
  ...held('data_host_responder', 'platform', 'two', ['op.breakglass.request']),
  ...held('data_host_responder', 'support_grant', 'one', ['support.access.use']),
]);

/** The lists do not hold together. Every problem is one line, which names its entry. */
export class AccessRefused extends Error {
  readonly problems: string[];

  constructor(problems: string[]) {
    super(['permissions and roles refused:', ...problems].join('\n  '));
    this.problems = problems;
  }
}

const mostName = 80;
const mostAllows = 600;
const mostClass = 10;
/** The form that `identity.permission_key` and the scope of a request both take. */
const namePattern = /^[a-z][a-z_]*(?:\.[a-z][a-z_]*)+$/;

const twice = (names: readonly string[]): string[] => [
  ...new Set(names.filter((name, index) => names.indexOf(name) !== index)),
];

function permissionProblems({ name, group, dataClass, grantable, allows }: Permission): string[] {
  return [
    ...(namePattern.test(name) && name.length <= mostName
      ? []
      : ['its name is not of small letters and underscores in parts, at most 80']),
    ...(permissionGroups.includes(group) ? [] : ['its group is not on the list']),
    ...(grantables.includes(grantable) ? [] : ['its grantable is not yes, role_only or no']),
    ...(dataClass !== '' && dataClass.length <= mostClass
      ? []
      : ['its class is not of 1 to 10 characters']),
    ...(allows !== '' && allows.length <= mostAllows
      ? []
      : ['what it allows is not of 1 to 600 characters']),
  ];
}

/** What is wrong with the roles themselves: they are the fourteen, each of its side. */
function roleProblems(given: readonly Readonly<Role>[]): string[] {
  return [
    ...roles
      .filter(({ code, side }) => !given.some((role) => role.code === code && role.side === side))
      .map(({ code, side }) => `role ${code}: it is not on the list, of the side ${side}`),
    ...given
      .filter(({ code }) => !roles.some((role) => role.code === code))
      .map(({ code }) => `role ${code}: it is none of the fourteen`),
  ];
}

function cellProblems(
  { role: code, permission: name, mark, secondPerson }: RoleCell,
  roleOf: ReadonlyMap<string, Role>,
  permissionOf: ReadonlyMap<string, Permission>,
): string[] {
  const [role, permission] = [roleOf.get(code), permissionOf.get(name)];
  if (role === undefined) return ['there is no such role'];
  if (permission === undefined) return ['there is no such permission'];
  const { side } = role;
  return [
    ...((marksOf[side] as readonly string[]).includes(mark)
      ? []
      : [`a role of the side ${side} does not hold the mark ${mark}`]),
    // A firm gives neither what is the operator's nor, but by the role itself, a client's.
    ...(side === 'operator' && permission.grantable !== 'no'
      ? ['a permission of an operator role is never given by a firm']
      : []),
    ...(side === 'client' && permission.grantable === 'yes'
      ? ['a permission of the client role is given only through the role']
      : []),
    // The rules of two people of the operator are its own (P6), and no firm gives its roles.
    ...(side !== 'operator' && secondPerson && !permission.secondPerson
      ? ['it asks for a second person, and its permission is not on that list']
      : []),
  ];
}

/** Gives the lists as they are, or throws `AccessRefused` with every problem. */
export function accessList(given: Access): Access {
  const roleOf = new Map(given.roles.map((role) => [role.code, role]));
  const permissionOf = new Map(given.permissions.map((one) => [one.name, one]));
  const cellName = ({ role, permission }: RoleCell): string => `cell ${role} ${permission}`;
  const problems = [
    ...given.permissions.flatMap((one) =>
      permissionProblems(one).map((text) => `permission ${one.name}: ${text}`),
    ),
    ...roleProblems(given.roles),
    ...given.cells.flatMap((cell) =>
      cellProblems(cell, roleOf, permissionOf).map((text) => `${cellName(cell)}: ${text}`),
    ),
    ...twice([
      ...given.permissions.map(({ name }) => `permission ${name}`),
      ...given.roles.map(({ code }) => `role ${code}`),
      ...given.cells.map(cellName),
    ]).map((name) => `${name}: it is on the list twice`),
  ];
  if (problems.length > 0) throw new AccessRefused(problems.sort());
  return given;
}

/** The lists of the product. One that does not hold together stops whatever reads them. */
export const access: Access = accessList({ permissions, roles, cells });
