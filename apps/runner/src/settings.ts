import { isBuild } from '@rcm/logger';
import { logins } from '@rcm/schema';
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

/** What a runner is told by its environment. */
export interface Settings {
  build: string;
  /** Which steps it runs: those whose kind is registered to this word. */
  word: RunnerWord;
  /** The pooler's address as the login of the word. */
  database: string;
  /** How many connections this process may hold. */
  connections: number;
  /** How many steps it runs at once. */
  places: number;
  socket: string;
  stateFile: string;
}

const own = [
  'RCM_RUNNER_WORD',
  'RCM_RUNNER_DATABASE_URL',
  'RCM_RUNNER_CONNECTIONS',
  'RCM_RUNNER_PLACES',
  'RCM_RUNNER_SOCKET',
  'RCM_RUNNER_STATE_FILE',
];

/** The login that opens the steps of a word, and no others: the database holds the same. */
export const loginOf = (word: RunnerWord): string => `rcm_${word}`;

/** Reads every setting, and throws at the first that is wrong. */
export function settingsOf(env: NodeJS.ProcessEnv): Settings {
  refuseUnknown(env, 'RCM_RUNNER_', own);
  const build = env.BUILD ?? 'dev';
  if (!isBuild(build)) throw wrong('BUILD', 'set BUILD to dev or to the hash of a commit');
  const word = runnerWords.find((one) => one === env.RCM_RUNNER_WORD);
  if (word === undefined) {
    throw wrong('RCM_RUNNER_WORD', `set RCM_RUNNER_WORD to one of ${runnerWords.join(', ')}`);
  }
  const login = loginOf(word);
  // None when it is not declared, which refuses the start.
  const most = logins.find(({ name }) => name === login)?.connections ?? 0;
  const connections = countOf(env, 'RCM_RUNNER_CONNECTIONS', most, most);
  return {
    build,
    word,
    database: databaseOf(env, 'RCM_RUNNER_DATABASE_URL', login),
    connections,
    // A step without a connection would wait for one while its lease runs.
    places: countOf(env, 'RCM_RUNNER_PLACES', connections, connections),
    socket: socketPathOf(env.RCM_RUNNER_SOCKET ?? '', 'RCM_RUNNER_SOCKET'),
    stateFile: pathOf(env, 'RCM_RUNNER_STATE_FILE'),
  };
}

const countOf = (env: NodeJS.ProcessEnv, name: string, usual: number, most: number): number =>
  numberOf(env[name] ?? String(usual), name, usual, most);
