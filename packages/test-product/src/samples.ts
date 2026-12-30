import type { Samples } from './rows.ts';

/** A step that nobody has taken: its counts are below what it is allowed. */
const step = {
  priority: () => '5',
  crashes: () => '0',
  failures: () => '0',
  max_crashes: () => '5',
  max_failures: () => '3',
};

/**
 * What the catalogue cannot tell the generator of rows: a value a check over several
 * columns asks for, or a text that must match a pattern. Written by hand, by table and
 * column. The generator names the column when one is missing here.
 */
export const samples: Samples = {
  'platform.operation': {
    name: () => 'generated.operation',
    release: () => 'a1b2c3d',
  },
  'platform.holiday_list': {
    year: () => '2027',
  },
  'platform.request_key': {
    operation: () => 'generated.request',
  },
  'platform.request_key_outcome': {
    outcome: () => 'done',
  },
  'identity.firm': {
    // Empty only for a closed firm.
    restricted_administration: () => 'false',
    time_zone: () => 'America/New_York',
    idle_limit_minutes: () => '15',
  },
  'identity.permission_key': {
    name: (n) => `generated.permission_${String.fromCharCode(97 + (n % 26))}`,
  },
  'identity.permission': {
    data_class: () => 'C1',
  },
  'identity.job': {
    purpose: () => 'generated.operation',
    // Its practices are not known yet, so their number is none.
    practice_count: () => '0',
  },
  'queue.step': { ...step, step_kind: () => 'generated.kind' },
  // It has failed, and so holds no kind: the one generated kind is of a firm's steps.
  'queue.platform_step': {
    ...step,
    state: () => 'failed',
    failed_code: () => 'cancelled',
    failed_at: () => '2027-01-15T00:00:00Z',
  },
  'queue.turn': {
    // One turn for a class and a firm: two places of one firm take theirs in two classes.
    class: (n) => ['interactive', 'normal', 'bulk', 'import', 'reading'][n % 5] ?? '',
  },
  'queue.step_kind': {
    code: () => 'generated.kind',
    owner_table: () => 'generated.page',
    release: () => 'a1b2c3d',
  },
  'settings.setting': {
    // The first value of its key: the version it replaced is always one less.
    version: () => '1',
    replaced_version: () => '0',
  },
  'files.upload': {
    // It is open, so it made no file and has not ended.
    received_file_id: () => null,
  },
  'files.received_file_live_key': {
    // The place of its version, then 32 bytes.
    content_hash: (n) => `\\x01${n.toString(16).padStart(64, '0')}`,
  },
  'files.part': {
    received_file_hash: (n) => `\\x01${n.toString(16).padStart(64, '0')}`,
    // Several parts can come of one file, each with its own number and its own object.
    number: (n) => String(n + 1),
    object: () => null,
    // It was taken from bytes of its file, and not from pages.
    byte_ranges: () => '{"method": "stored", "ranges": [[0, 100]]}',
    page_range: () => null,
    // The share of no transfer.
    transfer_trace_number: () => null,
  },
  'files.classification_and_link': {
    // One row for each claim that a document concerns, and no other value beside it.
    subject: () => 'claim',
    document_kind: () => null,
    patient_id: () => null,
    insurer_id: () => null,
    payment_id: () => null,
    // As code proposed it.
    decided_by: () => null,
    decided_at: () => null,
  },
  'files.page': {
    file_page_number: () => '1',
    part_page_number: () => '1',
    // A Letter page at 200 points an inch, on which nothing has been found yet.
    width: () => '1700',
    height: () => '2200',
    page_kind: () => null,
    turn_corrected: () => '0',
    tilt_corrected: () => '0',
    drawing_version: () => 'pd1-pdfium1-pil1',
    text_source: () => 'none',
    reading_confidence: () => null,
    mask_state: () => 'none',
    restricted_kind: () => null,
    // Nothing of it is masked, and so no image of it is kept.
    masked_image: () => null,
    image_hash: () => null,
  },
  'files.page_mask': {
    // The number on a cheque, as code proposed it.
    whole_page: () => 'false',
    area: () => '{"left": 10, "top": 20, "width": 300, "height": 40}',
    reason: () => 'cheque',
    proposed_by_code: () => 'true',
    marked_by: () => null,
    confirmed_by: () => null,
    confirmed_under: () => null,
    confirmed_at: () => null,
    replaces_id: () => null,
    state: () => 'proposed',
  },
  'files.text_version': {
    // The first reading of its document, which nobody corrected.
    version_number: () => '1',
    content_hash: (n) => `\\x01${n.toString(16).padStart(64, '0')}`,
    made_by: () => 'reading',
    reader_version: () => 'rd1-tess1-eng00000000-osd00000000',
    corrected_by: () => null,
    previous_id: () => null,
  },
  'files.text_version_state': {
    // One version of a document is in force at the most, and two rows can be of one document.
    state: () => 'superseded',
  },
  'files.text_page': {
    content_hash: (n) => `\\x01${n.toString(16).padStart(64, '0')}`,
    not_read_areas: () => null,
    restricted_kind: () => null,
  },
  'files.text_flag': {
    // One that nobody has looked at yet.
    region: () => '{"left": 10, "top": 20, "width": 300, "height": 40}',
    flag_kind: () => 'hidden_or_differing_text',
    raised_by: () => 'embedded_text_comparison',
    hit_kind: () => null,
    decision: () => null,
    resolved_by: () => null,
    resolved_at: () => null,
    state: () => 'open',
  },
  'files.retention_rule': {
    // The first period that two people did not have to agree to is no shorter than the shipped one.
    years: () => '7',
    previous_years: () => null,
    // It waits, for one kind has one period in force, and so nobody cancelled it.
    in_force_from: () => null,
    state: () => 'waiting',
    cancelled_by: () => null,
    cancelled_at: () => null,
  },
  'files.legal_hold': {
    // On a practice, and on no document beside it.
    scope_kind: () => 'practice',
    part_id: () => null,
    copied_from_id: () => null,
    // It holds: nobody cleared it.
    cleared_at: () => null,
    state: () => 'active',
  },
  'files.ticket': {
    ticket_hash: (n) => `\\x${n.toString(16).padStart(64, '0')}`,
    file_hash: (n) => `\\x01${n.toString(16).padStart(64, '0')}`,
    // Not used yet, and good for a minute.
    state: () => 'issued',
    used_at: () => null,
    issued_at: () => '2026-01-01T00:00:00Z',
    expires_at: () => '2026-01-01T00:01:00Z',
  },
  'files.removal': {
    // Of a document, out of use now and not restored.
    received_file_id: () => null,
    restored_by: () => null,
    restored_at: () => null,
  },
  'files.refused_file_record': {
    content_hash: (n) => `\\x01${n.toString(16).padStart(64, '0')}`,
  },
  'identity.invitation': {
    // Open and sent, with no role, and so of no account.
    email_address: (n) => `generated.${String(n)}@sample.example`,
    code_hash: () => 'generated',
    state: () => 'pending',
    role_code: () => null,
    role_side: () => null,
    account_id: () => null,
    attempts: () => '0',
  },
  'notice.notification': {
    kind_code: () => 'NT-01',
  },
  'notice.delivery': {
    // Listed, and not opened yet.
    opened_at: () => null,
  },
  'notice.kind_recipient': {
    kind_code: () => 'NT-01',
  },
  'identity.role_grant': {
    // As with a practice.
    given_by: () => null,
  },
  'identity.passkey': {
    public_key: () => '\\x00',
    // Its authenticator says no model, and it was never used.
    authenticator_model: () => null,
    transports: () => '{usb}',
    device_name: () => null,
    last_used_at: () => null,
  },
  'identity.practice_assignment': {
    // The one account of the place holds it, and nobody gives their own.
    given_by: () => null,
  },
  'identity.location_setting': {
    // A row that names a practice is of the level of practices.
    level: () => 'practice',
  },
};
