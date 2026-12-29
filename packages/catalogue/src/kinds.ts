/** The kinds of a document (FR-P4-013). The database holds the same list. */
export const documentKinds = Object.freeze([
  'payment_file',
  'claim_file',
  'spreadsheet',
  'clinical_note',
  'denial_letter',
  'insurer_decision',
  'authorization_letter',
  'signed_statement',
  'patient_consent',
  'insurer_reference_document',
  'practice_agreement',
  'records_request',
  'refund_demand',
  'platform_document',
  'coverage_answer',
  'insurer_contract',
  'fee_schedule',
  'schedule_confirmation',
  'payment_statement',
  'patient_payment',
  'other',
] as const);
export type DocumentKind = (typeof documentKinds)[number];

/** The kinds that the ordinary permissions of files do not open (FR-P4-130). */
export const restrictedKinds = Object.freeze([
  'coverage_answer',
  'insurer_contract',
  'fee_schedule',
  'schedule_confirmation',
] as const satisfies readonly DocumentKind[]);
export type RestrictedKind = (typeof restrictedKinds)[number];

/** The one permission that opens a document of each. */
export const permissionOfRestrictedKind = Object.freeze({
  coverage_answer: 'coverage.answer.open',
  insurer_contract: 'feeschedule.view',
  fee_schedule: 'feeschedule.view',
  schedule_confirmation: 'feeschedule.view',
} as const satisfies Record<RestrictedKind, string>);

/** What opens a manual, a notice or a policy of an insurer (FR-P4-153). */
export const permissionOfReferenceDocument = 'playbook.view';

/** The kind itself where it is a restricted one, and null for any other. */
export const restrictedKindOf = (kind: DocumentKind): RestrictedKind | null =>
  restrictedKinds.find((restricted) => restricted === kind) ?? null;
