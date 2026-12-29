import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  catalogue,
  rows,
  stepKindList,
  stepKindRows,
  stepKinds,
  type Rows,
  type StepKindRow,
} from '@rcm/catalogue';
import { fileActions, fileOperations, type UploadPorts } from '@rcm/file-service';
import { tables } from '@rcm/schema';
import { fixture, firmA, a1, tokenOf } from './samples.ts';

/** Keys of nobody: a new one for each object, and one hash key of invented bytes. */
export const memoryKeys: Pick<UploadPorts, 'keys' | 'hashKeys'> = {
  keys: {
    newKey: () =>
      Promise.resolve({
        ok: true,
        reference: randomUUID(),
        key: Uint8Array.from(randomBytes(32)),
      }),
    openKey: () => Promise.resolve({ ok: false, reason: 'not_found' }),
  },
  hashKeys: {
    hashKeys: () =>
      Promise.resolve({
        ok: true,
        newest: 1,
        keyOf: (version) =>
          version === 1 ? Uint8Array.from({ length: 32 }, (_, at) => at + 1) : undefined,
      }),
  },
};

/** Beside the people of the samples, two who may upload as the worker may. */
const more = {
  colleague: '0193b000-0000-7000-8000-0000000000d4',
  /** Until a test takes the role away. */
  mover: '0193b000-0000-7000-8000-0000000000d5',
} as const;
const listOf = (row: (who: string, account: string) => string): string =>
  Object.entries(more)
    .map(([who, account]) => row(who, account))
    .join(', ');

/** The people of the samples, whose role now holds `file.upload`, and the two above. */
export const uploadsFixture = `${fixture}
INSERT INTO identity.permission_key (name, permission_group) VALUES ('file.upload', 'work');
INSERT INTO identity.permission
  (name, allows, permission_group, data_class, grantable, widest_scope, agent, release, state)
VALUES ('file.upload', 'invented', 'work', 'C4', 'yes', 'firm', false, 'r1', 'in_force');
INSERT INTO identity.role_permission (role_id, permission_id, scope_mark, second_person)
SELECT r.id, p.id, 'assigned', false FROM identity.role r, identity.permission p
WHERE p.name = 'file.upload';
INSERT INTO identity.account (id, firm_id, kind, state)
VALUES ${listOf((_, account) => `('${account}', '${firmA}', 'firm_user', 'active')`)};
INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state)
VALUES ${listOf((_, account) => `('${firmA}', '${account}', 'firm_user', 'note_keeper', 'firm', 'in_force')`)};
INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
VALUES ${listOf((_, account) => `('${firmA}', '${account}', false, '${a1}', 'in_force')`)};
INSERT INTO identity.session
  (firm_id, account_id, identifier_hash, started_at, last_activity_at, last_authenticated_at, state)
VALUES ${listOf(
  (who, account) =>
    `('${firmA}', '${account}',
      decode('${createHash('sha256').update(tokenOf(who)).digest('hex')}', 'hex'),
      clock_timestamp(), clock_timestamp(), clock_timestamp(), 'active')`,
)};`;

/** Ends the role of the one who loses it. */
export const roleOfMoverEnds = `UPDATE identity.role_grant
  SET state = 'ended', ended_at = clock_timestamp() WHERE account_id = '${more.mover}'`;

/** What a release of the file operations brings into the database. */
export function uploadRows(ports: UploadPorts): Rows & { stepKinds: StepKindRow[] } {
  const registry = catalogue(fileOperations(ports), fileActions);
  if (!registry.ok) throw new Error(registry.problems.join('\n'));
  const names = tables.map(({ name }) => name);
  return { ...rows(registry), stepKinds: stepKindRows(stepKindList(stepKinds, names)) };
}
