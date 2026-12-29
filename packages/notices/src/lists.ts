/** The closed lists of which a kind of notice is made. A word that is not here does not exist. */

export const channels = ['in_app', 'email'] as const;
export type Channel = (typeof channels)[number];

export const classes = ['security', 'urgent', 'ordinary'] as const;
export type NoticeClass = (typeof classes)[number];

export const chains = [
  'CH-1',
  'CH-2',
  'CH-3',
  'CH-4',
  'CH-5',
  'CH-6',
  'CH-7',
  'CH-8',
  'CH-9',
  'CH-10',
] as const;
export type Chain = (typeof chains)[number];

/** A user can sign in. An outsider is known by an address on file and may have no account. */
export type Reader = 'user' | 'outsider';

/** Who is told, by what they are to the event, each with the wording they are given. */
export const recipients = {
  // Of the firm, by role.
  firm_administrators: 'user',
  /** Without the one who did it. */
  other_firm_administrators: 'user',
  compliance_reviewers: 'user',
  /** The Managers assigned to the practice. */
  managers: 'user',
  /** Every Manager of the firm. */
  firm_managers: 'user',
  lead: 'user',
  account_managers: 'user',
  firm_users: 'user',
  /** The firms that an announcement is for. */
  chosen_firms: 'user',

  // Of the firm, by their part in the event.
  user: 'user',
  /** At both addresses. */
  user_old_and_new_address: 'user',
  suspended_administrator: 'user',
  uploader: 'user',
  owner: 'user',
  rule_owner: 'user',
  preparer: 'user',
  poster: 'user',
  /** Who asked for it, raised it or sent it. */
  requester: 'user',
  activity_reviewer: 'user',
  approval_giver: 'user',

  // Of the firm, by what they may do about it.
  those_who_can_approve: 'user',
  those_who_can_act: 'user',
  those_who_can_confirm: 'user',
  those_who_may_look: 'user',
  those_who_can_release: 'user',

  // Of the practice, by their account.
  client_user: 'user',
  client_users: 'user',
  practice_managers: 'user',

  // Of the operator.
  platform_administrators: 'user',
  /** At the addresses held before the operator was recovered. */
  platform_administrators_former_address: 'user',
  other_platform_administrators: 'user',
  outside_reviewer: 'user',
  security_official: 'user',

  // Known by an address on file.
  requester_or_invited: 'outsider',
  owner_contacts: 'outsider',
  /** The contact that changed, at the old and the new details. */
  changed_owner_contact: 'outsider',
  other_owner_contact: 'outsider',
  security_contact: 'outsider',
  compliance_contact: 'outsider',
  every_contact: 'outsider',
  billing_contact: 'outsider',
  old_and_new_billing_contact: 'outsider',
  contact_of_record: 'outsider',
  old_and_new_contact_of_record: 'outsider',
  operator_owner: 'outsider',
} as const satisfies Record<string, Reader>;
export type RecipientCode = keyof typeof recipients;

/** In which case a recipient is told. One without a case always is. */
export const cases = [
  // From some moment on.
  'after_3_days',
  'after_14_days',
  'from_day_30',
  'from_day_91',
  'from_milestone_6',
  'overdue',
  'at_end',
  'at_the_act',
  'unconfirmed',
  // By what the event is about.
  'firm_scope',
  'platform_scope',
  'new_file',
  'stored_file',
  'shortened_period',
  'shipped_rule',
  'practice_request',
  'sent_by_person',
  'sent_by_rule',
  'to_the_practice',
  'from_the_practice',
] as const;
export type Case = (typeof cases)[number];

/** When a notice is sent. A number is the default of its interval. */
export const moments = [
  /** What the name of the kind says happens. */
  'at_event',
  'at_request',
  /** A measured value reaches its limit. */
  'at_limit',
  'at_fifth_user_invited',
  'at_end',
  'when_in_force',
  'on_due_date',
  /** At the steps of its chain. */
  'by_chain',

  '60_days_before',
  '30_days_before',
  '14_days_before',
  '7_days_before',
  '3_days_before',
  '3_working_days_before',
  '1_day_before',
  /** As the agreement or the rule at hand sets it. */
  'warning_time_before',
  'notice_period_before',
  'before_change_date',

  'within_set_time',
  'at_end_of_set_time',
  '2_hours_after',
  '4_hours_after',
  '1_day_after',
  '1_working_day_after',
  '2_working_days_after',
  '3_working_days_after',
  '2_days_after',
  '3_days_after',
  '5_days_after',
  '14_days_after',
  '25_days_after',
  '30_days_after',
  '90_days_after',

  'each_working_day',
  'each_week',
  'each_month',
  'each_90_days',
] as const;
export type Moment = (typeof moments)[number];
