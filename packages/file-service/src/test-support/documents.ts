import { createHash, randomUUID } from 'node:crypto';
import { a1, a2, firmA, firmB, firmC, uploadsSql } from './uploads.ts';

const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;

interface One {
  account: string;
  firm: string;
  /** The one practice that is assigned, or null for every practice of the firm. */
  practice: string | null;
  /** Whether the permissions reach the firm as a whole, or the assigned practices alone. */
  mark: 'firm' | 'assigned';
  permissions: string[];
  /** What the role gives beside it, each with a mark of its own. */
  also?: Record<string, 'assigned' | 'team' | 'own'>;
}
/** People by what they may open. Each has a role of their own. */
export const readers = {
  /** Holds every ordinary permission of files. */
  ordinary: {
    account: uuid('e1'),
    firm: firmA,
    practice: a1,
    mark: 'assigned',
    permissions: ['file.view', 'file.classify.confirm', 'file.download', 'file.upload'],
  },
  /** Holds the permission of three restricted kinds and nothing beside it. */
  pricing: {
    account: uuid('e2'),
    firm: firmA,
    practice: a1,
    mark: 'assigned',
    permissions: ['feeschedule.view'],
  },
  answers: {
    account: uuid('e3'),
    firm: firmA,
    practice: a1,
    mark: 'assigned',
    permissions: ['coverage.answer.open'],
  },
  /** May decide the kind of a contract, and see one. */
  contracts: {
    account: uuid('e4'),
    firm: firmA,
    practice: a1,
    mark: 'assigned',
    permissions: ['feeschedule.view', 'file.classify.confirm'],
  },
  playbook: {
    account: uuid('e5'),
    firm: firmA,
    practice: null,
    mark: 'firm',
    permissions: ['playbook.view'],
  },
  /** The same permission as the roles of the plan hold it: for the practices assigned. */
  assistant: {
    account: uuid('eb'),
    firm: firmA,
    practice: a1,
    mark: 'assigned',
    permissions: ['playbook.view'],
  },
  /** Sorts the documents of the firm. */
  librarian: {
    account: uuid('ec'),
    firm: firmA,
    practice: null,
    mark: 'firm',
    permissions: ['playbook.view', 'file.classify.confirm'],
  },
  manager: {
    account: uuid('e6'),
    firm: firmA,
    practice: null,
    mark: 'firm',
    permissions: ['file.view'],
  },
  /** Sorts the documents of every practice. */
  sorter: {
    account: uuid('ea'),
    firm: firmA,
    practice: null,
    mark: 'firm',
    permissions: ['file.view', 'file.classify.confirm'],
  },
  /** Works for every practice, and may open no document. */
  administrator: {
    account: uuid('e7'),
    firm: firmA,
    practice: null,
    mark: 'firm',
    permissions: ['file.upload'],
  },
  /** Takes documents of the practice out of use, and brings them back. */
  remover: {
    account: uuid('ed'),
    firm: firmA,
    practice: a1,
    mark: 'assigned',
    permissions: ['file.view', 'file.remove', 'file.upload'],
  },
  /** The same for the other practice alone. */
  partner: {
    account: uuid('ee'),
    firm: firmA,
    practice: a2,
    mark: 'assigned',
    permissions: ['file.view', 'file.remove', 'file.upload'],
  },
  /** The same for the whole firm: every practice and its manuals. */
  head: {
    account: uuid('ef'),
    firm: firmA,
    practice: null,
    mark: 'firm',
    permissions: ['file.view', 'file.remove', 'playbook.view', 'file.upload'],
  },
  stranger: {
    account: uuid('f0'),
    firm: firmB,
    practice: null,
    mark: 'firm',
    permissions: ['file.view', 'file.remove', 'playbook.view'],
  },
  /** Views files for the whole firm, and what is restricted for one practice alone. */
  bounded: {
    account: uuid('f1'),
    firm: firmA,
    practice: a1,
    mark: 'firm',
    permissions: ['file.view'],
    also: { 'feeschedule.view': 'assigned', 'playbook.view': 'assigned' },
  },
  /** Works for every practice, and may open the playbook of practices and not that of the firm. */
  steward: {
    account: uuid('f3'),
    firm: firmA,
    practice: null,
    mark: 'firm',
    permissions: ['file.view'],
    also: { 'playbook.view': 'assigned' },
  },
  /** Views the files of one practice, and what is restricted for its team or itself alone. */
  apprentice: {
    account: uuid('f2'),
    firm: firmA,
    practice: a1,
    mark: 'assigned',
    permissions: ['file.view'],
    also: { 'feeschedule.view': 'team', 'coverage.answer.open': 'own' },
  },
  /** Opens everything of the firm, and removes for the practices they are assigned to, which is all. */
  caretaker: {
    account: uuid('f8'),
    firm: firmA,
    practice: null,
    mark: 'firm',
    permissions: ['file.view', 'playbook.view'],
    also: { 'file.remove': 'assigned' },
  },
  /** Views the files of one practice, and removes no more than what is their own. */
  helper: {
    account: uuid('f9'),
    firm: firmA,
    practice: a1,
    mark: 'assigned',
    permissions: ['file.view'],
    also: { 'file.remove': 'own' },
  },
  neighbour: {
    account: uuid('e8'),
    firm: firmA,
    practice: a2,
    mark: 'assigned',
    permissions: ['file.view', 'feeschedule.view'],
  },
  /** Takes documents of one practice away, contracts among them. */
  lead: {
    account: uuid('f5'),
    firm: firmA,
    practice: a1,
    mark: 'assigned',
    permissions: ['file.view', 'file.download', 'feeschedule.view'],
  },
  /** As the lead, for the documents of the firm. */
  keeper: {
    account: uuid('f6'),
    firm: firmA,
    practice: null,
    mark: 'firm',
    permissions: ['playbook.view', 'file.view', 'file.download'],
  },
  /** Takes documents away, until a test takes the role or the practice from them. */
  leaver: {
    account: uuid('f7'),
    firm: firmA,
    practice: a1,
    mark: 'assigned',
    permissions: ['file.view', 'file.download'],
  },
  /** Takes the documents of another firm away. */
  outsider: {
    account: uuid('f4'),
    firm: firmB,
    practice: null,
    mark: 'firm',
    permissions: ['file.view', 'file.download'],
  },
  /** Sets the periods of the firm, and nothing beside it. */
  archivist: {
    account: uuid('fd'),
    firm: firmA,
    practice: null,
    mark: 'firm',
    permissions: ['file.retention.manage'],
  },
  /** Reviews what the firm does: sets holds, and sees the ordinary documents. */
  reviewer: {
    account: uuid('fe'),
    firm: firmA,
    practice: null,
    mark: 'firm',
    permissions: ['file.hold.manage', 'file.view'],
  },
  /** Sets holds, and may open no document. */
  holder: {
    account: uuid('21'),
    firm: firmA,
    practice: null,
    mark: 'firm',
    permissions: ['file.hold.manage'],
  },
  /** Sets holds in the one practice assigned. */
  leader: {
    account: uuid('22'),
    firm: firmA,
    practice: a1,
    mark: 'assigned',
    permissions: ['file.hold.manage', 'file.view'],
  },
  /** Sets holds for the whole firm, and works for its second practice alone. */
  warden: {
    account: uuid('fb'),
    firm: firmA,
    practice: a2,
    mark: 'firm',
    permissions: ['file.hold.manage'],
  },
  /** The archivist and the reviewer of a firm that is suspended. */
  paused: {
    account: uuid('fc'),
    firm: firmC,
    practice: null,
    mark: 'firm',
    permissions: ['file.retention.manage', 'file.hold.manage'],
  },
  /** The archivist and the reviewer of another firm. */
  counterpart: {
    account: uuid('fa'),
    firm: firmB,
    practice: null,
    mark: 'firm',
    permissions: ['file.retention.manage', 'file.hold.manage', 'file.view'],
  },
  foreign: {
    account: uuid('e9'),
    firm: firmB,
    practice: null,
    mark: 'firm',
    permissions: ['file.view', 'feeschedule.view', 'playbook.view', 'coverage.answer.open'],
  },
} as const satisfies Record<string, One>;
export type Reader = keyof typeof readers;

/** A session token, invented here from a name. */
export const readerToken = (who: Reader): string =>
  createHash('sha256').update(`an invented reading of ${who}`).digest('base64url');

const everyone = Object.entries(readers) as [Reader, One][];
const permissions = [
  ...['file.view', 'file.classify.confirm', 'file.download', 'file.remove'],
  ...['feeschedule.view', 'coverage.answer.open', 'playbook.view'],
  ...['file.retention.manage', 'file.hold.manage'],
];

/** The firms of the uploads, and the people above in them, for an empty database. */
export const documentsSql = `${uploadsSql}
INSERT INTO identity.permission_key (name, permission_group)
VALUES ${permissions.map((name) => `('${name}', 'work')`).join(', ')};
INSERT INTO identity.permission
  (name, allows, permission_group, data_class, grantable, widest_scope, agent, release, state)
VALUES ${permissions.map((name) => `('${name}', 'invented', 'work', 'C4', 'yes', 'firm', false, 'r1', 'in_force')`).join(', ')};
${everyone
  .map(([who, { account, firm, practice, mark, permissions: held, also = {} }]) => {
    const pairs = [...held.map((name) => [name, mark]), ...Object.entries(also)];
    const hash = createHash('sha256').update(readerToken(who)).digest('hex');
    return `
INSERT INTO identity.account (id, firm_id, kind, state) VALUES ('${account}', '${firm}', 'firm_user', 'active');
INSERT INTO identity.role_key (code, side) VALUES ('${who}', 'firm');
INSERT INTO identity.role (code, name, version, release, state) VALUES ('${who}', '${who}', 1, 'r1', 'in_force');
INSERT INTO identity.role_permission (role_id, permission_id, scope_mark, second_person)
SELECT r.id, p.id, pair.mark, false
  FROM (VALUES ${pairs.map(([name = '', of = '']) => `('${name}', '${of}')`).join(', ')}) AS pair (name, mark)
  JOIN identity.role r ON r.code = '${who}'
  JOIN identity.permission p ON p.name = pair.name;
INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state)
VALUES ('${firm}', '${account}', 'firm_user', '${who}', 'firm', 'in_force');
INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
VALUES ('${firm}', '${account}', ${practice === null ? 'true, NULL' : `false, '${practice}'`}, 'in_force');
INSERT INTO identity.session
  (firm_id, account_id, identifier_hash, started_at, last_activity_at, last_authenticated_at, state)
VALUES ('${firm}', '${account}', decode('${hash}', 'hex'),
        clock_timestamp(), clock_timestamp(), clock_timestamp(), 'active');`;
  })
  .join('')}`;

export interface WantedPart {
  practice?: string | null;
  kind?: string | null;
  /** The mark, where it is not that of the kind. */
  restricted?: string | null;
  state?: string;
  fileStateOk?: boolean;
  /** How many practices one of no practice is of. */
  count?: number;
  /** The day from which the time it is kept is counted. */
  start?: string | null;
  firm?: string;
}
const restrictedOnes = [
  'coverage_answer',
  'insurer_contract',
  'fee_schedule',
  'schedule_confirmation',
];

/** A document as the tests put it there: its identifier and the statement that makes it. */
export function newPart({
  practice = a1,
  kind = null,
  restricted = kind !== null && restrictedOnes.includes(kind) ? kind : null,
  state = 'ready',
  fileStateOk = true,
  count = 0,
  start = null,
  firm = firmA,
}: WantedPart = {}): { sql: string; receipt: string } {
  const receipt = randomUUID();
  const hash = createHash('sha256').update(receipt).digest('hex');
  const orNull = (text: string | null): string => (text === null ? 'NULL' : `'${text}'`);
  const sql = `INSERT INTO files.received_file_live_key (id, firm_id, content_hash)
    VALUES ('${receipt}', '${firm}', '\\x01${hash}');
    INSERT INTO files.part (firm_id, practice_id, receipt_id, number, origin, received_at, received_file_hash,
                            content_hash, page_range, page_count, file_name, document_kind, restricted_kind,
                            file_state_ok, practice_count, retention_start, state)
    VALUES ('${firm}', ${orNull(practice)}, '${receipt}', 1, 'platform', '2027-01-15T12:00:00Z', '\\x01${hash}',
            '\\x${hash}', '[1]', 3, 'an invented name.pdf', ${orNull(kind)}, ${orNull(restricted)},
            ${String(fileStateOk)}, ${String(count)}, ${orNull(start)}, '${state}')`;
  return { sql, receipt };
}
