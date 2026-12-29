import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  rmSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { layers, supportIsForTests } from '../lint/layers.ts';
import { packageFolders, readManifest, statedKind } from '../lint/packages.ts';

/**
 * What the image runs: the two servers, the taker and the runner, the commands of the two
 * databases and of the shipped tables.
 */
const programs = [
  'apps/api',
  'apps/keys',
  'apps/taker',
  'apps/runner',
  'packages/schema',
  'packages/shipped-tables',
  'packages/key-store',
];
/** What a package needs at run time beside its manifest and its sources. */
const besides: Record<string, string[]> = {
  'packages/schema': ['bootstrap.sql', 'function-bodies.json', 'migrations'],
  'packages/key-store': ['bootstrap.sql', 'function-bodies.json', 'migrations'],
};
/** What writes the files of the repository. No program of the image imports one of them. */
const forTheRepository = [
  'packages/schema/src/new-migration.ts',
  'packages/schema/src/write-bootstrap.ts',
  'packages/key-store/src/write-bootstrap.ts',
  'packages/key-store/src/write-deployment.ts',
  'packages/key-store/src/deployed-databases.ts',
];
const ofTests = /\.test\.tsx?$|\/(?:test-support|fixtures)\//;

/**
 * The folders of the programs and of every package of ours they depend on, by the
 * manifests, so that a new package arrives by itself. One that a server may not import,
 * such as test support, is refused.
 */
export function neededPackages(root: string): string[] {
  const byName = new Map(
    packageFolders(root).map((folder) => {
      const manifest = readManifest(root, folder);
      return [manifest.name, { folder, kind: statedKind(manifest) }];
    }),
  );
  const needed = new Set(programs);
  // A set gives what is added to it while it is walked.
  for (const folder of needed) {
    const { dependencies = {} } = readManifest(root, folder) as {
      dependencies?: Record<string, string>;
    };
    for (const name of Object.keys(dependencies).filter((one) => one.startsWith('@rcm/'))) {
      const found = byName.get(name);
      if (!found?.kind || !layers.server.mayImport.includes(found.kind)) {
        const reason = found?.kind === 'support' ? supportIsForTests : layers.server.message;
        throw new Error(`${folder} depends on ${name}, which is not for the image: ${reason}`);
      }
      needed.add(found.folder);
    }
  }
  return [...needed].sort();
}

/** Where in the repository the files stand that go in. */
const pathsOf = (root: string): string[] => [
  ...['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'],
  ...neededPackages(root).flatMap((folder) =>
    ['package.json', 'src', ...(besides[folder] ?? [])].map((name) => `${folder}/${name}`),
  ),
];

/** What git prints about these paths, one for each. */
const git = (root: string, command: string[], paths: string[]): string[] =>
  execFileSync('git', [...command, '-z', '--', ...paths], { cwd: root, encoding: 'utf8' }).split(
    '\0',
  );

/**
 * Refuses a tree in work: the image is named by its commit, and is made from the files as
 * they are. The Dockerfile and what stands beside it are held to the same.
 */
export function refuseUncommitted(root: string): void {
  const [first = ''] = git(
    root,
    ['status', '--porcelain', '--untracked-files=all', '--no-renames'],
    [...pathsOf(root), 'deploy/application'],
  );
  if (first === '') return;
  // Two letters that say what was done, a space, and the path.
  throw new Error(`${first.slice(3)} is not as it was committed: commit it, or take it back`);
}

/** The committed files of ours that go in, by their paths in the repository. */
export function filesOf(root: string): string[] {
  return git(root, ['ls-files'], pathsOf(root))
    .filter((path) => path !== '' && !ofTests.test(path) && !forTheRepository.includes(path))
    .sort();
}

/**
 * Writes the code of the application into the folder, as the repository lays it out, with
 * the production packages of the lock file installed. The store they come through stands
 * beside it meanwhile, so that nothing in the folder hangs on this machine.
 */
export function writeApplication(root: string, folder: string): void {
  const files = filesOf(root);
  const store = `${folder}-store`;
  try {
    for (const path of files) {
      mkdirSync(dirname(join(folder, path)), { recursive: true });
      cpSync(join(root, path), join(folder, path));
    }
    install(folder, store);
    settle(folder, folder);
  } catch (error) {
    rmSync(folder, { recursive: true, force: true });
    throw error;
  } finally {
    rmSync(store, { recursive: true, force: true });
  }
}

function install(folder: string, store: string): void {
  const fromHere = relative(folder, store);
  const { status, stdout, stderr, error } = spawnSync(
    'pnpm',
    [
      ...['install', '--prod', '--frozen-lockfile', '--ignore-scripts'],
      ...['--package-import-method=copy', `--store-dir=${fromHere}`],
      ...[`--config.cache-dir=${fromHere}/cache`, '--reporter=append-only'],
    ],
    // On Windows the program is a script, which only a shell starts; every word is ours.
    { cwd: folder, encoding: 'utf8', shell: process.platform === 'win32' },
  );
  if (error) throw error;
  if (status !== 0) throw new Error(`the packages were not installed: ${stdout}${stderr}`.trim());
}

/** What pnpm notes for itself, with the paths of this machine. */
const ofPnpm = /^(?:\.bin|\.modules\.yaml|\.pnpm-workspace-state.*|lock\.yaml)$/;
/** How others test, measure and show their packages, and the maps to sources that are not there. */
const ofOthers =
  /^(?:tests?|__tests__|fixtures|benchmarks?|examples?|\.github|test\..*)$|\.test(?:-d)?\.|\.map$/;

/** Leaves of the installed packages what runs, the same on every machine. */
export function settle(top: string, folder: string): void {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    const isInstalled = relative(top, folder).includes('node_modules');
    if (isInstalled && (ofPnpm.test(entry.name) || ofOthers.test(entry.name))) {
      rmSync(path, { recursive: true });
    } else if (entry.isSymbolicLink()) {
      const target = readlinkSync(path);
      const place = relative(top, join(folder, target));
      if (isAbsolute(target) || place.split(sep)[0] === '..' || !existsSync(path)) {
        throw new Error(`${relative(top, path)} is a link that leads out of the folder`);
      }
    } else {
      if (entry.isDirectory()) settle(top, path);
      chmodSync(path, entry.isDirectory() ? 0o755 : 0o644);
    }
  }
}
