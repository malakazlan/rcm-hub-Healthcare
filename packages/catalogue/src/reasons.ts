/** Why an operation may ask for no permission. A new reason is a change to this file. */
export const noPermissionReasons = Object.freeze({
  own_session: 'The caller acts on its own session and on nothing else: sign out, who am I.',
  public_status: 'It tells the health of the service and nothing of a firm.',
});

/** Why a read may leave no audit event. A new reason is a change to this file. */
export const noAuditReasons = Object.freeze({
  own_session_read: 'The caller reads what it is itself.',
  public_status: 'It tells the health of the service and nothing of a firm.',
  firm_settings_read:
    'It tells the periods and the counts of the firm, and no record of a patient.',
});

/**
 * Why a change may leave no audit event, and the one operation that may say so. A new reason
 * is a change to this file.
 */
export const noChangeAuditReasons = Object.freeze({
  upload_chunk: Object.freeze({
    operation: 'file.upload.chunk',
    sentence: 'A part of a file on its way: the upload has the events of its start and its end.',
  }),
});

export type NoPermissionReason = keyof typeof noPermissionReasons;
export type NoAuditReason = keyof typeof noAuditReasons;
export type NoChangeAuditReason = keyof typeof noChangeAuditReasons;
