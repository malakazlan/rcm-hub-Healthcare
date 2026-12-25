/** Every code a log line can carry. A new one is added here, never made up by a caller. */
export const codes = [
  'service.start',
  'service.stop',
  'request.done',
  'seed.done',
  'error.unhandled',
] as const;

export type Code = (typeof codes)[number];
