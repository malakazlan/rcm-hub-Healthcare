import { limits } from '../limits.ts';

/** What the scanner takes must be over these, or it would call clean what it did not read. */
const over: Record<string, number> = {
  StreamMaxLength: limits.file,
  MaxFileSize: limits.file,
  // The scanner counts an archive and all that is in it.
  MaxScanSize: limits.file + limits.archiveExpanded,
  MaxFiles: limits.archiveEntries,
  // An archive, what is in it, and what is in that.
  MaxRecursion: 2,
};
const switchedOn = ['AlertExceedsMax', 'AlertEncrypted'];
const absent = ['TCPSocket', 'TCPAddr'];
const units: Record<string, number> = { K: 1024, M: 1024 ** 2, G: 1024 ** 3 };

/** What is wrong with the text of the scanner's configuration file (SR-P4-008). */
export function limitProblems(text: string): string[] {
  const lines = text
    .split('\n')
    .filter((line) => /^\w/.test(line))
    .map((line) => line.trim().split(/\s+/));
  const values = (name: string): string[] =>
    lines.filter(([stated]) => stated === name).map(([, value = '']) => value);
  // An option that is stated twice has the value of the one that the scanner reads last.
  const once = [...Object.keys(over), ...switchedOn, 'LocalSocket'].filter(
    (name) => values(name).length !== 1,
  );
  const only = (name: string): string | undefined =>
    once.includes(name) ? undefined : values(name)[0];
  return [
    ...once.map((name) => `${name} must be stated once`),
    ...Object.entries(over).flatMap(([name, least]) => {
      const value = only(name);
      return value === undefined || bytes(value) > least
        ? []
        : [`${name} must be over ${String(least)}`];
    }),
    ...switchedOn
      .filter((name) => only(name) !== undefined && only(name) !== 'yes')
      .map((name) => `${name} must be yes`),
    ...absent.filter((name) => values(name).length > 0).map((name) => `${name} must not be there`),
  ];
}

/** `210M` in bytes. What is no number is over nothing. */
function bytes(value: string): number {
  const [, digits, unit] = /^(\d+)([KMG]?)$/i.exec(value) ?? [];
  return digits === undefined ? NaN : Number(digits) * (units[unit?.toUpperCase() ?? ''] ?? 1);
}
