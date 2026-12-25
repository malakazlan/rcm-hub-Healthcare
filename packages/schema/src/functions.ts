import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/**
 * Every function of the product, declared once, and the live database is compared with
 * it. A function that runs with its owner's rights reaches what its caller may not, and a
 * private one decides what those answer, so none exists that is not on this list, and
 * none changes without its line in `function-bodies.json` changing with it.
 */
export interface DeclaredFunction {
  /** With its schema, as `platform.scope_firm`. */
  name: string;
  /** The types of its arguments, as PostgreSQL prints them. */
  arguments: string[];
  owner: string;
  /** Whether it runs with its owner's rights and not with its caller's. */
  definer: boolean;
  /** The roles that may execute it, besides its owner. */
  execute: string[];
  /** A scope reader: a policy calls it, so it is stable and runs in the leader only. */
  reader?: true;
  /** The SHA-256 of its definition as PostgreSQL prints it. */
  body: string;
}

/** How PostgreSQL names a function: `platform.scope_has(text)`. */
export const functionId = ({
  name,
  arguments: types,
}: Pick<DeclaredFunction, 'name' | 'arguments'>): string => `${name}(${types.join(',')})`;

export const bodiesFile = resolve(import.meta.dirname, '../function-bodies.json');

const scope = 'rcm_owner_scope';
const runtime = ['rcm_application', 'rcm_emergency'];
const opening = ['uuid', 'uuid', 'text', 'text', 'boolean', 'uuid[]', 'text[]', 'text'];

const reader = (name: string, ...types: string[]): Omit<DeclaredFunction, 'body'> => ({
  name: `platform.${name}`,
  arguments: types,
  owner: scope,
  definer: true,
  execute: runtime,
  reader: true,
});
/** Called by the functions of its owner only. */
const inner = (name: string, ...types: string[]): Omit<DeclaredFunction, 'body'> => ({
  name: `platform.${name}`,
  arguments: types,
  owner: scope,
  definer: false,
  execute: [],
});

const declared: Omit<DeclaredFunction, 'body'>[] = [
  {
    name: 'platform.uuid7_floor',
    arguments: ['timestamp with time zone'],
    owner: 'rcm_owner_tables',
    definer: false,
    execute: [],
  },
  reader('scope_firm'),
  reader('scope_account'),
  reader('scope_kind'),
  reader('scope_origin'),
  reader('scope_all'),
  reader('scope_practices'),
  reader('scope_has', 'text'),
  reader('scope_purpose'),
  inner('scope_checked'),
  inner('scope_list', 'text'),
  inner('scope_write', ...opening),
  // The staff opener: it takes the raw token of a session, and nothing that names a firm.
  {
    name: 'platform.scope_begin',
    arguments: ['text'],
    owner: scope,
    definer: true,
    execute: ['rcm_application'],
  },
  {
    name: 'platform.scope_key_renew',
    arguments: [],
    owner: scope,
    definer: true,
    execute: ['rcm_migration'],
  },
];

/** The list with the definitions as `pnpm schema` last wrote them, from a database migrated from nothing. */
export function readFunctions(): DeclaredFunction[] {
  const bodies = (
    existsSync(bodiesFile) ? JSON.parse(readFileSync(bodiesFile, 'utf8')) : {}
  ) as Record<string, string>;
  return declared.map((one) => ({ ...one, body: bodies[functionId(one)] ?? '' }));
}

export const functions: DeclaredFunction[] = readFunctions();
