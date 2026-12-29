import { createHash, createHmac } from 'node:crypto';
import { resolve } from 'node:path';
import type { Client } from 'pg';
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

const openerArguments = [
  ...['uuid', 'uuid', 'text', 'text', 'boolean'],
  ...['uuid[]', 'text[]', 'text[]', 'uuid', 'text'],
];

/**
 * The opener of the tests. A real opener derives the scope from a token; this one takes it
 * as stated, which no function of the product may do, so it exists in tests only. A person's
 * scope has a session: where none is stated it makes one. It answers the one it wrote.
 */
export const openerSql = `
SET ROLE rcm_owner_scope;
CREATE FUNCTION platform.scope_open_for_test(
  firm uuid, account uuid, kind text, origin text, every_practice boolean,
  practices uuid[], permissions text[], marks text[], session uuid, purpose text
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  written constant uuid :=
    coalesce(session, CASE WHEN kind IN ('staff', 'portal', 'operator') THEN gen_random_uuid() END);
BEGIN
  PERFORM platform.scope_write(firm, account, kind, origin, every_practice, practices, permissions, marks,
    written, purpose);
  RETURN written;
END $$;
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
  /**
   * The mark of each permission, in their order; the whole firm for all of them when left out.
   * That is what a held permission meant here before the marks, and it can hide a gate that
   * asks for too little: a test of such a gate states its marks or comes by a real opener.
   */
  marks?: string[];
  /** Of a person: one is made when it is left out. A test that compares it states it. */
  session?: string | null;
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
  marks = permissions.map(() => 'firm'),
  session = null,
  purpose = '',
}: Stated): { text: string; values: unknown[] } => ({
  text: 'SELECT platform.scope_open_for_test($1, $2, $3, $4, $5, $6::uuid[], $7::text[], $8::text[], $9, $10) AS session',
  values: [firm, account, kind, origin, all, practices, permissions, marks, session, purpose],
});

export const kinds = ['staff', 'portal', 'operator', 'job', 'platform', 'link'];
/** Whether a scope of the kind is of a person who is there, and so of a session. */
export const isOfAPerson = (kind: string): boolean =>
  ['staff', 'portal', 'operator'].includes(kind);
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
  /** Those held for the whole firm, and those held for assigned practices. */
  ofFirm: string;
  ofAssigned: string;
  /** None is written as the identifier of nobody. */
  session: string | null;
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
    list(parts.ofFirm),
    list(parts.ofAssigned),
    id(parts.session),
    number(Buffer.byteLength(parts.purpose), 1),
    Buffer.from(parts.purpose),
  ]);

/**
 * Every setting that carries a scope, by the name of its value here. A test that copies, changes
 * or clears a carrier takes the names from this list: a copy that lacks one is no scope, and
 * then the test proves nothing of what it is about.
 */
export const carrierSettings = {
  head: 'rcm.scope_head',
  practices: 'rcm.scope_practices',
  permissions: 'rcm.scope_permissions',
  ofFirm: 'rcm.scope_permissions_firm',
  ofAssigned: 'rcm.scope_permissions_assigned',
} as const;
export const carrierNames = Object.values(carrierSettings);
/** What each of them holds, for a carrier as a test takes it and puts it back. */
export type Carrier = Record<keyof typeof carrierSettings, string>;

/** The three lists of permissions that the scope of this transaction carries. */
export async function permissionsOf(
  client: Client,
): Promise<{ held: string; ofFirm: string; ofAssigned: string } | undefined> {
  const { rows } = await client.query<{ held: string; ofFirm: string; ofAssigned: string }>(
    `SELECT current_setting('${carrierSettings.permissions}') AS held,
            current_setting('${carrierSettings.ofFirm}') AS "ofFirm",
            current_setting('${carrierSettings.ofAssigned}') AS "ofAssigned"
      WHERE platform.scope_firm() IS NOT NULL`,
  );
  return rows[0];
}

/** The key of a row of `platform.scope_key`, from the pad that stands in the row. */
export const keyOf = (innerPadHex: string): Buffer =>
  Buffer.from(Buffer.from(innerPadHex, 'hex').map((byte) => byte ^ 0x36));

/** Head and signature as the carrier holds them. */
export const carried = (head: Buffer, key: Buffer): string =>
  Buffer.concat([head, createHmac('sha256', key).update(head).digest()]).toString('hex');
