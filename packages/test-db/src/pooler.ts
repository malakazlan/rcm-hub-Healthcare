import { createHash } from 'node:crypto';

/**
 * PgBouncer for a test. There is no official image of it, so the test server installs the
 * package of the PostgreSQL project into its own container: three files, fetched by the
 * test run and each pinned by its checksum, because an address can serve another file
 * and a checksum cannot. The second address of a file is the archive, which keeps it when
 * a newer one replaces it. Change the version together with the line in `versions.json`.
 */
export const poolerVersion = '1.26.2';

export interface PoolerPackage {
  file: string;
  addresses: string[];
  checksum: { algorithm: 'sha256' | 'sha512'; value: string };
}

const debian = 'deb.debian.org/debian/pool/main';
const debianArchive = 'snapshot.debian.org/archive/debian/20261218T000000Z/pool/main';

export const poolerPackages: PoolerPackage[] = [
  {
    file: 'libcares2.deb',
    addresses: [debian, debianArchive].map(
      (base) => `http://${base}/c/c-ares/libcares2_1.34.9-1~deb13u1_amd64.deb`,
    ),
    checksum: {
      algorithm: 'sha256',
      value: 'acbe0ab2f6e5b41aabf9e03b6a65ca3fb0d48aeccc4550c418e3349b3008360a',
    },
  },
  {
    file: 'libevent.deb',
    addresses: [debian, debianArchive].map(
      (base) => `http://${base}/libe/libevent/libevent-2.1-7t64_2.1.13-stable-1~deb13u1_amd64.deb`,
    ),
    checksum: {
      algorithm: 'sha256',
      value: '9a2a9a6c4ceaafe280f8f39ffa217bb50719c5e79feb75f412755c4036a76ca0',
    },
  },
  {
    file: 'pgbouncer.deb',
    addresses: ['http://apt.postgresql.org', 'https://apt-archive.postgresql.org'].map(
      (base) => `${base}/pub/repos/apt/pool/main/p/pgbouncer/pgbouncer_1.26.2-1.pgdg13+1_amd64.deb`,
    ),
    checksum: {
      algorithm: 'sha512',
      value:
        'eb757b8565ac05ea0bd9d52349d989cdde4c27af2e7438bfdf76e6673ee7ef07c2ee3969b7fa59a8fd7418519b7a5f4a1c5fa55a4d98848bd4d1b7b378c612ff',
    },
  },
];

/** Where the pooler of a test server stands inside its container. */
export const poolerPlace = {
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
