import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import type { Database } from '@rcm/data';
import { fileService, type UploadPorts } from '@rcm/file-service';
import { a1, firmA, tokenOf } from './samples.ts';
import { memoryKeys as fresh, uploadsFixture } from './uploads.ts';

/** Keys of nobody: those of the uploads for hashes, and for objects ones that open again. */
export function openingKeys(): Pick<UploadPorts, 'keys' | 'hashKeys'> {
  const held = new Map<string, Uint8Array>();
  return {
    ...fresh,
    keys: {
      newKey: () => {
        const [reference, key] = [randomUUID(), Uint8Array.from(randomBytes(32))];
        held.set(reference, key);
        return Promise.resolve({ ok: true, reference, key: Uint8Array.from(key) });
      },
      openKey: ({ reference }) => {
        const key = held.get(reference);
        return Promise.resolve(
          key === undefined
            ? { ok: false, reason: 'not_found' }
            : { ok: true, key: Uint8Array.from(key) },
        );
      },
    },
  };
}

/** The people of the uploads, whose role may see documents too and take them away. */
export const downloadsFixture = `${uploadsFixture}
INSERT INTO identity.permission_key (name, permission_group) VALUES ('file.view', 'work'), ('file.download', 'work');
INSERT INTO identity.permission
  (name, allows, permission_group, data_class, grantable, widest_scope, agent, release, state)
SELECT name, 'invented', 'work', 'C4', 'yes', 'firm', false, 'r1', 'in_force'
  FROM identity.permission_key WHERE name IN ('file.view', 'file.download');
INSERT INTO identity.role_permission (role_id, permission_id, scope_mark, second_person)
SELECT r.id, p.id, 'assigned', false FROM identity.role r, identity.permission p
WHERE p.name IN ('file.view', 'file.download');`;

export interface Stored {
  part: string;
  object: string;
  location: string;
}

/** A denial letter of the first practice, with these bytes in the store and this given name. */
export async function letterWith(
  {
    database,
    sql,
    ports,
  }: { database: Database; sql: (text: string) => string; ports: UploadPorts },
  bytes: Uint8Array,
  givenName: string,
): Promise<Stored> {
  const [part, receipt] = [randomUUID(), randomUUID()];
  const stored = await database.inScope(tokenOf('worker'), (tx) =>
    fileService(ports).storeObject(
      tx,
      {
        owner: { type: 'part', id: part },
        practice: a1,
        actor: { user: tx.principal.accountId },
      },
      Readable.from([bytes]),
    ),
  );
  if (!stored.opened) throw new Error('nobody is signed in');
  const { id: object, location } = stored.value;
  const hash = createHash('sha256').update(bytes).digest('hex');
  sql(`INSERT INTO files.received_file_live_key (id, firm_id, content_hash)
       VALUES ('${receipt}', '${firmA}', '\\x01${hash}');
       INSERT INTO files.received_file (id, firm_id, receipt_id, content_hash, size, file_name, origin, object, state, file_kind)
       VALUES ('${receipt}', '${firmA}', '${receipt}', '\\x${hash}', 1, '${givenName}', 'platform', '${object}', 'sealed', 'pdf');
       INSERT INTO files.part (id, firm_id, practice_id, receipt_id, received_file_id, number, origin, received_at,
                               received_file_hash, content_hash, page_range, file_name, document_kind, object, state)
       VALUES ('${part}', '${firmA}', '${a1}', '${receipt}', '${receipt}', 1, 'platform', clock_timestamp(),
               '\\x01${hash}', '\\x${hash}', '[1]', '${givenName}', 'denial_letter', '${object}', 'ready')`);
  return { part, object, location };
}
