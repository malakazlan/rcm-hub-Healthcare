/** Why an operation may ask for no permission. A new reason is a change to this file. */
export const noPermissionReasons = Object.freeze({
  own_session: 'The caller acts on its own session and on nothing else: sign out, who am I.',
  own_notices: 'The caller lists, counts and opens the notices that were told to it, and no other.',
  public_status: 'It tells the health of the service and nothing of a firm.',
});

/** The operations that may ask for no permission because they are of the caller's own notices. */
export const ownNoticesOperations: readonly unknown[] = Object.freeze([
  'notice.list_own',
  'notice.count_own',
  'notice.open_own',
]);

/** Why a read may leave no audit event. A new reason is a change to this file. */
export const noAuditReasons = Object.freeze({
  own_session_read: 'The caller reads what it is itself.',
  own_notices_read: 'The caller reads the notices that were told to it.',
  public_status: 'It tells the health of the service and nothing of a firm.',
  firm_settings_read:
    'It tells the periods and the counts of the firm, and no record of a patient.',
  flag_view: 'The flags of a document are read beside the document, whose opening is audited.',
});

/**
 * Why a change may leave no audit event, and the one operation that may say so each. A new reason
 * is a change to this file.
 */
export const noChangeAuditReasons = Object.freeze({
  upload_chunk: Object.freeze({
    operation: 'file.upload.chunk',
    sentence: 'A part of a file on its way: the upload has the events of its start and its end.',
  }),
  own_notice_opened: Object.freeze({
    operation: 'notice.open_own',
    sentence: 'The mark of a reader on their own notice, which the row keeps with its time.',
  }),
});

export type NoPermissionReason = keyof typeof noPermissionReasons;
export type NoAuditReason = keyof typeof noAuditReasons;
export type NoChangeAuditReason = keyof typeof noChangeAuditReasons;
