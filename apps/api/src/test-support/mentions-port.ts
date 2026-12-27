/**
 * Whether a text names a port. The digits count only as a number of their own: a random id
 * or a fingerprint may hold the same ones, between its hyphens or among its letters.
 */
export const mentionsPort = (text: string, port: number | string): boolean =>
  new RegExp(`(?<![0-9a-f-])${String(port)}(?![0-9a-f-])`).test(text);
