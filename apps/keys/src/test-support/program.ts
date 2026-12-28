import { openKeyDatabase } from '@rcm/key-store';
import { initialise } from '../init-run.ts';
import { keyDoor } from '../door.ts';
import { serve } from '../serve.ts';
import { writeOutput } from '../sink.ts';

// The two programs with the database of a test, which has no certificates.
const connectionString = process.env.TEST_KEYS_DATABASE ?? '';
if (process.argv[2] === 'init') {
  const openDatabase = (): ReturnType<typeof openKeyDatabase> =>
    openKeyDatabase({ connectionString, connections: 1 });
  process.exitCode = await initialise(process.env, writeOutput, { openDatabase });
} else {
  const { gc } = globalThis as { gc?: () => void };
  // Under `--expose-gc` a test can have collected what nothing holds any more.
  if (gc !== undefined) {
    process.on('SIGUSR2', () => {
      gc();
      writeOutput('{"code":"test.collected"}\n');
    });
  }
  await serve(process.env, {
    openDatabase: (_address, connections) => openKeyDatabase({ connectionString, connections }),
    openDoor: (options) => {
      const door = keyDoor(options);
      const isTold = process.env.TEST_TELL_WIPE !== undefined;
      const wipe = (): void => {
        door.wipe();
        if (isTold) writeOutput('{"code":"test.wiped"}\n');
      };
      return { ...door, wipe };
    },
  });
}
