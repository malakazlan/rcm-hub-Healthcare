import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface PinnedPackage {
  file: string;
  addresses: string[];
  checksum: { algorithm: 'sha256' | 'sha512'; value: string };
}

/**
 * The parts of the deployed database image, so that a test runs on what is deployed. The
 * file is the only place that names them; a change goes together with `versions.json`.
 */
export const pins = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../../deploy/database/pins.json'), 'utf8'),
) as {
  postgres: { version: string; image: string };
  pgbouncer: { version: string; packages: PinnedPackage[] };
  /** The numbers of the operating-system users that knock at the socket, and of its group. */
  users: { postgres: number; pgbouncer: number; rcm_release: number; rcm_keys_release: number };
  groups: { rcm_socket: number };
};

/** The base of the application's image: the Node that a command is run by where it is deployed. */
export const nodeImage = (
  JSON.parse(
    readFileSync(join(import.meta.dirname, '../../../deploy/application/pins.json'), 'utf8'),
  ) as { node: { image: string } }
).node.image;
