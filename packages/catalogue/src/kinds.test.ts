import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  documentKinds,
  permissionOfReferenceDocument,
  permissionOfRestrictedKind,
  restrictedKindOf,
  restrictedKinds,
} from './index.ts';

test('kinds: the kinds of a document and the restricted ones are these [FR-P4-013, FR-P4-130]', () => {
  assert.deepEqual(
    [...documentKinds],
    [
      ...['payment_file', 'claim_file', 'spreadsheet', 'clinical_note', 'denial_letter'],
      ...['insurer_decision', 'authorization_letter', 'signed_statement', 'patient_consent'],
      ...['insurer_reference_document', 'practice_agreement', 'records_request', 'refund_demand'],
      ...['platform_document', 'coverage_answer', 'insurer_contract', 'fee_schedule'],
      ...['schedule_confirmation', 'payment_statement', 'patient_payment', 'other'],
    ],
  );
  assert.deepEqual(
    [...restrictedKinds],
    ['coverage_answer', 'insurer_contract', 'fee_schedule', 'schedule_confirmation'],
  );
  assert.ok(Object.isFrozen(documentKinds) && Object.isFrozen(restrictedKinds));
});

test('kinds: each restricted kind opens with one permission, and no other kind has one [FR-P4-130, FR-P4-153]', () => {
  assert.deepEqual(permissionOfRestrictedKind, {
    coverage_answer: 'coverage.answer.open',
    insurer_contract: 'feeschedule.view',
    fee_schedule: 'feeschedule.view',
    schedule_confirmation: 'feeschedule.view',
  });
  assert.ok(Object.isFrozen(permissionOfRestrictedKind));
  assert.equal(permissionOfReferenceDocument, 'playbook.view');
  const restricted = documentKinds.filter((kind) => restrictedKindOf(kind) !== null);
  assert.deepEqual(restricted, [
    'coverage_answer',
    'insurer_contract',
    'fee_schedule',
    'schedule_confirmation',
  ]);
  for (const kind of restricted) assert.equal(restrictedKindOf(kind), kind);
});
