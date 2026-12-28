/** Every code a log line can carry. A new one is added here, never made up by a caller. */
export const codes = [
  'service.start',
  'service.stop',
  'request.done',
  'seed.done',
  'error.unhandled',
  'operation.refused',
  'operation.failed',
  'operation.deadlock',
  'operation.unrecorded',
  'catalogue.refused',
  'database.unreachable',
  'database.reachable',
  'keys.fetch',
  'keys.open',
  'keys.make',
  'keys.refused',
  'keys.unopenable',
  'keys.zero',
  'keys.no_root',
  'keys.no_platform',
  'keys.ready',
  'upload.quarantine_missing',
  'upload.firm_without_keys',
] as const;

export type Code = (typeof codes)[number];
