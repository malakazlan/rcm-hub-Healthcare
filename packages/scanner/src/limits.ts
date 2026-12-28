/**
 * The limits of P4 Table 2 that the scanner's own must exceed. The contract package of the
 * file child (slice 34a) states them for everyone and replaces this file when both are merged.
 */
export const limits = {
  /** Bytes of one received file. */
  file: 209_715_200,
  /** Bytes of all that an archive unpacks to. */
  archiveExpanded: 2_147_483_648,
  archiveEntries: 1_000,
} as const;
