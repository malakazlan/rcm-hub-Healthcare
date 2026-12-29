import { setTimeout as pause } from 'node:timers/promises';
import { openDatabase } from '@rcm/data';
import { serve } from '../serve.ts';
import { kinds, stepRan, stepRun } from './product.ts';

// The runner with the database of a test, which has no certificates, and with an operation.
// A step can be held between its take and its first transaction, where only its lease keeps it.
const { TEST_DATABASE = '', TEST_HOLD_MS = '0' } = process.env;
await serve(process.env, {
  open: (options) => openDatabase({ ...options, connectionString: TEST_DATABASE }),
  operations: [stepRun],
  actions: [stepRan],
  stepKinds: Object.values(kinds),
  around: (run) => async (step) => {
    if (TEST_HOLD_MS !== '0') await pause(Number(TEST_HOLD_MS));
    return run(step);
  },
});
