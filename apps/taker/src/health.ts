import { isReady } from '@rcm/work-channel';

// `node apps/taker/src/health.ts` ends with 0 while the taker works, and says nothing.
process.exitCode = isReady(process.env.RCM_TAKER_STATE_FILE ?? '') ? 0 : 1;
