import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Every function of the product, declared once, and the live database is compared with
 * it. A function that runs with its owner's rights reaches what its caller may not, and a
 * private one decides what those answer, so none exists that is not on this list, and
 * none changes without its line in `function-bodies.json` changing with it.
 */
export interface DeclaredFunction {
  /** With its schema, as `platform.scope_firm`. */
  name: string;
  /** The types of its arguments, as PostgreSQL prints them. */
  arguments: string[];
  owner: string;
  /** Whether it runs with its owner's rights and not with its caller's. */
  definer: boolean;
  /** The roles that may execute it, besides its owner. */
  execute: string[];
  /** A scope reader: a policy calls it, so it is stable and runs in the leader only. */
  reader?: true;
  /** The SHA-256 of its definition as PostgreSQL prints it. */
  body: string;
}

/** How PostgreSQL names a function: `platform.scope_has(text)`. */
export const functionId = ({
  name,
  arguments: types,
}: Pick<DeclaredFunction, 'name' | 'arguments'>): string => `${name}(${types.join(',')})`;

export const bodiesFile = resolve(import.meta.dirname, '../function-bodies.json');

const scope = 'rcm_owner_scope';
const runtime = ['rcm_application', 'rcm_emergency'];
/** The logins that run the steps of firms' jobs, and the one that hands steps out (record 014). */
const jobs = ['rcm_job_interactive', 'rcm_job_normal', 'rcm_job_bulk'];
const taker = 'rcm_queue';
const audit = 'rcm_owner_audit';
const queue = 'rcm_owner_queue';
const files = 'rcm_owner_files';
const sessions = 'rcm_owner_session';
const access = 'rcm_owner_access';
const notice = 'rcm_owner_notice';
const short = 'rcm_owner_short';
const opening = [
  ...['uuid', 'uuid', 'text', 'text', 'boolean', 'uuid[]', 'text[]', 'text[]'],
  ...['uuid', 'text'],
];

/** How the call that queues a step ends: its subject, when it is due and its priority. */
const ofAStep = ['text', 'uuid', 'timestamp with time zone', 'smallint'] as const;

const reader = (
  name: string,
  types: string[] = [],
  more: string[] = [],
): Omit<DeclaredFunction, 'body'> => ({
  name: `platform.${name}`,
  arguments: types,
  owner: scope,
  definer: true,
  execute: [...runtime, ...jobs, ...more],
  reader: true,
});
/** Called by the functions of its owner only. */
const inner = (name: string, ...types: string[]): Omit<DeclaredFunction, 'body'> => ({
  name: `platform.${name}`,
  arguments: types,
  owner: scope,
  definer: false,
  execute: [],
});

const declared: Omit<DeclaredFunction, 'body'>[] = [
  {
    name: 'platform.uuid7_floor',
    arguments: ['timestamp with time zone'],
    owner: 'rcm_owner_tables',
    definer: false,
    execute: [],
  },
  // The trigger that keeps the list of actions (record 005). It needs no right of its own.
  {
    name: 'platform.audit_action_kept',
    arguments: [],
    owner: 'rcm_owner_tables',
    definer: false,
    execute: [],
  },
  // Shipped tables (record 049): the triggers that keep a released version, the hash of what
  // is stored, and the release. The owner of tables runs them, and no role that logs in.
  ...(
    [
      ['operator_table_version_kept'],
      ['holiday_row_kept'],
      ['operator_table_version_hash', 'uuid'],
      ['operator_table_release', 'text', 'integer', 'uuid', 'text'],
    ] as const
  ).map(([name, ...types]) => ({
    name: `platform.${name}`,
    arguments: [...types],
    owner: 'rcm_owner_tables',
    definer: false,
    execute: [],
  })),
  // The triggers that keep what never changes of a job and of a step (record 014).
  ...[
    'job_kept',
    'job_opened',
    'job_practice_added',
    'job_practice_kept',
    'platform_job_kept',
    'step_kept',
  ].map((name) => ({
    name: `platform.${name}`,
    arguments: [],
    owner: 'rcm_owner_tables',
    definer: false,
    execute: [],
  })),
  // What a firm asks of them, with the rights of an owner that only reads them.
  {
    name: 'platform.answering_version',
    arguments: ['text', 'date', 'date'],
    owner: scope,
    definer: true,
    execute: runtime,
  },
  {
    name: 'platform.holiday_day',
    arguments: ['text', 'date[]', 'date'],
    owner: scope,
    definer: true,
    execute: runtime,
  },
  // The function of audit events reads who acts and where from these (LD 159), and the
  // functions of the queue who opens a job or queues a step, and for what (record 014). The
  // functions of files read whose file it is, and which documents its caller may see; those of
  // sessions whose they are, and that a person asks; those of access who gives and may; those of
  // notices who did what is told of, who reads it and which practices they hold.
  reader('scope_firm', [], [audit, queue, files, sessions, access, notice]),
  reader('scope_account', [], [audit, queue, files, sessions, access, notice]),
  // Which session the scope was opened with, if a person is there.
  reader('scope_session', [], [audit, queue, files, sessions, access]),
  reader('scope_kind', [], [audit, queue, files, sessions, access, notice]),
  reader('scope_origin', [], [audit, queue, sessions, access, notice]),
  reader('scope_all', [], [audit, queue, files, notice]),
  reader('scope_practices', [], [audit, queue, files, notice]),
  reader('scope_has', ['text'], [queue, files]),
  // The one to ask at a gate: how far a permission reaches, and not only that it is held.
  reader('scope_reaches', ['text', 'uuid'], [queue, files, access]),
  reader('scope_purpose'),
  reader('scope_is_of_staff', [], [files]),
  // Local dates (record 038): the two converters, which read no table, and the two that ask for
  // the firm of the scope.
  ...(
    [
      ['local_date', false, 'text', 'timestamp with time zone'],
      ['local_instant', false, 'text', 'date', 'time without time zone'],
      // By which a day of the firm is counted (ST-P1-020), too.
      ['firm_today', true],
      ['firm_midnight', true, 'date'],
    ] as const
  ).map(([name, definer, ...types]) => ({
    name: `platform.${name}`,
    arguments: [...types],
    owner: scope,
    definer,
    execute: [...runtime, ...jobs, ...(definer ? [access] : [])],
  })),
  inner('scope_time_zone'),
  inner('scope_checked'),
  inner('scope_list', 'text'),
  inner('scope_write', ...opening),
  // The staff opener: it takes the raw token of a session, and nothing that names a firm.
  {
    name: 'platform.scope_begin',
    arguments: ['text'],
    owner: scope,
    definer: true,
    execute: ['rcm_application'],
  },
  // What a person does with sessions (record 004), and who may ask the three.
  ...([['sessions_of_self'], ['session_end', 'uuid'], ['sessions_end_of', 'uuid']] as const).map(
    ([name, ...types]) => ({
      name: `platform.${name}`,
      arguments: [...types],
      owner: sessions,
      definer: true,
      execute: runtime,
    }),
  ),
  {
    name: 'platform.session_scope_checked',
    arguments: [],
    owner: sessions,
    definer: false,
    execute: [],
  },
  // The only writers of who may see which practice (record 003), and what each asks first.
  ...(
    [
      ['practice_assign', 'uuid', 'uuid'],
      ['practices_assign_all', 'uuid'],
      ['practice_unassign', 'uuid', 'uuid'],
      ['practices_unassign_all', 'uuid'],
    ] as const
  ).map(([name, ...types]) => ({
    name: `platform.${name}`,
    arguments: [...types],
    owner: access,
    definer: true,
    execute: ['rcm_application'],
  })),
  // And the only writers of who holds which role, with what both ask and the row they hold.
  ...(['role_give', 'role_end'] as const).map((name) => ({
    name: `platform.${name}`,
    arguments: ['uuid', 'text'],
    owner: access,
    definer: true,
    execute: ['rcm_application'],
  })),
  {
    name: 'platform.role_change_checked',
    arguments: ['uuid', 'text'],
    owner: access,
    definer: false,
    execute: [],
  },
  {
    name: 'platform.role_holder_held',
    arguments: ['uuid'],
    owner: access,
    definer: false,
    execute: [],
  },
  // And the only writers of whom a firm invites, with what the three of a person ask first. The one
  // of a sending is for the sender, which is not there yet: for nobody.
  ...(
    [
      ['invitation_make', ['rcm_application'], 'text', 'text'],
      ['invitation_again', ['rcm_application'], 'uuid'],
      ['invitation_revoke', ['rcm_application'], 'uuid'],
      ['invitation_sending', [], 'uuid', 'bytea', 'text'],
    ] as const
  ).map(([name, execute, ...types]) => ({
    name: `platform.${name}`,
    arguments: [...types],
    owner: access,
    definer: true,
    execute: [...execute],
  })),
  {
    name: 'platform.invitation_change_checked',
    arguments: [],
    owner: access,
    definer: false,
    execute: [],
  },
  // Whether a token is that of an invitation of any firm, for the owner of a sending alone.
  {
    name: 'platform.invitation_token_known',
    arguments: ['bytea'],
    owner: scope,
    definer: true,
    execute: [access],
  },
  {
    name: 'platform.assignee_held',
    arguments: ['uuid'],
    owner: access,
    definer: false,
    execute: [],
  },
  // The one function that keeps a notice for its readers: it works out itself who they are.
  {
    name: 'platform.notice_raise',
    arguments: ['text', 'uuid', 'text', 'uuid', 'integer', 'date', 'text'],
    owner: notice,
    definer: true,
    execute: ['rcm_application', ...jobs],
  },
  // What a person does with the notices told to them (P5), and what each of the three asks first.
  ...(
    [
      ['notices_of_self', 'uuid', 'integer'],
      ['notices_unopened_of_self'],
      ['notice_open_of_self', 'uuid'],
    ] as const
  ).map(([name, ...types]) => ({
    name: `platform.${name}`,
    arguments: [...types],
    owner: notice,
    definer: true,
    execute: ['rcm_application'],
  })),
  {
    name: 'platform.notice_scope_checked',
    arguments: [],
    owner: notice,
    definer: false,
    execute: [],
  },
  // Whose session a token names, for the one login that asks it before a request is read; and the
  // end of one that is past its limit, for that function alone.
  {
    name: 'platform.session_resolve',
    arguments: ['text', 'text', 'boolean'],
    owner: scope,
    definer: true,
    execute: ['rcm_resolve'],
  },
  {
    name: 'platform.session_end_at_limit',
    arguments: ['uuid'],
    owner: sessions,
    definer: true,
    execute: [scope],
  },
  // How a session comes to be (record 004): the four functions of the one login that signs people
  // in, and the single writes of the other owners, for three of the four alone.
  ...(
    [
      ['challenge_keep', short, true, ['rcm_sign_in'], 'text', 'text', 'text'],
      ['sign_in_begin', scope, true, ['rcm_sign_in'], 'text', 'text', 'text'],
      [
        ...(['session_open', scope, true, ['rcm_sign_in'], 'text', 'bigint', 'boolean'] as const),
        ...(['text', 'text', 'inet', 'text'] as const),
      ],
      ['sign_in_failed', scope, true, ['rcm_sign_in'], 'text', 'text', 'inet'],
      ['sign_in_ended', scope, false, [], 'text'],
      ['sign_in_refused', scope, false, [], 'text', 'inet'],
      ['challenge_spend', short, true, [scope], 'text', 'text', 'text'],
      ['challenge_mark', short, true, [scope], 'text', 'text', 'text', 'uuid'],
      ['challenge_end', short, true, [scope], 'uuid'],
      ['signer_hold', access, true, [scope], 'uuid'],
      ['passkey_hold', sessions, true, [scope], 'uuid'],
      [
        ...(['session_add', sessions, true, [scope], 'uuid', 'bigint', 'boolean'] as const),
        ...(['bytea', 'uuid', 'inet', 'text'] as const),
      ],
    ] as const
  ).map(([name, owner, definer, execute, ...types]) => ({
    name: `platform.${name}`,
    arguments: [...types],
    owner,
    definer,
    execute: [...execute],
  })),
  // The limits of a session, for its opener and for those that list and end it.
  {
    name: 'platform.session_limit',
    arguments: [
      'timestamp with time zone',
      'timestamp with time zone',
      'smallint',
      'timestamp with time zone',
    ],
    owner: scope,
    definer: true,
    execute: [sessions],
  },
  // The opener of a firm's step: it takes the raw token of a lease, and opens a step for the one
  // login that its kind is registered to (record 014).
  {
    name: 'platform.scope_begin_step',
    arguments: ['uuid', 'bytea'],
    owner: scope,
    definer: true,
    execute: jobs,
  },
  // What that opener would answer, for the owner of the queue, who stops a job by it.
  {
    name: 'platform.step_cause',
    arguments: ['uuid', 'bytea'],
    owner: scope,
    definer: true,
    execute: [queue],
  },
  // And the one of a platform step, by the same proof, for nobody yet: the login of the
  // platform's jobs is not there.
  {
    name: 'platform.scope_begin_platform_step',
    arguments: ['uuid', 'bytea'],
    owner: scope,
    definer: true,
    execute: [],
  },
  // The one writer of audit events, and the helper that names a subject for it.
  {
    name: 'platform.audit_identifier',
    arguments: ['uuid', 'uuid', 'text', 'uuid'],
    owner: audit,
    definer: false,
    execute: [],
  },
  {
    name: 'platform.audit_append',
    arguments: [
      'text',
      'text',
      'uuid',
      'text',
      'uuid',
      'uuid',
      'integer',
      'jsonb',
      'integer',
      'integer',
      'bytea',
      'uuid',
      'text',
      'integer',
      'jsonb',
      'uuid',
      'uuid',
      'inet',
      'text',
    ],
    owner: audit,
    definer: true,
    execute: ['rcm_application', ...jobs, scope, access],
  },
  // The only ways by which a job or a step comes to be, and what they share. The platform's
  // is for the process that finds what is due, which is not there yet.
  ...(
    [
      ['job_open', ['rcm_application'], 'text', 'boolean', 'uuid[]', 'text', ...ofAStep],
      ['enqueue', ['rcm_application', ...jobs], 'uuid', 'text', ...ofAStep],
      ['enqueue_platform', [], 'text', 'text', 'uuid', 'boolean', 'text', ...ofAStep],
    ] as const
  ).map(([name, execute, ...types]) => ({
    name: `queue.${name}`,
    arguments: types,
    owner: queue,
    definer: true,
    execute: [...execute],
  })),
  ...(
    [
      ['step_is_right', 'text', 'text', ...ofAStep],
      ['step_key', 'text', 'text', 'uuid', 'timestamp with time zone'],
      ['step_add', 'uuid', 'uuid', 'text', ...ofAStep],
    ] as const
  ).map(([name, ...types]) => ({
    name: `queue.${name}`,
    arguments: types,
    owner: queue,
    definer: false,
    execute: [],
  })),
  // How steps are handed out, kept and swept, and what these share. The taker hands out and
  // sweeps, and never keeps; a job keeps what it was handed, and never takes.
  ...(
    [
      ['take', [taker], 'text', 'text', 'text[]', 'integer', 'integer'],
      ['extend', jobs, 'uuid[]', 'bytea[]'],
      ['sweep', [taker], 'integer'],
    ] as const
  ).map(([name, execute, ...types]) => ({
    name: `queue.${name}`,
    arguments: types,
    owner: queue,
    definer: true,
    execute: [...execute],
  })),
  ...([['lease_time'], ['steps_used_up', 'uuid[]', 'uuid[]']] as const).map(([name, ...types]) => ({
    name: `queue.${name}`,
    arguments: [...types],
    owner: queue,
    definer: false,
    execute: [],
  })),
  // Hold the envelope of a step while its scope is opened: the lock is the queue's.
  ...['step_hold', 'platform_step_hold'].map((name) => ({
    name: `queue.${name}`,
    arguments: ['uuid', 'bytea'],
    owner: queue,
    definer: true,
    execute: [scope],
  })),
  // How a step of a firm's job ends, in the scope of the job.
  ...(
    [
      ['step_finish', 'uuid', 'bytea'],
      ['step_retry', 'uuid', 'bytea', 'integer', 'boolean'],
      ['step_fail', 'uuid', 'bytea'],
    ] as const
  ).map(([name, ...types]) => ({
    name: `queue.${name}`,
    arguments: [...types],
    owner: queue,
    definer: true,
    execute: jobs,
  })),
  // How a job ends that none of its steps can end: by a step of it that opens no more, or by
  // the process that sweeps.
  ...(
    [
      ['job_stop', jobs, 'uuid', 'bytea'],
      ['job_settle', [taker], 'integer'],
    ] as const
  ).map(([name, execute, ...types]) => ({
    name: `queue.${name}`,
    arguments: [...types],
    owner: queue,
    definer: true,
    execute: [...execute],
  })),
  // How a step of a platform job ends, and how such a job ends that none of its steps can end.
  // The taker settles; the others are for the login of the platform's jobs, which is not there.
  ...(
    [
      ['platform_step_finish', [], 'uuid', 'bytea'],
      ['platform_step_retry', [], 'uuid', 'bytea', 'integer', 'boolean'],
      ['platform_step_fail', [], 'uuid', 'bytea'],
      ['platform_job_drop', [], 'uuid', 'bytea'],
      ['platform_job_settle', [taker], 'integer'],
    ] as const
  ).map(([name, execute, ...types]) => ({
    name: `queue.${name}`,
    arguments: [...types],
    owner: queue,
    definer: true,
    execute: [...execute],
  })),
  // The receipt of an uploaded file (SR-P4-029), and what the uploads of the firm still wait for.
  {
    name: 'files.receive_file',
    arguments: ['uuid', 'uuid', 'uuid', 'bytea', 'bytea', 'bigint', 'text'],
    owner: files,
    definer: true,
    execute: ['rcm_application'],
  },
  {
    name: 'files.upload_bytes_awaited',
    arguments: [],
    owner: files,
    definer: true,
    execute: ['rcm_application'],
  },
  // The check of a received file (ST-P4-024): the login of its step moves it from one state to
  // the next, opens its object and writes those of its parts, and what the functions share.
  ...(
    [
      ['check_begin', 'uuid'],
      ['check_wait', 'uuid', 'text'],
      ['check_fail', 'uuid', 'text'],
      ['check_refuse', 'uuid', 'text'],
      ['check_seal', 'uuid', 'text', 'jsonb'],
      ['check_object', 'uuid'],
      ['object_record', 'uuid', 'uuid', 'uuid', 'bigint', 'bytea', 'uuid'],
    ] as const
  ).map(([name, ...types]) => ({
    name: `files.${name}`,
    arguments: [...types],
    owner: files,
    definer: true,
    execute: ['rcm_job_normal'],
  })),
  ...(
    [
      ['check_held', 'uuid', 'boolean'],
      ['check_practice', 'files.received_file'],
    ] as const
  ).map(([name, ...types]) => ({
    name: `files.${name}`,
    arguments: [...types],
    owner: files,
    definer: false,
    execute: [],
  })),
  // The reading of a document (ST-P4-024): the login of its step begins it, opens its object,
  // keeps what was read or what failed; and what the functions share.
  ...(
    [
      ['read_begin', 'uuid'],
      ['read_object', 'uuid'],
      ['read_fail', 'uuid', 'text'],
      ['read_store', 'uuid', 'jsonb'],
      ['text_object_record', 'uuid', 'uuid', 'uuid', 'bigint', 'bytea', 'uuid'],
    ] as const
  ).map(([name, ...types]) => ({
    name: `files.${name}`,
    arguments: [...types],
    owner: files,
    definer: true,
    execute: ['rcm_job_normal'],
  })),
  ...(
    [
      ['read_held', 'uuid', 'boolean'],
      ['area_turned', 'jsonb', 'integer', 'integer', 'integer'],
    ] as const
  ).map(([name, ...types]) => ({
    name: `files.${name}`,
    arguments: [...types],
    owner: files,
    definer: false,
    execute: [],
  })),
  // Lets a document go that was held for a card (FR-P4-145), by a member of the staff.
  {
    name: 'files.read_release',
    arguments: ['uuid'],
    owner: files,
    definer: true,
    execute: ['rcm_application'],
  },
  // The flags of a text, seen and resolved by a member of the staff (FR-P4-129).
  ...(
    [
      ['flags_of', 'uuid', 'uuid'],
      ['flag_resolve', 'uuid', 'text'],
    ] as const
  ).map(([name, ...types]) => ({
    name: `files.${name}`,
    arguments: [...types],
    owner: files,
    definer: true,
    execute: ['rcm_application'],
  })),
  // The trigger that says which version of a text is in force.
  {
    name: 'files.text_version_in_force',
    arguments: [],
    owner: 'rcm_owner_tables',
    definer: false,
    execute: [],
  },
  // The documents (SR-P4-029, FR-P4-130): what a member of the staff may see of them and
  // decides, what a step proposes, and what these share.
  ...(
    [
      ['part_open', 'rcm_application', 'uuid'],
      ['parts_list', 'rcm_application', 'uuid', 'text[]', 'text[]', 'uuid', 'integer'],
      ['parts_count', 'rcm_application', 'uuid', 'text[]', 'text[]'],
      ['kind_decide', 'rcm_application', 'uuid', 'text', 'text'],
      ['kind_propose', 'rcm_job_normal', 'uuid', 'text', 'numeric'],
    ] as const
  ).map(([name, login, ...types]) => ({
    name: `files.${name}`,
    arguments: [...types],
    owner: files,
    definer: true,
    execute: [login],
  })),
  ...(
    [
      ['restricted_permission', 'text'],
      ['part_in_scope', 'text', 'boolean', 'text', 'uuid'],
      ['part_visible', 'text', 'boolean', 'text', 'text', 'uuid'],
      ['kind_held', 'uuid'],
      ['kind_move', 'files.part', 'text'],
    ] as const
  ).map(([name, ...types]) => ({
    name: `files.${name}`,
    arguments: [...types],
    owner: files,
    definer: false,
    execute: [],
  })),
  // How one document is taken away against a ticket (FR-P3-147, FR-P4-023).
  ...(
    [
      ['part_download', 'uuid'],
      ['ticket_issue', 'uuid', 'bytea', 'bytea', 'interval'],
      ['ticket_take', 'uuid', 'bytea'],
    ] as const
  ).map(([name, ...types]) => ({
    name: `files.${name}`,
    arguments: [...types],
    owner: files,
    definer: true,
    execute: ['rcm_application'],
  })),
  // The picture of a page, and the image that is kept of a masked one (FR-P4-142, FR-P4-144).
  ...(
    [
      ['page_open', 'uuid'],
      ['page_keep_masked', 'uuid', 'integer', 'uuid', 'bytea'],
    ] as const
  ).map(([name, ...types]) => ({
    name: `files.${name}`,
    arguments: [...types],
    owner: files,
    definer: true,
    execute: ['rcm_application'],
  })),
  // The removals (FR-P4-025, FR-P4-124, FR-P4-157): what a member of the staff takes out of use,
  // brings back and sees of it, and what these share.
  ...(
    [
      ['part_remove', 'uuid', 'integer', 'text'],
      ['part_restore', 'uuid'],
      ['file_give_up', 'uuid', 'uuid', 'text'],
      ['removals_of', 'uuid', 'integer'],
    ] as const
  ).map(([name, ...types]) => ({
    name: `files.${name}`,
    arguments: [...types],
    owner: files,
    definer: true,
    execute: ['rcm_application'],
  })),
  ...(
    [
      ['removal_firm'],
      ['removal_allowed', 'uuid'],
      ['receipt_held', 'uuid'],
      ['end_live_key', 'uuid'],
    ] as const
  ).map(([name, ...types]) => ({
    name: `files.${name}`,
    arguments: [...types],
    owner: files,
    definer: false,
    execute: [],
  })),
  // The masks of a page (FR-P4-142, FR-P4-148): what one person sets and sees of them, and what
  // these share.
  ...(
    [
      ['mask_mark', 'uuid', 'uuid', 'text', 'boolean', 'jsonb'],
      ['mask_confirm', 'uuid', 'uuid', 'uuid'],
      ['mask_correct', 'uuid', 'uuid', 'uuid', 'boolean', 'jsonb'],
      ['mask_enlarge', 'uuid', 'uuid', 'uuid', 'boolean', 'jsonb'],
      ['masks_of', 'uuid', 'uuid'],
    ] as const
  ).map(([name, ...types]) => ({
    name: `files.${name}`,
    arguments: [...types],
    owner: files,
    definer: true,
    execute: ['rcm_application'],
  })),
  ...(
    [
      ['area_in_page', 'files.page', 'jsonb'],
      ['mask_part_visible', 'files.part'],
      ['mask_allowed', 'uuid', 'files.part'],
      ['mask_page', 'uuid', 'uuid'],
      ['mask_of', 'files.page', 'uuid', 'text'],
      ['mask_put', 'files.page', 'text', 'boolean', 'jsonb', 'uuid'],
      ['mask_settle', 'files.page', 'uuid'],
      ['mask_covers', 'boolean', 'jsonb', 'boolean', 'jsonb'],
      ['mask_in_place', 'files.page_mask', 'boolean', 'jsonb'],
      ['mask_drop', 'files.page_mask', 'uuid'],
    ] as const
  ).map(([name, ...types]) => ({
    name: `files.${name}`,
    arguments: [...types],
    owner: files,
    definer: false,
    execute: [],
  })),
  // The trigger that keeps one person from covering less of a page (FR-P4-145, FR-P4-148).
  {
    name: 'files.page_mask_guard',
    arguments: [],
    owner: 'rcm_owner_tables',
    definer: false,
    execute: [],
  },
  // The trigger that keeps an object discarded (FR-P4-144).
  {
    name: 'files.stored_object_state_guard',
    arguments: [],
    owner: 'rcm_owner_tables',
    definer: false,
    execute: [],
  },
  // The trigger that closes the way out of a restricted kind (FR-P4-133).
  {
    name: 'files.kind_guard',
    arguments: [],
    owner: 'rcm_owner_tables',
    definer: false,
    execute: [],
  },
  // How long documents are kept, what is held back and what is due (FR-P4-104, FR-P4-105).
  ...(
    [
      ['retention_years', 'uuid', 'text'],
      ['retention_lengthen', 'text', 'integer'],
      ['retention_versions', 'text'],
      ['hold_set', 'text', 'uuid', 'uuid', 'text'],
      ['holds_of', 'uuid', 'uuid', 'integer'],
      ['erasure_due'],
    ] as const
  ).map(([name, ...types]) => ({
    name: `files.${name}`,
    arguments: [...types],
    owner: files,
    definer: true,
    execute: ['rcm_application'],
  })),
  ...(
    [
      ['hold_lock', 'uuid'],
      ['holds_copy', 'uuid', 'uuid[]'],
    ] as const
  ).map(([name, ...types]) => ({
    name: `files.${name}`,
    arguments: [...types],
    owner: files,
    definer: false,
    execute: [],
  })),
  // The triggers that keep one person from a shorter period and from clearing a hold.
  ...['retention_guard', 'retention_in_force', 'hold_guard'].map((name) => ({
    name: `files.${name}`,
    arguments: [],
    owner: 'rcm_owner_tables',
    definer: false,
    execute: [],
  })),
  {
    name: 'platform.scope_key_renew',
    arguments: [],
    owner: scope,
    definer: true,
    execute: ['rcm_migration'],
  },
];

/** The list with the definitions as `pnpm schema` last wrote them, from a database migrated from nothing. */
export function readFunctions(): DeclaredFunction[] {
  const bodies = (
    existsSync(bodiesFile) ? JSON.parse(readFileSync(bodiesFile, 'utf8')) : {}
  ) as Record<string, string>;
  return declared.map((one) => ({ ...one, body: bodies[functionId(one)] ?? '' }));
}

export const functions: DeclaredFunction[] = readFunctions();
