import { createHash } from 'node:crypto';

/** What is asked of the server of a test. */
interface Server {
  sql: (database: string, text: string) => string;
}

export const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;
export const [firmA, firmB] = [uuid('0a'), uuid('0b')];
export const [a1, a2, b1] = [uuid('a1'), uuid('a2'), uuid('b1')];
/** One of all practices, one who has the first by name, and one of the other firm. */
export const [adminA, billerA, adminB] = [uuid('c1'), uuid('c2'), uuid('d1')];
export const [item1, item2] = [uuid('f3'), uuid('f4')];
export const note1 = uuid('f1');
export const subject = uuid('51');

/** The role that the tests connect as. */
export const role = 'rcm_application';

/**
 * No login may execute these yet. A test database gives them to the role of its tests, here
 * and nowhere else, until slice 11c brings the logins of the jobs with rights of their own.
 */
export const stepRights = `
GRANT EXECUTE ON FUNCTION platform.scope_begin_step, queue.extend, queue.step_finish,
  queue.step_retry, queue.step_fail, queue.job_stop TO ${role};`;

/**
 * What the work of a step reads of its firm. The policies of the role of the tests serve the
 * staff alone, so the scope of a job has its own here, which asks for its kind. Those of the
 * jobs' logins come with the modules that add operations for jobs (LD 202 point 4).
 */
export const stepReads = `
CREATE POLICY job_reads ON identity.firm FOR SELECT TO ${role}
  USING (id = (SELECT platform.scope_firm()) AND (SELECT platform.scope_kind()) = 'job');
CREATE POLICY job_reads ON identity.practice FOR SELECT TO ${role}
  USING (firm_id = (SELECT platform.scope_firm())
         AND ((SELECT platform.scope_all()) OR id = ANY ((SELECT platform.scope_practices())::uuid[]))
         AND (SELECT platform.scope_kind()) = 'job');`;

/** Two firms with their people, a step kind, words of an event, tables the role may write. */
export const fixture = `
INSERT INTO identity.firm (id, state, restricted_administration)
VALUES ('${firmA}', 'active', false), ('${firmB}', 'active', true);
INSERT INTO identity.practice (id, firm_id, state)
VALUES ('${a1}', '${firmA}', 'active'), ('${a2}', '${firmA}', 'active'), ('${b1}', '${firmB}', 'active');
INSERT INTO identity.account (id, firm_id, kind, state)
VALUES ('${adminA}', '${firmA}', 'firm_user', 'active'), ('${billerA}', '${firmA}', 'firm_user', 'active'),
       ('${adminB}', '${firmB}', 'firm_user', 'active');
INSERT INTO identity.permission_key (name, permission_group)
VALUES ('claim.read', 'read'), ('claim.work', 'work');
INSERT INTO identity.permission
  (name, allows, permission_group, data_class, grantable, widest_scope, agent, release, state)
SELECT name, 'invented', permission_group, 'C3', 'yes', 'firm', false, 'r1', 'in_force'
  FROM identity.permission_key;
INSERT INTO identity.role_key (code, side) VALUES ('biller', 'firm');
INSERT INTO identity.role (code, name, version, release, state)
VALUES ('biller', 'biller', 1, 'r1', 'in_force');
INSERT INTO identity.role_permission (role_id, permission_id, scope_mark, second_person)
SELECT r.id, p.id, CASE p.name WHEN 'claim.read' THEN 'firm' ELSE 'assigned' END, false
  FROM identity.role r, identity.permission p;
INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state)
VALUES ('${firmA}', '${billerA}', 'firm_user', 'biller', 'firm', 'in_force');
INSERT INTO identity.practice_assignment (firm_id, account_id, all_practices, practice_id, state)
VALUES ('${firmA}', '${adminA}', true, NULL, 'in_force'), ('${firmA}', '${billerA}', false, '${a1}', 'in_force'),
       ('${firmB}', '${adminB}', true, NULL, 'in_force');
INSERT INTO queue.step_kind (code, of, class, runtime, role, max_crashes, max_failures,
                             purpose_from, owner_table, owner_key, release)
VALUES ('sample.kind', 'firm', 'normal', 'none', 'job_normal', 5, 3, 'job', 'sample.note', 'id', 'a1b2c3d');
INSERT INTO audit.action (code, class, detail_keys) VALUES ('note.add', 'change', '{count}'), ('note.other', 'change', '{}');
INSERT INTO audit.record_type (code, of_practice) VALUES ('note', false);

CREATE SCHEMA sample;
GRANT USAGE ON SCHEMA sample TO ${role};
CREATE TABLE sample.note (id uuid PRIMARY KEY, firm_id uuid NOT NULL, body text NOT NULL);
CREATE TABLE sample.item (
  id uuid PRIMARY KEY,
  touched integer NOT NULL DEFAULT 0,
  -- Looked at when the transaction ends, so that a commit can be refused.
  note_id uuid REFERENCES sample.note (id) DEFERRABLE INITIALLY DEFERRED
);
GRANT SELECT, INSERT, UPDATE ON sample.note, sample.item TO ${role};
INSERT INTO sample.note (id, firm_id, body) VALUES ('${note1}', '${firmA}', 'first');
INSERT INTO sample.item (id) VALUES ('${item1}'), ('${item2}');
-- While a transaction of the step holds its envelope nobody else can take the lease away.
-- The transaction itself can, with the rights that this gives it.
CREATE FUNCTION sample.take_away(step uuid) RETURNS void LANGUAGE sql SECURITY DEFINER
BEGIN ATOMIC
  UPDATE queue.step SET lease_hash = sha256('of the next worker') WHERE id = take_away.step;
END;
CREATE FUNCTION sample.conflict() RETURNS void LANGUAGE plpgsql
AS $$ BEGIN RAISE EXCEPTION 'of the work' USING ERRCODE = 'serialization_failure'; END $$;
${stepRights}
${stepReads}`;

export interface Step {
  id: string;
  job: string;
}
export interface Taken extends Step {
  token: Buffer;
}
export interface Wanted {
  person?: string;
  /** Null for a job of all practices. */
  practices?: string[] | null;
  count?: number;
  failures?: number;
}

const firmOf = (person: string): string => (person === adminB ? firmB : firmA);

/** A job of a person with so many steps, which wait and are due. */
export function queued(
  server: Server,
  database: string,
  { person = billerA, practices = [a1], count = 1, failures = 0 }: Wanted = {},
): Step[] {
  const firm = firmOf(person);
  const job = server.sql(
    database,
    `INSERT INTO identity.job (firm_id, started_by, purpose, all_practices, practice_count, practices_resolved, state)
     VALUES ('${firm}', '${person}', 'sample.run_notes', ${String(practices === null)},
             ${String(practices?.length ?? 0)}, true, 'queued') RETURNING id`,
  );
  for (const practice of practices ?? []) {
    server.sql(
      database,
      `INSERT INTO identity.job_practice (firm_id, job_id, practice_id) VALUES ('${firm}', '${job}', '${practice}')`,
    );
  }
  return server
    .sql(
      database,
      `INSERT INTO queue.step (firm_id, job_id, class, runtime, step_kind, subject_kind, subject_id, step_key,
                               priority, due_at, crashes, failures, max_crashes, max_failures, state)
       SELECT '${firm}', '${job}', 'normal', 'none', 'sample.kind', 'sample', '${subject}',
              sha256(uuid_send(gen_random_uuid())), 5, now(), 0, ${String(failures)}, 5, 3, 'ready'
         FROM generate_series(1, ${String(count)}) RETURNING id`,
    )
    .split('\n')
    .map((id) => ({ id, job }));
}

/**
 * Takes what can be taken and gives back the lease of this step, or null when it was not
 * among it. Whatever else waited is taken too: what an earlier test left is of no use.
 */
export function taken(server: Server, database: string, { id, job }: Step): Taken | null {
  const row = server.sql(
    database,
    `SELECT encode(t.token, 'hex') FROM queue.take('normal', 'none', '{sample.kind}', 100, 1000) AS t
      WHERE t.id = '${id}'`,
  );
  return row === '' ? null : { id, job, token: Buffer.from(row, 'hex') };
}

/** One step of a job of its own, taken. */
export function leased(server: Server, database: string, wanted: Wanted = {}): Taken {
  const [step] = queued(server, database, wanted);
  const lease = step && taken(server, database, step);
  if (!lease) throw new Error('the step was not taken');
  return lease;
}

/** Whoever holds the lease holds it no more in the eyes of a take. */
export const runOut = (server: Server, database: string, id: string): string =>
  server.sql(
    database,
    `UPDATE queue.step SET lease_until = now() - interval '1 second' WHERE id = '${id}'`,
  );

/** The rows of a step and of its job as they stand, whole. */
export const rowsOf = (server: Server, database: string, { id, job }: Step): string =>
  server.sql(
    database,
    `SELECT to_jsonb(s) FROM queue.step AS s WHERE id = '${id}'
     UNION ALL SELECT to_jsonb(j) FROM identity.job AS j WHERE id = '${job}'`,
  );

/** Every form in which a token could be written down. */
export const formsOf = (token: Buffer): string[] => [
  token.toString('hex'),
  token.toString('base64'),
  token.toString('base64url'),
  token.toString('latin1'),
  createHash('sha256').update(token).digest('hex'),
  // As a buffer is printed.
  token
    .toString('hex')
    .replaceAll(/(..)(?=.)/g, '$1 ')
    .slice(0, 60),
];
