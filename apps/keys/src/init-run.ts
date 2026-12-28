import { keyStore, openKeyDatabase, type KeyDatabase } from '@rcm/key-store';
import { readRoot } from './root-file.ts';
import { exits } from './serve.ts';
import { storeSettingsOf, type StoreSettings } from './settings.ts';

/** For the tests, whose database has no certificates. No setting reaches it. */
export interface InitOptions {
  openDatabase?: (address: string) => KeyDatabase;
}

/**
 * Makes the key of the platform, once: one that is there is left, and has to open. It says
 * one line and returns the status that the program ends with.
 */
export async function initialise(
  env: NodeJS.ProcessEnv,
  say: (line: string) => void,
  {
    openDatabase = (connectionString) => openKeyDatabase({ connectionString, connections: 1 }),
  }: InitOptions = {},
): Promise<number> {
  const told = (line: string, status: number): number => {
    say(`init: ${line}\n`);
    return status;
  };
  let settings: StoreSettings;
  try {
    settings = storeSettingsOf(env);
  } catch (error) {
    return told((error as Error).message, exits.failed);
  }
  const read = readRoot(settings.rootFile);
  if ('broken' in read) return told(`the root file is not right: ${read.broken}`, exits.rootFile);
  const database = openDatabase(settings.database);
  try {
    const store = keyStore({ database, root: read.root });
    const made = await store.createPlatform();
    if (made.ok) return told('made', exits.ok);
    // Whoever made it had a root of their own, which need not be this one.
    const found = made.reason === 'exists' ? await store.platformHashKeys() : made;
    if (found.ok) return told('there already', exits.ok);
    if (found.reason === 'unavailable') {
      return told('the database did not answer', exits.database);
    }
    return told('this root does not open the key that is there', exits.database);
  } finally {
    await database.end();
  }
}
