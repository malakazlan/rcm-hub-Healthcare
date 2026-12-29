import { limits } from '@rcm/file-child-contract';

/** What the scanner takes must be over these, or it would call clean what it did not read. */
const over: Record<string, number> = {
  StreamMaxLength: limits.file,
  MaxFileSize: limits.file,
  // The scanner counts an archive and all that is in it.
  MaxScanSize: limits.file + limits.archiveExpanded,
  // The scanner counts each stream of a PDF as a file: ten for each page or entry.
  MaxFiles: 10 * Math.max(limits.pages, limits.archiveEntries),
  // Over each of these the scanner leaves out a part of its work and says nothing of it.
  PCREMaxFileSize: limits.file,
  MaxHTMLNormalize: limits.file,
  MaxHTMLNoTags: limits.file,
  MaxScriptNormalize: limits.file,
  MaxEmbeddedPE: limits.file,
  // An archive, what is in it, and what is in that.
  MaxRecursion: 2,
};
const switchedOn = ['AlertExceedsMax', 'AlertEncrypted'];
const absent = ['TCPSocket', 'TCPAddr'];
const units: Record<string, number> = { K: 1024, M: 1024 ** 2, G: 1024 ** 3 };

/** What is wrong with the text of the scanner's configuration file (SR-P4-008). */
export function limitProblems(text: string): string[] {
  const stated = text
    .split('\n')
    .map((line, at) => ({ line: line.trim(), number: at + 1 }))
    .filter(({ line }) => line !== '' && !line.startsWith('#'));
  const isOption = ({ line }: { line: string }): boolean => /^[A-Za-z]\w*\s+\S/.test(line);
  const lines = stated.map(({ line }) => line.split(/\s+/));
  const values = (name: string): string[] =>
    lines.filter(([option]) => option === name).map(([, value = '']) => value);
  // An option that is stated twice has the value of the one that the scanner reads last.
  const once = [...Object.keys(over), ...switchedOn, 'LocalSocket'].filter(
    (name) => values(name).length !== 1,
  );
  const only = (name: string): string | undefined =>
    once.includes(name) ? undefined : values(name)[0];
  return [
    ...stated
      .filter((line) => !isOption(line))
      .map(({ number }) => `line ${String(number)} is neither an option nor a remark`),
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
