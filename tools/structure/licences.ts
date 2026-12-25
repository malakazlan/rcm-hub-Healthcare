import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface InstalledPackage {
  name: string;
  version: string;
  /** The `license` field as it stands: SPDX text when the package is well made. */
  licence: unknown;
}

export interface LicenceList {
  allowed: string[];
  exceptions: {
    package: string;
    reason: string;
    /** The last day on which the exception holds, as YYYY-MM-DD. */
    until: string;
  }[];
}

const listFile = 'tools/structure/licences.json';

/** Every package pnpm installed, direct or not, read from its own package.json. */
export function installedPackages(root: string): InstalledPackage[] {
  const store = join(root, 'node_modules/.pnpm');
  return foldersIn(store)
    .map((folder) => join(store, folder, 'node_modules'))
    .filter((modules) => existsSync(modules))
    .flatMap((modules) =>
      // Its dependencies lie beside the package as links, which are not folders here.
      foldersIn(modules).flatMap((name) =>
        name.startsWith('@')
          ? foldersIn(join(modules, name)).map((inScope) => join(modules, name, inScope))
          : [join(modules, name)],
      ),
    )
    .map((folder) => {
      const { name, version, license } = JSON.parse(
        readFileSync(join(folder, 'package.json'), 'utf8'),
      ) as { name: string; version: string; license?: unknown };
      return { name, version, licence: license };
    });
}

const foldersIn = (path: string): string[] =>
  readdirSync(path, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);

export function licenceProblems(
  installed: InstalledPackage[],
  { allowed, exceptions }: LicenceList,
  today: Date,
): string[] {
  const day = today.toISOString().slice(0, 10);
  const excepted = exceptions.map((exception) => exception.package);
  return [
    ...exceptions.flatMap(({ package: name, reason, until }) => {
      if (!reason || !isDay(until)) {
        return [`${name}: give its exception in ${listFile} a reason and an end date (YYYY-MM-DD)`];
      }
      return day > until
        ? [
            `${name}: its exception ended on ${until}; remove the package, or have it approved again`,
          ]
        : [];
    }),
    ...installed
      .filter(({ name, licence }) => !excepted.includes(name) && !isAllowed(licence, allowed))
      .map(
        ({ name, version, licence }) =>
          `${name}@${version}: licence ${licence === undefined ? 'missing' : JSON.stringify(licence)} is not allowed; ` +
          `remove the package, or have an exception approved and add it to ${listFile}`,
      ),
  ];
}

const isDay = (text: unknown): boolean =>
  typeof text === 'string' &&
  /^\d{4}-\d{2}-\d{2}$/.test(text) &&
  !Number.isNaN(new Date(text).getTime());

/** Reads an SPDX expression, in which AND binds closer than OR. What it cannot read fails. */
function isAllowed(licence: unknown, allowed: string[]): boolean {
  if (typeof licence !== 'string') return false;
  const words = licence.match(/[()]|[^\s()]+/g) ?? [];
  let unreadable = 0;
  const passes = either();
  return unreadable === 0 && words.length === 0 && passes;

  function either(): boolean {
    let result = both();
    while (words[0] === 'OR') {
      words.shift();
      result = both() || result;
    }
    return result;
  }

  function both(): boolean {
    let result = one();
    while (words[0] === 'AND') {
      words.shift();
      result = one() && result;
    }
    return result;
  }

  function one(): boolean {
    const word = words.shift();
    if (word === '(') {
      const result = either();
      if (words.shift() !== ')') unreadable += 1;
      return result;
    }
    if (word === undefined || /^(?:\)|AND|OR)$/.test(word)) unreadable += 1;
    return word !== undefined && allowed.includes(word);
  }
}
