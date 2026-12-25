import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isKind, type Kind } from './layers.ts';

export interface WorkspacePackage {
  /** Relative to the root, with forward slashes: `packages/logger`. */
  folder: string;
  /** Null when its package.json states no kind, or one that does not exist. */
  kind: Kind | null;
}

const parents = ['apps', 'packages', 'workers'];

export const readManifest = (root: string, folder: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(root, folder, 'package.json'), 'utf8')) as Record<string, unknown>;

/** The folders of the workspace that hold a package.json. */
export const packageFolders = (root: string): string[] =>
  parents
    .filter((parent) => existsSync(join(root, parent)))
    .flatMap((parent) => readdirSync(join(root, parent)).map((name) => `${parent}/${name}`))
    .filter((folder) => existsSync(join(root, folder, 'package.json')));

export const readPackages = (root: string): WorkspacePackage[] =>
  packageFolders(root).map((folder) => ({ folder, kind: statedKind(readManifest(root, folder)) }));

export function statedKind(manifest: Record<string, unknown>): Kind | null {
  const kind = (manifest.rcm as { kind?: unknown } | undefined)?.kind;
  return isKind(kind) ? kind : null;
}
