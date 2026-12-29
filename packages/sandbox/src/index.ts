import { join } from 'node:path';
import { nsjailSandbox } from './nsjail.ts';
import { needed, plainSandbox } from './plain.ts';
import type { Sandbox } from './sandbox.ts';

export { jailCommand, nsjailSandbox } from './nsjail.ts';
export { plainSandbox } from './plain.ts';
export type { Child, FailedRun, Limits, Outcome, Run, Sandbox } from './sandbox.ts';

/**
 * The walls are the same for all. What differs is the list of the calls that each makes: `read`
 * is the Python of the child that reads a picture, with the engine it brings.
 */
const configs = { node: 'file-child.cfg', python: 'python-child.cfg', read: 'read-child.cfg' };

/**
 * The jail where `RCM_NSJAIL` names its program. Without it a developer gets the plain shape,
 * and nobody else gets any: a child without walls is no sandbox for a received file.
 */
export function sandboxFor(
  profile: 'dev' | 'start' | 'real',
  root: string,
  runtime: keyof typeof configs = 'node',
): Sandbox {
  const path = process.env.RCM_NSJAIL;
  if (path === undefined && profile === 'dev') return plainSandbox({ root });
  const nsjail = needed(path ?? '', 'sandbox.nsjail_missing');
  const config = join(import.meta.dirname, '../../../deploy/sandbox', configs[runtime]);
  return nsjailSandbox({ root, nsjail, config });
}
