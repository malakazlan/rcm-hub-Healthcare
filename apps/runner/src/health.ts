import { isReady } from '@rcm/work-channel';

// `node apps/runner/src/health.ts` ends with 0 while the runner works, and says nothing.
process.exitCode = isReady(process.env.RCM_RUNNER_STATE_FILE ?? '') ? 0 : 1;
