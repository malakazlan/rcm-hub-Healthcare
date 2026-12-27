import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { refuseUncommitted, writeApplication } from './application.ts';

const root = resolve(import.meta.dirname, '../..');

export interface PinnedPackage {
  file: string;
  addresses: string[];
  checksum: { algorithm: string; value: string };
}

/** The images that have a folder under `deploy/`. */
export const deployables = ['database', 'application'];

export const pinnedPackages = (name: string): PinnedPackage[] =>
  (
    JSON.parse(readFileSync(join(root, 'deploy', name, 'pins.json'), 'utf8')) as {
      pgbouncer?: { packages: PinnedPackage[] };
    }
  ).pgbouncer?.packages ?? [];

/** One package from the first of its addresses that serves the pinned file. */
export async function fetchPinned(wanted: PinnedPackage, patience = 30_000): Promise<Buffer> {
  const failures: string[] = [];
  for (const address of wanted.addresses) {
    try {
      const response = await fetch(address, { signal: AbortSignal.timeout(patience) });
      if (!response.ok) throw new Error(`answered ${String(response.status)}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      const found = createHash(wanted.checksum.algorithm).update(bytes).digest('hex');
      if (found !== wanted.checksum.value) throw new Error('served another file than the pinned');
      return bytes;
    } catch (error) {
      failures.push(`${address}: ${(error as Error).message}`);
    }
  }
  throw new Error(`${wanted.file} could not be fetched: ${failures.join('; ')}`);
}

/**
 * Writes what an image is built from: its folder of the repository, the packages it pins
 * and, for the application, the code and what it depends on. The folder must be empty or
 * not there, so that nothing old gets into an image. A test may take the code of the
 * application as it is in work; a deployment takes what was committed.
 */
export async function writeContext(
  name: string,
  folder: string,
  packages = pinnedPackages(name),
  { takesUncommitted = false } = {},
): Promise<void> {
  for (const { file } of packages) {
    if (!/^\w[\w.+-]*$/.test(file)) throw new Error(`"${file}" is not a plain file name`);
  }
  mkdirSync(folder, { recursive: true });
  if (readdirSync(folder).length > 0) throw new Error(`${folder} is not empty: remove it first`);
  const fetched = await Promise.all(packages.map((wanted) => fetchPinned(wanted)));
  // The Dockerfile comes last: without what it copies, there is nothing to build.
  if (name === 'application') {
    if (!takesUncommitted) refuseUncommitted(root);
    writeApplication(root, join(folder, name));
  }
  cpSync(join(root, 'deploy', name), folder, { recursive: true });
  if (packages.length === 0) return;
  mkdirSync(join(folder, 'packages'));
  packages.forEach(({ file }, index) => {
    writeFileSync(join(folder, 'packages', file), fetched[index] ?? '');
  });
}
