import { stepKinds } from '@rcm/catalogue';
import { isBuild } from '@rcm/logger';
import {
  databaseOf,
  numberOf,
  pathOf,
  refuseUnknown,
  runnerWords,
  socketPathOf,
  wrong,
  type RunnerWord,
} from '@rcm/work-channel';

/** Where the runner of a word listens. The path says which word it is, and not the runner. */
export interface RunnerAt {
  word: RunnerWord;
  path: string;
}

/** What the taker is told by its environment. */
export interface Settings {
  build: string;
  /** The pooler's address as the login of the queue. */
  database: string;
  runners: RunnerAt[];
  /** How many steps of one firm may run in a class at once, where it is said. */
  firmCaps: ReadonlyMap<string, number>;
  stateFile: string;
}

export const login = 'rcm_queue';
const own = [
  'RCM_TAKER_DATABASE_URL',
  'RCM_TAKER_RUNNERS',
  'RCM_TAKER_FIRM_CAPS',
  'RCM_TAKER_STATE_FILE',
];
type Class = (typeof stepKinds)[number]['class'];
const classes: Readonly<Record<Class, true>> = {
  interactive: true,
  normal: true,
  bulk: true,
  import: true,
  reading: true,
};
/** The most that the queue takes for a cap. */
const mostOfAFirm = 1000;

/** Reads every setting, and throws at the first that is wrong. */
export function settingsOf(env: NodeJS.ProcessEnv): Settings {
  refuseUnknown(env, 'RCM_TAKER_', own);
  const build = env.BUILD ?? 'dev';
  if (!isBuild(build)) throw wrong('BUILD', 'set BUILD to dev or to the hash of a commit');
  return {
    build,
    database: databaseOf(env, 'RCM_TAKER_DATABASE_URL', login),
    runners: runnersOf(env),
    firmCaps: firmCapsOf(env),
    stateFile: pathOf(env, 'RCM_TAKER_STATE_FILE'),
  };
}

/** The parts of a list `name=value,name=value`, each name once, or null. */
function partsOf(text: string): [string, string][] | null {
  const parts = text.split(',').map((part): [string, string] => {
    const at = part.indexOf('=');
    return [part.slice(0, Math.max(at, 0)), part.slice(at + 1)];
  });
  const names = new Set(parts.map(([name]) => name));
  return names.size === parts.length ? parts : null;
}

function runnersOf(env: NodeJS.ProcessEnv): RunnerAt[] {
  const name = 'RCM_TAKER_RUNNERS';
  const runners = partsOf(env[name] ?? '')?.map(([given, path]) => {
    const word = runnerWords.find((one) => one === given);
    return word && { word, path: socketPathOf(path, name) };
  });
  const found = runners?.filter((runner) => runner !== undefined) ?? [];
  // One path for two words would be a runner that is of both.
  const paths = new Set(found.map(({ path }) => path));
  if (found.length > 0 && found.length === runners?.length && paths.size === found.length) {
    return found;
  }
  throw wrong(
    name,
    `set ${name} to word=path for each runner, with commas between: the words are ${runnerWords.join(', ')}`,
  );
}

function firmCapsOf(env: NodeJS.ProcessEnv): ReadonlyMap<string, number> {
  const name = 'RCM_TAKER_FIRM_CAPS';
  const text = env[name];
  if (text === undefined) return new Map();
  const parts = partsOf(text);
  if (parts?.every(([of]) => Object.hasOwn(classes, of)) !== true) {
    throw wrong(name, `set ${name} to class=number for each class, with commas between`);
  }
  return new Map(parts.map(([of, count]) => [of, numberOf(count, name, 1, mostOfAFirm)]));
}
