import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { inflateSync } from 'node:zlib';
import { downloadsFixture, letterWith, type Stored } from './downloads.ts';
import { a1, firmA, tokenOf } from './samples.ts';

const uuid = (tail: string): string => `0193b000-0000-7000-8000-0000000000${tail}`;
/** Beside the people of the downloads, by what they may do in the first practice. */
const more: Readonly<Record<string, { account: string; permissions: string[]; mark?: 'firm' }>> = {
  viewer: { account: uuid('e1'), permissions: ['file.view'] },
  /** Decides what is masked. */
  confirmer: { account: uuid('e2'), permissions: ['file.view', 'file.classify.confirm'] },
  /** Opens the fee schedules, and nothing beside them. */
  pricing: { account: uuid('e3'), permissions: ['feeschedule.view'] },
  /** Views the documents of the firm as a whole. */
  firmwide: { account: uuid('e4'), permissions: ['file.view'], mark: 'firm' },
};

export const pagesFixture = `${downloadsFixture}
INSERT INTO identity.permission_key (name, permission_group)
VALUES ('file.classify.confirm', 'work'), ('feeschedule.view', 'work');
INSERT INTO identity.permission
  (name, allows, permission_group, data_class, grantable, widest_scope, agent, release, state)
SELECT name, 'invented', 'work', 'C4', 'yes', 'firm', false, 'r1', 'in_force'
  FROM identity.permission_key WHERE name IN ('file.classify.confirm', 'feeschedule.view');
${Object.entries(more)
  .map(
    ([who, { account, permissions, mark = 'assigned' }]) => `
INSERT INTO identity.account (id, firm_id, kind, state) VALUES ('${account}', '${firmA}', 'firm_user', 'active');
INSERT INTO identity.role_key (code, side) VALUES ('${who}', 'firm');
INSERT INTO identity.role (code, name, version, release, state) VALUES ('${who}', '${who}', 1, 'r1', 'in_force');
INSERT INTO identity.role_permission (role_id, permission_id, scope_mark, second_person)
SELECT r.id, p.id, '${mark}', false FROM identity.role r, identity.permission p
 WHERE r.code = '${who}' AND p.name IN (${permissions.map((name) => `'${name}'`).join(', ')});
INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state)
VALUES ('${firmA}', '${account}', 'firm_user', '${who}', 'firm', 'in_force');
INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
VALUES ('${firmA}', '${account}', false, '${a1}', 'in_force');
INSERT INTO identity.session
  (firm_id, account_id, identifier_hash, started_at, last_activity_at, last_authenticated_at, state)
VALUES ('${firmA}', '${account}',
        decode('${createHash('sha256').update(tokenOf(who)).digest('hex')}', 'hex'),
        clock_timestamp(), clock_timestamp(), clock_timestamp(), 'active');`,
  )
  .join('')}`;

export type Size = readonly [width: number, height: number];
export interface Paged extends Stored {
  pages: string[];
}

/** A document of the first practice with these bytes, and a row for each page of this size. */
export async function pagedDocument(
  by: Parameters<typeof letterWith>[0],
  bytes: Uint8Array,
  sizes: readonly Size[],
  {
    kind = 'pdf',
    received = kind,
    givenName = 'invented',
  }: { kind?: string | null; received?: string | null; givenName?: string } = {},
): Promise<Paged> {
  const stored = await letterWith(by, bytes, givenName);
  const pages = sizes.map(() => randomUUID());
  by.sql(
    `UPDATE files.received_file SET file_kind = '${received ?? 'pdf'}' WHERE object = '${stored.object}';
     UPDATE files.part SET file_kind = ${kind === null ? 'NULL' : `'${kind}'`} WHERE id = '${stored.part}';
     INSERT INTO files.page (id, firm_id, practice_id, part_id, file_page_number, part_page_number,
                             width, height, drawing_version)
     VALUES ${sizes
       .map(
         ([width, height], at) =>
           `('${pages[at] ?? ''}', '${firmA}', '${a1}', '${stored.part}', ${String(at + 1)}, ${String(at + 1)},
             ${String(width)}, ${String(height)}, 'pd1-pdfium7000-pil13.0.0')`,
       )
       .join(', ')}`,
  );
  return { ...stored, pages };
}

export interface Seen {
  width: number;
  height: number;
  bits: number;
  channels: number;
  /** Red, green and blue of the point at this place. */
  at: (left: number, top: number) => string;
}
/** Reads a PNG as our own code writes one, by the standard and by none of that code. */
export function readPng(bytes: Buffer): Seen {
  assert.equal(bytes.toString('latin1', 0, 8), '\x89PNG\r\n\x1a\n');
  const chunks: [type: string, data: Buffer][] = [];
  for (let at = 8; at < bytes.length;) {
    const length = bytes.readUInt32BE(at);
    chunks.push([
      bytes.toString('latin1', at + 4, at + 8),
      bytes.subarray(at + 8, at + 8 + length),
    ]);
    at += 12 + length;
  }
  assert.deepEqual(
    chunks.map(([type]) => type),
    ['IHDR', 'IDAT', 'IEND'],
  );
  const [[, header], [, data]] = chunks as [(typeof chunks)[0], (typeof chunks)[0]];
  const [width, height] = [header.readUInt32BE(0), header.readUInt32BE(4)];
  const [bits = 0, colourType] = header.subarray(8);
  const channels = colourType === 2 ? 3 : 1;
  const row = Math.ceil((width * channels * bits) / 8) + 1;
  const points = inflateSync(data);
  assert.equal(points.length, row * height);
  return {
    ...{ width, height, bits, channels },
    at: (left, top) => {
      const from = top * row + 1;
      if (channels === 3) return points.subarray(from + left * 3, from + left * 3 + 3).join(' ');
      const value = points[from + (bits === 8 ? left : left >> 3)] ?? 0;
      const grey = bits === 8 ? value : ((value >> (7 - (left & 7))) & 1) * 255;
      return [grey, grey, grey].join(' ');
    },
  };
}
