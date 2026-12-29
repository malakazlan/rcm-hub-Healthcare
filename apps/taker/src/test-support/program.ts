import { stepKindList } from '@rcm/catalogue';
import { openQueue } from '@rcm/data';
import { connections, serve } from '../serve.ts';

// The taker with the database of a test, which has no certificates, and with its step kinds.
const { TEST_DATABASE = '', TEST_KINDS = '[]' } = process.env;
serve(process.env, {
  open: () => openQueue(TEST_DATABASE, { connections }),
  stepKinds: stepKindList(JSON.parse(TEST_KINDS) as unknown[], ['sample.note']),
});
