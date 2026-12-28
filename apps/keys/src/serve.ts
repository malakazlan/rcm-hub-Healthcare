import { once } from 'node:events';
import { keyLogins, keyStore, openKeyDatabase, type KeyDatabase } from '@rcm/key-store';
import { createLogger, createRecorder } from '@rcm/logger';
import { keyDoor, type Door, type DoorOptions } from './door.ts';
import { healthDoor, localAddress } from './health.ts';
import { identities } from './identities.ts';
import { readRoot } from './root-file.ts';
import { keyService } from './service.ts';
import { settingsOf, withCode, type Settings } from './settings.ts';
import { writeOutput } from './sink.ts';

/** How often the database is asked, and how old its last answer may be, in milliseconds. */
const askEvery = 5000;
const freshFor = 10_000;
/** How long a stop waits for the calls that run, and then for the database. */
const callLimit = 5000;
const databaseLimit = 1000;
/** As many connections as the login has in all. Without the word the pool would choose its own. */
export function connectionsOf(logins: readonly { name: string; connections: number }[]): number {
  const connections = logins.find(({ name }) => name === 'rcm_key_service')?.connections ?? 0;
  if (connections < 1) throw new Error('the login of the key service declares no connections');
  return connections;
}

/** What a process ends with: 3 for a database that this root is not of, or that is away. */
export const exits = { ok: 0, failed: 1, rootFile: 2, database: 3 } as const;

/** For the tests, whose database has no certificates. No setting reaches any of it. */
export interface ServeOptions {
  openDoor?: (options: DoorOptions) => Door;
  openDatabase?: (address: string, connections: number) => KeyDatabase;
}

const open = (connectionString: string, connections: number): KeyDatabase =>
  openKeyDatabase({ connectionString, connections });

/** Runs the key service until a stop signal. */
export async function serve(
  env: NodeJS.ProcessEnv,
  { openDatabase = open, openDoor = keyDoor }: ServeOptions = {},
): Promise<void> {
  // With a listener of ours, this signal opens the process to no debugger.
  process.on('SIGUSR1', () => undefined);
  const program = { service: 'keys', build: env.BUILD ?? 'dev' };
  const log = createLogger(program, writeOutput);
  /** What there is to end, as soon as there is any. */
  const own: { database?: KeyDatabase; door?: Door } = {};
  let isStopping = false;

  /** Ends at once. What the door still holds is overwritten first. */
  const end = (status: number): never => {
    own.door?.wipe();
    process.exit(status);
  };
  const fail = (error: unknown): never => {
    log.error('error.unhandled', error);
    return end(exits.failed);
  };
  // Without this, Node prints the error with its message.
  process.on('uncaughtException', fail);
  const stop = async (): Promise<void> => {
    isStopping = true;
    await own.door?.stop(callLimit);
    if (own.database !== undefined) await within(databaseLimit, own.database.end());
    log.info('service.stop');
    end(exits.ok);
  };
  for (const [signal, status] of [
    ['SIGTERM', 143],
    ['SIGINT', 130],
  ] as const) {
    process.on(signal, () => {
      if (isStopping) end(status);
      void stop();
    });
  }

  let settings: Settings;
  try {
    settings = settingsOf(env);
  } catch (error) {
    return fail(error);
  }
  const read = readRoot(settings.rootFile);
  if ('broken' in read) {
    log.warn('keys.no_root', { reason: read.broken });
    return end(exits.rootFile);
  }
  const database = openDatabase(settings.database, connectionsOf(keyLogins));
  own.database = database;
  const store = keyStore({ database, root: read.root });
  const now = (): number => performance.now();
  const record = createRecorder(program, writeOutput);
  let door: Door;
  try {
    door = openDoor({
      files: settings.door,
      service: keyService({ store, identities, log: record, now }),
      identities,
      log: record,
    });
  } catch {
    return fail(withCode('setting.rcm_keys_server_key', 'the files of the door do not fit'));
  }

  own.door = door;

  let answeredAt = -Infinity;
  let isOpen = false;
  const health = healthDoor(
    settings.build,
    () => isOpen && !isStopping && now() - answeredAt < freshFor,
  );
  await listening('port.taken', async () => {
    health.listen(settings.port, localAddress);
    await once(health, 'listening');
  });
  log.info('service.start');

  let state = '';
  /** Whether this is another state than the last. It is told once, however long it lasts. */
  const isNew = (found: string): boolean => {
    const isChange = found !== state;
    state = found;
    return isChange;
  };
  const { keyPort } = settings;
  const ask = async (): Promise<void> => {
    const found = await store.platformHashKeys();
    if (isStopping) return;
    if (found.ok) {
      answeredAt = now();
      const wasAway = state.startsWith('unavailable');
      if (isNew('ok') && wasAway) log.info('database.reachable');
      if (isOpen) return;
      await listening('port.taken', () => door.listen(keyPort));
      isOpen = true;
      log.info('keys.ready');
    } else if (found.reason === 'unavailable') {
      // Another reason is news too: the one that was away can come back as a stranger.
      if (isNew(`unavailable ${found.why}`)) log.warn('database.unreachable', { why: found.why });
    } else if (isOpen) {
      if (isNew('unopenable')) log.warn('keys.unopenable');
    } else if (found.reason === 'not_found' && found.cause === 'absent') {
      if (isNew('absent')) log.warn('keys.no_platform');
    } else {
      log.warn('keys.no_root', { reason: 'another_database' });
      end(exits.database);
    }
  };
  for (;;) {
    await ask();
    await new Promise((resolve) => setTimeout(resolve, askEvery));
  }
}

/** A failure to listen holds the address, so it is told by a code of ours. */
async function listening(code: string, begin: () => Promise<unknown>): Promise<void> {
  try {
    await begin();
  } catch {
    throw withCode(code, 'this computer cannot listen at that port');
  }
}

/** Waits for the work until the limit, and no longer. */
async function within(limit: number, work: Promise<void>): Promise<void> {
  const over = Promise.withResolvers<undefined>();
  const timer = setTimeout(() => {
    over.resolve(undefined);
  }, limit);
  await Promise.race([work, over.promise]);
  clearTimeout(timer);
}
