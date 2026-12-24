export interface VersionLine {
  line: string;
  /** The last day the publisher supports the line, as YYYY-MM-DD. */
  end: string;
}

const monthsOfNotice = 6;

export function versionWarnings(lines: Record<string, VersionLine>, today: Date): string[] {
  return Object.entries(lines)
    .filter(([, { end }]) => today >= noticeDate(end))
    .map(
      ([name, { line, end }]) =>
        `warning: support for ${name} ${line} ends on ${end}; plan the move to a newer line, then update versions.json and package.json`,
    );
}

function noticeDate(end: string): Date {
  const date = new Date(end);
  date.setUTCMonth(date.getUTCMonth() - monthsOfNotice);
  return date;
}
