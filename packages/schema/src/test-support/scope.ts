import { createHash, createHmac } from 'node:crypto';
import { resolve } from 'node:path';
import { readMigrations } from '../files.ts';
import type { DeclaredFunction } from '../functions.ts';

/**
 * Every migration of the product, each as its owner, and then the first key: what the
 * migration run gives, for a database that a test makes with one call and no runner.
 */
export const migrationsSql = [
  ...readMigrations(resolve(import.meta.dirname, '../../migrations')).map(
    ({ owner, up }) => `SET ROLE ${owner ?? ''};\n${up ?? ''}\nRESET ROLE;`,
  ),
  'SELECT platform.scope_key_renew();',
].join('\n');

const openerArguments = ['uuid', 'uuid', 'text', 'text', 'boolean', 'uuid[]', 'text[]', 'text'];

/**
 * The opener of the tests. A real opener derives the scope from a token; this one takes it
 * as stated, which no function of the product may do, so it exists in tests only.
 */
export const openerSql = `
SET ROLE rcm_owner_scope;
CREATE FUNCTION platform.scope_open_for_test(
  firm uuid, account uuid, kind text, origin text, every_practice boolean,
  practices uuid[], permissions text[], purpose text
) RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
  BEGIN ATOMIC
    SELECT platform.scope_write(firm, account, kind, origin, every_practice, practices, permissions, purpose);
  END;
GRANT EXECUTE ON FUNCTION platform.scope_open_for_test(${openerArguments.join(', ')})
  TO rcm_application, rcm_emergency;
RESET ROLE;
`;

/** How the test opener is declared, for a comparison that is to find nothing. */
export const openerDeclared = (body: string): DeclaredFunction => ({
  name: 'platform.scope_open_for_test',
  arguments: openerArguments,
  owner: 'rcm_owner_scope',
  definer: true,
  execute: ['rcm_application', 'rcm_emergency'],
  body,
});

export interface Stated {
  firm: string;
  account?: string | null;
  kind?: string;
  origin?: string;
  all?: boolean;
  practices?: string[];
  permissions?: string[];
  purpose?: string;
}

/** The statement that opens the stated scope: the first of its transaction. */
export const opens = ({
  firm,
  account = null,
  kind = 'staff',
  origin = 'person',
  all = false,
  practices = [],
  permissions = [],
  purpose = '',
}: Stated): { text: string; values: unknown[] } => ({
  text: 'SELECT platform.scope_open_for_test($1, $2, $3, $4, $5, $6::uuid[], $7::text[], $8)',
  values: [firm, account, kind, origin, all, practices, permissions, purpose],
});

export const kinds = ['staff', 'portal', 'operator', 'job', 'platform', 'link'];
export const origins = ['person', 'agent', 'import', 'rule_run', 'platform'];

/** What a head is made from. A test changes one of them to make a head that is wrong in one place. */
export interface HeadParts {
  label: string;
  version: number;
  firm: string;
  account: string | null;
  kind: number;
  origin: number;
  all: boolean;
  /** The process number of the backend. */
  process: number;
  /** The start of the transaction as PostgreSQL sends it: 8 bytes, in hex. */
  start: string;
  /** The identifier of the transaction. */
  identifier: bigint;
  practices: string;
  permissions: string;
  purpose: string;
}

const number = (value: number | bigint, bytes: 1 | 4 | 8): Buffer => {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(value));
  return buffer.subarray(8 - bytes);
};
const id = (uuid: string | null): Buffer =>
  Buffer.from((uuid ?? '00000000-0000-0000-0000-000000000000').replaceAll('-', ''), 'hex');
const list = (text: string): Buffer =>
  Buffer.concat([
    number(text === '' ? 0 : text.split(',').length, 4),
    createHash('sha256').update(text).digest(),
  ]);

/** The head as record 002 states it, made outside the database. */
export const headOf = (parts: HeadParts): Buffer =>
  Buffer.concat([
    Buffer.from(parts.label),
    number(parts.version, 1),
    id(parts.firm),
    id(parts.account),
    number(parts.kind, 1),
    number(parts.origin, 1),
    number(parts.all ? 1 : 0, 1),
    number(parts.process, 4),
    Buffer.from(parts.start, 'hex'),
    number(parts.identifier, 8),
    list(parts.practices),
    list(parts.permissions),
    number(Buffer.byteLength(parts.purpose), 1),
    Buffer.from(parts.purpose),
  ]);

/** The key of a row of `platform.scope_key`, from the pad that stands in the row. */
export const keyOf = (innerPadHex: string): Buffer =>
  Buffer.from(Buffer.from(innerPadHex, 'hex').map((byte) => byte ^ 0x36));

/** Head and signature as the carrier holds them. */
export const carried = (head: Buffer, key: Buffer): string =>
  Buffer.concat([head, createHmac('sha256', key).update(head).digest()]).toString('hex');
