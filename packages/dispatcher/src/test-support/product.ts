import { createHash } from 'node:crypto';
import { rows, type Registry } from '@rcm/catalogue';
import { noteAdd, noteList, noteRead, registryOf } from './samples.ts';

const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;

export const [firmA, firmB, firmC] = [uuid('0a'), uuid('0b'), uuid('0c')] as const;
/** Two practices of the first firm, one of the second, and one of a firm that is suspended. */
export const [a1, a2, b1, c1] = [uuid('a1'), uuid('a2'), uuid('b1'), uuid('c1')] as const;
/** Two notes of `a1`, and one each of `a2` and `b1`. */
export const [note1, note2, noteOfA2, noteOfB1] = [
  uuid('f1'),
  uuid('f2'),
  uuid('f3'),
  uuid('f4'),
] as const;
/** The id of no note. */
export const noNote = uuid('ff');

export const people = {
  /** Holds both permissions on the practices assigned, which is `a1`. */
  worker: { account: uuid('d1'), firm: firmA, session: uuid('e1'), practice: a1, hasRole: true },
  /** The same on every practice of the firm. */
  manager: { account: uuid('d2'), firm: firmA, session: uuid('e2'), practice: null, hasRole: true },
  /** Is assigned to `a1` and holds no role. */
  visitor: { account: uuid('d3'), firm: firmA, session: uuid('e3'), practice: a1, hasRole: false },
  /** As the worker, until a test takes the practice away. */
  leaver: { account: uuid('d5'), firm: firmA, session: uuid('e5'), practice: a1, hasRole: true },
  /** As the worker, whose role a test takes away and gives back. */
  mover: { account: uuid('d6'), firm: firmA, session: uuid('e6'), practice: a1, hasRole: true },
  suspended: {
    account: uuid('d4'),
    firm: firmC,
    session: uuid('e4'),
    practice: null,
    hasRole: true,
  },
} as const;
export type Person = keyof typeof people;

/** A token as sign-in will make one. Invented here, from a name. */
export const tokenOf = (who: string): string =>
  createHash('sha256').update(`an invented session of ${who}`).digest('base64url');
const hashOf = (token: string): string => createHash('sha256').update(token).digest('hex');

const everyone = Object.entries(people);
const quoted = (value: string | null): string => (value === null ? 'NULL' : `'${value}'`);

/** Puts the actions of a registry into the database, as `rows` gives them. */
export const actionsInto = (registry: Registry): string =>
  rows(registry)
    .actions.map(
      ({ code, class: kind, detailKeys }) =>
        `INSERT INTO audit.action (code, class, detail_keys)
         VALUES ('${code}', '${kind}', '{${detailKeys.join(',')}}');`,
    )
    .join('\n');

export const fixture = `
INSERT INTO identity.firm (id, state, restricted_administration) VALUES
  ('${firmA}', 'active', false), ('${firmB}', 'active', false),
  ('${firmC}', 'suspended_contract', false);
INSERT INTO identity.practice (id, firm_id, state) VALUES
  ('${a1}', '${firmA}', 'active'), ('${a2}', '${firmA}', 'active'),
  ('${b1}', '${firmB}', 'active'), ('${c1}', '${firmC}', 'active');
INSERT INTO identity.account (id, firm_id, kind, state) VALUES
${everyone.map(([, { account, firm }]) => `('${account}', '${firm}', 'firm_user', 'active')`).join(', ')};
INSERT INTO identity.permission_key (name, permission_group)
VALUES ('sample.note.read', 'read'), ('sample.note.add', 'work');
INSERT INTO identity.permission
  (name, allows, permission_group, data_class, grantable, widest_scope, agent, release, state)
VALUES ('sample.note.read', 'invented', 'read', 'C3', 'yes', 'firm', false, 'r1', 'in_force'),
       ('sample.note.add', 'invented', 'work', 'C3', 'yes', 'firm', false, 'r1', 'in_force');
INSERT INTO identity.role_key (code, side) VALUES ('note_keeper', 'firm');
INSERT INTO identity.role (code, name, version, release, state)
VALUES ('note_keeper', 'note keeper', 1, 'r1', 'in_force');
INSERT INTO identity.role_permission (role_id, permission_id, scope_mark, second_person)
SELECT r.id, p.id, 'assigned', false FROM identity.role r, identity.permission p;
INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state) VALUES
${everyone
  .filter(([, { hasRole }]) => hasRole)
  .map(
    ([, { account, firm }]) =>
      `('${firm}', '${account}', 'firm_user', 'note_keeper', 'firm', 'in_force')`,
  )
  .join(', ')};
INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state) VALUES
${everyone
  .map(
    ([, { account, firm, practice }]) =>
      `('${firm}', '${account}', ${String(practice === null)}, ${quoted(practice)}, 'in_force')`,
  )
  .join(', ')};
INSERT INTO identity.session
  (id, firm_id, account_id, identifier_hash, started_at, last_activity_at, last_authenticated_at, state)
VALUES
${everyone
  .map(
    ([who, { account, firm, session }]) =>
      `('${session}', '${firm}', '${account}', decode('${hashOf(tokenOf(who))}', 'hex'),
        clock_timestamp(), clock_timestamp(), clock_timestamp(), 'active')`,
  )
  .join(', ')};
${actionsInto(registryOf(noteRead, noteAdd, noteList))}
INSERT INTO audit.record_type (code, of_practice) VALUES ('note', true);

CREATE SCHEMA sample;
GRANT USAGE ON SCHEMA sample TO rcm_application;
CREATE TABLE sample.note (
  id uuid PRIMARY KEY,
  firm_id uuid NOT NULL,
  practice_id uuid NOT NULL,
  body text NOT NULL CHECK (body <> ''),
  -- Looked at when the transaction ends, so that a commit can be refused.
  after_id uuid REFERENCES sample.note (id) DEFERRABLE INITIALLY DEFERRED,
  UNIQUE (firm_id, body)
);
INSERT INTO sample.note (id, firm_id, practice_id, body) VALUES
  ('${note1}', '${firmA}', '${a1}', 'the first note'),
  ('${note2}', '${firmA}', '${a1}', 'the second note'),
  ('${noteOfA2}', '${firmA}', '${a2}', 'a note of another practice'),
  ('${noteOfB1}', '${firmB}', '${b1}', 'a note of another firm');
ALTER TABLE sample.note ENABLE ROW LEVEL SECURITY;
ALTER TABLE sample.note FORCE ROW LEVEL SECURITY;
CREATE POLICY rcm_application_all ON sample.note TO rcm_application
  USING (firm_id = (SELECT platform.scope_firm())
         AND ((SELECT platform.scope_all())
              OR practice_id = ANY ((SELECT platform.scope_practices())::uuid[])));
GRANT SELECT, INSERT, UPDATE ON sample.note TO rcm_application;
`;
