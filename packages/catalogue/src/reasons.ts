/** Why an operation may ask for no permission. A new reason is a change to this file. */
export const noPermissionReasons = Object.freeze({
  own_session: 'The caller acts on its own session and on nothing else: sign out, who am I.',
  public_status: 'It tells the health of the service and nothing of a firm.',
});

/** Why a read may leave no audit event. A new reason is a change to this file. */
export const noAuditReasons = Object.freeze({
  own_session_read: 'The caller reads what it is itself.',
  public_status: 'It tells the health of the service and nothing of a firm.',
});

export type NoPermissionReason = keyof typeof noPermissionReasons;
export type NoAuditReason = keyof typeof noAuditReasons;
