import { createHash } from 'node:crypto';
import { pins, type PinnedPackage } from './pins.ts';

/**
 * PgBouncer for a test. There is no official image of it, so the test server installs the
 * package of the PostgreSQL project into its own container: three files, fetched by the
 * test run and each pinned by its checksum, because an address can serve another file
 * and a checksum cannot. The second address of a file is the archive, which keeps it when
 * a newer one replaces it. The pins are those of the deployed image: see `pins.ts`.
 */
export const poolerVersion = pins.pgbouncer.version;
export const poolerPackages = pins.pgbouncer.packages;
export type PoolerPackage = PinnedPackage;

/** Where the pooler of a test server stands inside its container. */
export const poolerPlace = {
  // Tests make databases as they go, so any name is one.
  database: '*',
  folder: '/tmp/pooler',
  listen: { address: '0.0.0.0', port: 6432 },
  server: { host: '127.0.0.1', port: 5432 },
};

/** The bytes as they are, or a refusal when their checksum is not the one that is pinned. */
export function verified(bytes: Buffer, { file, checksum }: PoolerPackage): Buffer {
  const found = createHash(checksum.algorithm).update(bytes).digest('hex');
  if (found !== checksum.value) {
    throw new Error(`${file} has another checksum than the pinned one: it is not installed`);
  }
  return bytes;
}

/**
 * Fetches one package from the first of its addresses that serves the pinned file. An
 * address is given up after `patience` milliseconds.
 */
export async function fetchPackage(wanted: PoolerPackage, patience = 30_000): Promise<Buffer> {
  const failures: string[] = [];
  for (const address of wanted.addresses) {
    try {
      const response = await fetch(address, { signal: AbortSignal.timeout(patience) });
      if (!response.ok) throw new Error(`answered ${String(response.status)}`);
      return verified(Buffer.from(await response.arrayBuffer()), wanted);
    } catch (error) {
      failures.push(`${address}: ${(error as Error).message}`);
    }
  }
  throw new Error(`the pooler could not be fetched:\n  ${failures.join('\n  ')}`);
}
