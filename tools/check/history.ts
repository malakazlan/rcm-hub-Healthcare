import { git, tryGit } from './git.ts';
import { describeFinding, findSecrets, type Finding } from './secrets.ts';

export interface PastFinding extends Finding {
  /** The short name of the commit that added the line. */
  commit: string;
}

interface AddedLines {
  commit: string;
  file: string;
  lines: Map<number, string>;
}

// The options hold whatever the settings of the computer or .gitattributes say.
const logOptions = [
  '--patch',
  '--unified=0',
  '--format=commit %h',
  // Shows what a merge commit holds that git would not have written itself.
  '--diff-merges=remerge',
  '--no-renames',
  '--text',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--no-show-signature',
  '--src-prefix=a/',
  '--dst-prefix=b/',
];

/** Secrets in the lines added by each commit since `origin/main`, or by all when it is unknown. */
export function findSecretsInHistory(root: string): PastFinding[] {
  const isMainKnown = tryGit(root, 'rev-parse', '--verify', '--quiet', 'origin/main') !== null;
  const range = isMainKnown ? 'origin/main..HEAD' : 'HEAD';
  const settings = ['-c', 'core.quotePath=false', '-c', 'log.showRoot=true'];
  const log = git(root, ...settings, 'log', ...logOptions, range, '--');
  return addedLines(log).flatMap(({ commit, file, lines }) => {
    const numbers = [...lines.keys()];
    return findSecrets(file, [...lines.values()].join('\n')).map((finding) => ({
      ...finding,
      commit,
      line: numbers[finding.line - 1] ?? 0,
    }));
  });
}

export const describePastFinding = (finding: PastFinding): string =>
  `commit ${finding.commit}: ${describeFinding(finding)}`;

/** Reads the hunks by the lengths they state: an added line can look like any header. */
function addedLines(log: string): AddedLines[] {
  const changes: AddedLines[] = [];
  let commit = '';
  let removedLeft = 0;
  let addedLeft = 0;
  let lineNumber = 0;
  for (const line of log.split('\n')) {
    if (removedLeft > 0 && line.startsWith('-')) {
      removedLeft -= 1;
    } else if (addedLeft > 0 && line.startsWith('+')) {
      changes.at(-1)?.lines.set(lineNumber, line.slice(1));
      addedLeft -= 1;
      lineNumber += 1;
    } else if (line.startsWith('commit ')) {
      commit = line.slice('commit '.length);
    } else if (line.startsWith('+++ ')) {
      // Git ends a name that has a space with a tab.
      const file = line.slice('+++ '.length).replace(/^b\//, '').trimEnd();
      changes.push({ commit, file, lines: new Map() });
    } else {
      const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (hunk) {
        removedLeft = Number(hunk[1] ?? 1);
        lineNumber = Number(hunk[2]);
        addedLeft = Number(hunk[3] ?? 1);
      }
    }
  }
  return changes;
}
