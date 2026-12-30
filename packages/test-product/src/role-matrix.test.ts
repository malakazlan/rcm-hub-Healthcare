import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { authorize, type Subject } from '@rcm/authorize';
import { access, type Operation, type Registry, type ScopeMark, type Target } from '@rcm/catalogue';
import { openDatabase, type Database, type Principal, type Transaction } from '@rcm/data';
import { startServer } from '@rcm/test-db';
import { bringRows, productPooler, tables } from './index.ts';
import { isReached, releasedDatabase, type Assigned, type Released } from './released.ts';

// That the roles which run are the matrix. What is expected comes from the released lists and
// from what a mark reaches, which `released.ts` states from the requirements: never from
// `authorize` or the database, which are held to it here. That the lists are the matrix is held
// by `roles.test.ts` of the catalogue, by their counts and their hash: what follows proves the
// opener, and the two that decide, against them.

const server = startServer();
let product: Released;
let db: Database | undefined;
after(async () => {
  await db?.end();
  server.stop();
});

const codes = access.permissions.map(({ name }) => name);
const firmRoles = access.roles.filter(({ side }) => side === 'firm').map(({ code }) => code);

interface Member {
  name: string;
  firm: string;
  roles: string[];
  assigned: Assigned;
  account: string;
  token: string;
}
const people: Member[] = [];
const member = (name: string): Member => {
  const found = people.find((one) => one.name === name);
  assert.ok(found, name);
  return found;
};

let firmA: string;
let firmB: string;
let [p1, p2, p3, archived, b1] = ['', '', '', '', ''];

/** The marks with which the roles give a permission. */
const marksOf = (roles: readonly string[], code: string): ScopeMark[] =>
  access.cells
    .filter(({ role, permission }) => permission === code && roles.includes(role))
    .map(({ mark }) => mark);
/** What the roles give together, each `<permission> <mark>` once, in the order of the names. */
const cellsOf = (...roles: string[]): string[] =>
  [
    ...new Set(
      access.cells
        .filter(({ role }) => roles.includes(role))
        .map(({ permission, mark }) => `${permission} ${mark}`),
    ),
  ].sort();

/** What `authorize` says of somebody who asks for one permission, in one word. */
type Word = 'allowed' | 'permission' | 'scope';
const wanted = (who: Pick<Member, 'roles' | 'assigned'>, code: string, target: Target): Word => {
  const marks = marksOf(who.roles, code);
  if (marks.length === 0) return 'permission';
  const place = 'firm' in target ? 'firm' : target.practices;
  return isReached(marks, who.assigned, place) ? 'allowed' : 'scope';
};

/** An operation that asks for one permission and has nothing else to refuse for. */
function asking(code: string): { registry: Registry; operation: Operation } {
  const asked: Partial<Operation> = {
    ...{ name: 'sample.asks', permission: code, callers: ['session'], runsIn: ['active'] },
    freshness: 'none',
  };
  const operation = asked as Operation;
  const registry = { find: () => operation } as Partial<Registry> as Registry;
  return { registry, operation };
}
const madeFor = new Map(codes.map((code) => [code, asking(code)]));
function word(subject: Subject, code: string, target: Target): string {
  const made = madeFor.get(code);
  assert.ok(made);
  const verdict = authorize({ ...made, caller: 'session', subject, target });
  return verdict.allowed ? 'allowed' : verdict.reason;
}

const inScope = async <T>(token: string, work: (tx: Transaction) => Promise<T>): Promise<T> => {
  const answer = await db?.inScope(token, work);
  assert.ok(answer?.opened, 'the scope opens');
  return answer.value;
};
const principalOf = (token: string): Promise<Principal> =>
  inScope(token, (tx) => Promise.resolve(tx.principal));
const pairsOf = ({ permissions }: Principal): string[] =>
  permissions.map(({ name, mark }) => `${name} ${mark}`).sort();

/** The places that both sides can be asked about: a practice, or the firm as null. */
const places = (): Record<string, string | null> => ({ P1: p1, P2: p2, B1: b1, firm: null });
const targetOf = (place: string | null): Target =>
  place === null ? { firm: true } : { practices: [place] };

/** What the opener and the database answered, for each person. */
interface Answered {
  principal: Principal;
  /** Of `scope_reaches`, under `<code> <place>`. */
  reached: Map<string, boolean>;
}
const answered = new Map<string, Answered>();
const answersOf = (name: string): Answered => {
  const found = answered.get(name);
  assert.ok(found, name);
  return found;
};
const ask = (token: string): Promise<Answered> =>
  inScope(token, async (tx) => {
    const named = Object.entries(places());
    const rows = await tx.query<{ code: string; place: string; reaches: boolean }>(
      `SELECT code, place.name AS place, platform.scope_reaches(code, place.id) AS reaches
         FROM unnest($1::text[]) AS code,
              unnest($2::text[], $3::uuid[]) AS place (name, id)`,
      [codes, named.map(([name]) => name), named.map(([, id]) => id)],
    );
    return {
      principal: tx.principal,
      reached: new Map(rows.map(({ code, place, reaches }) => [`${code} ${place}`, reaches])),
    };
  });

before(async () => {
  product = await releasedDatabase(server);
  const a = product.firm('active', 'active', 'active', 'archived');
  const b = product.firm('active');
  [firmA, firmB] = [a.id, b.id];
  [p1 = '', p2 = '', p3 = '', archived = ''] = a.practices;
  [b1 = ''] = b.practices;
  const add = (name: string, firm: string, roles: string[], assigned: Assigned): void => {
    people.push({ name, firm, roles, assigned, ...product.person(firm, roles, assigned) });
  };
  for (const role of firmRoles) add(role, firmA, [role], [p1]);
  add('manager of every practice', firmA, ['manager'], 'every');
  add('biller and team lead', firmA, ['biller', 'team_lead'], [p1]);
  add('all nine roles', firmA, firmRoles, [p1]);
  add('manager without a practice', firmA, ['manager'], []);
  add('without a role', firmA, [], [p1]);
  add('manager of firm B', firmB, ['manager'], [b1]);
  add('all nine roles of firm B', firmB, firmRoles, 'every');
  // A setting of the firm and of two practices, and one of the other firm. Whom each invites.
  server.sql(
    product.database,
    `INSERT INTO identity.location_setting
       (firm_id, level, practice_id, matter, allowed, state, version) VALUES
     ('${firmA}', 'firm', NULL, 'viewing', false, 'in_force', 1),
     ('${firmA}', 'practice', '${p1}', 'viewing', false, 'in_force', 1),
     ('${firmA}', 'practice', '${p2}', 'viewing', false, 'in_force', 1),
     ('${firmB}', 'firm', NULL, 'viewing', false, 'in_force', 1);
     INSERT INTO identity.invitation
       (firm_id, email_address, account_kind, invited_by, state, expires_at)
     SELECT firm_id, id || '@sample.example', 'firm_user', id, 'pending', now()
       FROM identity.account`,
  );
  const pooler = await productPooler(server);
  db = openDatabase({
    connectionString: pooler.url(product.database, 'rcm_application'),
    tables,
    connections: 1,
  });
  for (const { name, token } of people) answered.set(name, await ask(token));
});

test('role matrix: the opener gives a person exactly the cells of the roles held [FR-P2-021, SR-P2-052]', () => {
  assert.equal(people.length, 16);
  const counts: Record<string, number> = {};
  for (const { name, firm, roles, assigned, account } of people) {
    const { principal } = answersOf(name);
    assert.deepEqual(pairsOf(principal), cellsOf(...roles), name);
    assert.deepEqual(
      [principal.accountId, principal.firmId, principal.everyPractice, principal.practices],
      [account, firm, assigned === 'every', assigned === 'every' ? [] : assigned],
      name,
    );
    if (!firmRoles.includes(name)) continue;
    for (const { mark } of principal.permissions) counts[mark] = (counts[mark] ?? 0) + 1;
  }
  // Counted in the matrix of the requirements, in the nine columns of the firm.
  assert.deepEqual(counts, {
    ...{ own: 61, team: 8, assigned: 347, assigned_listed_kinds: 4, firm: 100 },
    emergency_grant: 9,
  });
});

test('role matrix: the database reaches with each permission what its mark says [FR-P2-021, SR-P2-052, SR-P2-057]', (t) => {
  const wrong: string[] = [];
  const reached: Record<string, number> = {};
  let cases = 0;
  for (const who of people) {
    const { reached: answers } = answersOf(who.name);
    assert.equal(answers.size, codes.length * 4, who.name);
    for (const [place, id] of Object.entries(places())) {
      for (const code of codes) {
        cases += 1;
        const reaches = answers.get(`${code} ${place}`);
        const should = wanted(who, code, targetOf(id)) === 'allowed';
        if (reaches !== should) wrong.push(`${who.name}: ${code} on ${place}: ${String(reaches)}`);
        if (firmRoles.includes(who.name) && reaches === true) {
          reached[place] = (reached[place] ?? 0) + 1;
        }
      }
    }
  }
  assert.deepEqual(wrong, []);
  assert.equal(cases, 16 * 253 * 4);
  // By hand from the counts of the marks: 347 of assigned practices and 100 of the firm. The
  // last hold for the practice of another firm too, because `scope_reaches` does not ask whose
  // it is: the policy or the function of a row compares its firm with `platform.scope_firm()`.
  assert.deepEqual(reached, { P1: 447, P2: 100, B1: 100, firm: 100 });
  t.diagnostic(`${String(cases)} cases of scope_reaches`);
});

test('role matrix: authorize answers for each permission what its mark says, and why not [FR-P2-021, SR-P2-050]', (t) => {
  const targets: Record<string, Target> = {
    P1: { practices: [p1] },
    P2: { practices: [p2] },
    'P1 and P2': { practices: [p1, p2] },
    firm: { firm: true },
  };
  const wrong: string[] = [];
  const words: Record<string, number> = {};
  let cases = 0;
  for (const who of people) {
    const { principal } = answersOf(who.name);
    for (const [place, target] of Object.entries(targets)) {
      for (const code of codes) {
        cases += 1;
        const said = word(principal, code, target);
        const should = wanted(who, code, target);
        if (said !== should) wrong.push(`${who.name}: ${code} on ${place}: ${said}, not ${should}`);
        words[said] = (words[said] ?? 0) + 1;
      }
    }
  }
  assert.deepEqual(wrong, []);
  assert.equal(cases, 16 * 253 * 4);
  assert.deepEqual(Object.keys(words).sort(), ['allowed', 'permission', 'scope']);
  t.diagnostic(`${String(cases)} cases of authorize: ${JSON.stringify(words)}`);
});

test('role matrix: authorize and the database never differ [FR-P2-021, SR-P2-052, SR-P2-057]', () => {
  const differs: string[] = [];
  let cases = 0;
  for (const { name } of people) {
    const { principal, reached } = answersOf(name);
    for (const [place, id] of Object.entries(places())) {
      for (const code of codes) {
        cases += 1;
        const said = word(principal, code, targetOf(id));
        const reaches = reached.get(`${code} ${place}`);
        if ((said === 'allowed') !== reaches) {
          differs.push(`${name}: ${code} on ${place}: ${said}, and ${String(reaches)}`);
        }
      }
    }
  }
  assert.deepEqual(differs, []);
  assert.equal(cases, 16 * 253 * 4);
});

test('role matrix: every practice is every practice and not the firm, and an archived one counts [FR-P2-021]', async () => {
  const every = answersOf('manager of every practice').principal;
  // Held by the manager for assigned practices alone.
  assert.deepEqual(marksOf(['manager'], 'file.view'), ['assigned']);
  for (const practices of [[p1], [p2], [p3], [p1, p2, p3]]) {
    assert.equal(word(every, 'file.view', { practices }), 'allowed');
  }
  assert.equal(word(every, 'file.view', { firm: true }), 'scope');

  // The opener does not ask for the state of a practice: what may still be done in one is the
  // operation's to say.
  const principal = await principalOf(product.person(firmA, ['manager'], [archived]).token);
  assert.deepEqual(principal.practices, [archived]);
  assert.equal(word(principal, 'file.view', { practices: [archived] }), 'allowed');
});

/** The constraint that refuses a statement of the superuser. */
const refusalOf = (text: string): string => {
  try {
    server.sql(product.database, text);
  } catch (error) {
    return /constraint "(\w+)"/.exec(String(error))?.[1] ?? String(error);
  }
  return 'nothing';
};

test('role matrix: a role of another side is not granted to staff, and opens nothing [FR-P2-021, SR-P2-052]', async () => {
  const { account, token } = product.person(firmA, [], [p1]);
  const grant = (to: string, kind: string, role: string, side: string): string =>
    `INSERT INTO identity.role_grant (firm_id, account_id, account_kind, role_code, role_side, state)
     VALUES ('${firmA}', '${to}', '${kind}', '${role}', '${side}', 'in_force')`;
  const others = access.roles.filter(({ side }) => side !== 'firm');
  assert.equal(others.length, 5);
  // As it is, and passed off as a role of the firm. The names tell which rule of the table
  // refused: staff hold roles of the firm's side, and a role is of its own side.
  const refused = others.flatMap(({ code, side }) => [
    refusalOf(grant(account, 'firm_user', code, side)),
    refusalOf(grant(account, 'firm_user', code, 'firm')),
  ]);
  assert.deepEqual(
    refused,
    others.flatMap(() => ['role_grant_check', 'role_grant_role_code_role_side_fkey']),
  );
  // Nor is somebody passed off as a client, to whom no role of an operator is granted either.
  assert.equal(
    refusalOf(grant(account, 'client_user', 'client_user', 'client')),
    'role_grant_firm_id_account_id_account_kind_fkey',
  );
  assert.equal(
    refusalOf(grant(account, 'client_user', 'support', 'operator')),
    'role_grant_role_side_check',
  );
  assert.deepEqual(pairsOf(await principalOf(token)), []);

  // Someone of a client holds the role, and no opener is there for them.
  const client = product.person(firmA, [], []);
  server.sql(
    product.database,
    `UPDATE identity.account SET kind = 'client_user' WHERE id = '${client.account}';
     ${grant(client.account, 'client_user', 'client_user', 'client')}`,
  );
  assert.deepEqual(await db?.inScope(client.token, () => Promise.resolve()), { opened: false });

  // Were they let in with their cells, they would reach what the marks say and no more.
  let cases = 0;
  const reaching: Record<string, number> = {};
  for (const { code: role } of others) {
    const who = { roles: [role], assigned: [p1] };
    const subject: Subject = {
      ...{ firmId: firmA, firmState: 'active', everyPractice: false, practices: [p1] },
      permissions: access.cells
        .filter((cell) => cell.role === role)
        .map(({ permission, mark }) => ({ name: permission, mark })),
    };
    for (const target of [{ practices: [p1] }, { practices: [p2] }, { firm: true as const }]) {
      for (const code of codes) {
        cases += 1;
        const said = word(subject, code, target);
        assert.equal(said, wanted(who, code, target), `${role}: ${code}`);
        if (said === 'allowed') reaching[role] = (reaching[role] ?? 0) + 1;
      }
    }
  }
  assert.equal(cases, 5 * 253 * 3);
  // The six permissions that a client user holds for the practices named for them.
  assert.deepEqual(reaching, { client_user: 6 });
});

interface Held {
  id: string;
  firm: string;
  practice: string | null;
}
/** The rows that the superuser sees, whom no policy stops. */
const rowsIn = (table: string, firm = 'firm_id', practice = 'NULL'): Held[] =>
  JSON.parse(
    server.sql(
      product.database,
      `SELECT json_agg(json_build_object('id', id, 'firm', ${firm}, 'practice', ${practice}))
         FROM identity.${table}`,
    ),
  ) as Held[];
const idsRead = async (token: string, table: string): Promise<string[]> => {
  const rows = await inScope(token, (tx) =>
    tx.query<{ id: string }>(`SELECT id FROM identity.${table}`),
  );
  return rows.map(({ id }) => id).sort();
};

/** The tables whose rows ask for a permission, with it and the practice of a row. */
const gates = [
  ['role_grant', 'user.role.assign', 'NULL'],
  ['practice_assignment', 'practice.assign', 'practice_id'],
  ['location_setting', 'firm.location.manage', 'practice_id'],
  ['invitation', 'user.invite', 'NULL'],
] as const;

test('role matrix: a table that asks for a permission is read by the roles that hold it [FR-P2-021, SR-P2-052, SR-P2-057]', async () => {
  // Every table that is declared so is among them.
  assert.deepEqual(
    tables
      .flatMap(({ name, shape }) => (shape.by === 'firm' ? [`${name} ${shape.permission}`] : []))
      .sort(),
    gates.map(([table, code]) => `identity.${table} ${code}`).sort(),
  );
  for (const [table, code, practice] of gates) {
    const rows = rowsIn(table, 'firm_id', practice);
    const readers: string[] = [];
    for (const who of people) {
      const read = await idsRead(who.token, table);
      const own = rows.filter(
        (row) => row.firm === who.firm && wanted(who, code, targetOf(row.practice)) === 'allowed',
      );
      assert.deepEqual(read, own.map(({ id }) => id).sort(), `${who.name}: ${table}`);
      if (read.length > 0) readers.push(who.name);
    }
    // By hand: the matrix gives each of the four to the firm administrator alone, and for the
    // firm. No released role holds one for assigned practices, so what that mark reads in the
    // two tables whose rows are of a practice is held by `identity.test.ts` of the schema.
    assert.deepEqual(
      readers,
      ['firm_administrator', 'all nine roles', 'all nine roles of firm B'],
      table,
    );
  }
});

test('role matrix: what is taken away is gone at the next request [ST-P2-007]', async () => {
  const { account, token } = product.person(firmA, ['biller', 'team_lead'], [p1, p2]);
  const end = (table: string, which: string, of = account): void => {
    server.sql(
      product.database,
      `UPDATE identity.${table} SET state = 'ended', ended_at = now()
        WHERE account_id = '${of}' AND ${which}`,
    );
  };
  const held = async (): Promise<[string[], string[]]> => {
    const principal = await principalOf(token);
    return [pairsOf(principal), [...principal.practices].sort()];
  };
  const both = [p1, p2].sort();
  assert.deepEqual(await held(), [cellsOf('biller', 'team_lead'), both]);
  end('role_grant', "role_code = 'team_lead'");
  assert.deepEqual(await held(), [cellsOf('biller'), both]);
  end('practice_assignment', `practice_id = '${p1}'`);
  assert.deepEqual(await held(), [cellsOf('biller'), [p2]]);
  assert.equal(word(await principalOf(token), 'file.view', { practices: [p1] }), 'scope');
  end('role_grant', "role_code = 'biller'");
  end('practice_assignment', `practice_id = '${p2}'`);
  assert.deepEqual(await held(), [[], []]);

  const everywhere = product.person(firmA, ['biller'], 'every');
  const onP1 = async (): Promise<[boolean, string]> => {
    const principal = await principalOf(everywhere.token);
    return [principal.everyPractice, word(principal, 'file.view', { practices: [p1] })];
  };
  assert.deepEqual(await onP1(), [true, 'allowed']);
  end('practice_assignment', 'all_practices', everywhere.account);
  assert.deepEqual(await onP1(), [false, 'scope']);
});

test('role matrix: without a role nothing opens, and without a practice only what is of the firm [ST-P2-002]', () => {
  const nobody = answersOf('without a role');
  assert.deepEqual(nobody.principal.permissions, []);
  assert.deepEqual(nobody.principal.practices, [p1]);
  assert.ok([...nobody.reached.values()].every((reaches) => !reaches));

  const manager = answersOf('manager without a practice');
  assert.equal(manager.principal.permissions.length, 159);
  assert.deepEqual(manager.principal.practices, []);
  const ofTheFirm = codes.filter((code) => marksOf(['manager'], code).includes('firm'));
  assert.equal(ofTheFirm.length, 29);
  for (const place of Object.keys(places())) {
    const reached = codes.filter((code) => manager.reached.get(`${code} ${place}`));
    assert.deepEqual(reached, ofTheFirm, place);
  }
});

test('role matrix: nobody reads a row of the other firm, whatever they hold in their own [FR-P2-021, SR-P2-025]', async () => {
  for (const table of ['firm', 'practice', ...gates.map(([name]) => name)]) {
    const rows = rowsIn(table, table === 'firm' ? 'id' : 'firm_id');
    for (const { name, firm, token } of people) {
      const others = rows.filter((row) => row.firm !== firm).map(({ id }) => id);
      assert.ok(others.length > 0, table);
      const read = await idsRead(token, table);
      assert.deepEqual(
        read.filter((id) => others.includes(id)),
        [],
        `${name}: ${table}`,
      );
    }
  }
  assert.deepEqual(await idsRead(member('manager of firm B').token, 'practice'), [b1]);

  // `authorize` is told no firm but that of the person, and compares it with nothing: a practice
  // is outside by the list of the person alone. A permission of the firm passes it for a practice
  // of the other firm, whose rows are then kept by the policies above.
  const { principal } = answersOf('manager of firm B');
  assert.equal(principal.firmId, firmB);
  for (const code of codes) {
    const marks = marksOf(['manager'], code);
    const should = marks.length === 0 ? 'permission' : marks.includes('firm') ? 'allowed' : 'scope';
    assert.equal(word(principal, code, { practices: [p1] }), should, code);
  }
});

test('role matrix: the lists of this build are released, once more changes nothing, and an old role gives nothing [FR-P2-021, SR-P2-052]', async () => {
  const lists = ['permission_key', 'permission', 'role_key', 'role', 'role_permission'];
  /** How many rows, and what they hold with the transaction that wrote each. */
  const held = (): string[][] =>
    lists.map((table) =>
      server
        .sql(
          product.database,
          `SELECT count(*), md5(string_agg(t.xmin || t::text, ',' ORDER BY t::text))
             FROM identity.${table} AS t`,
        )
        .split('|'),
    );
  const first = held();
  assert.deepEqual(
    first.map(([count]) => count),
    ['253', '253', '14', '14', '592'],
  );
  const release = (cells = access.cells): Promise<void> =>
    bringRows(server, product.database, {
      ...{ operations: [], actions: [] },
      access: { ...access, cells },
    });
  await release();
  assert.deepEqual(held(), first);

  // A release that changes a role leaves its old version there, and nobody holds that one.
  const { token } = member('biller');
  const ofBiller = async (): Promise<string[]> => pairsOf(await principalOf(token));
  await release(access.cells.filter(({ role, mark }) => role !== 'biller' || mark !== 'assigned'));
  assert.deepEqual(
    await ofBiller(),
    cellsOf('biller').filter((pair) => !pair.endsWith(' assigned')),
  );
  await release();
  assert.deepEqual(await ofBiller(), cellsOf('biller'));
});

test('role matrix: a scope opens and is judged within the time of a request [NF-P2-01]', async (t) => {
  const { token } = member('manager of every practice');
  const times: number[] = [];
  for (let run = 0; run < 200; run += 1) {
    const start = performance.now();
    const said = await inScope(token, (tx) =>
      Promise.resolve(word(tx.principal, 'file.view', { practices: [p1] })),
    );
    times.push(performance.now() - start);
    assert.equal(said, 'allowed');
  }
  times.sort((one, other) => one - other);
  const at = (share: number): number => times[Math.floor(times.length * share)] ?? NaN;
  t.diagnostic(`median ${at(0.5).toFixed(2)} ms, 95th ${at(0.95).toFixed(2)} ms of 200`);
  // The product promises 10 ms. A machine that runs other suites beside this one has more.
  assert.ok(at(0.5) <= 25, `the median is ${at(0.5).toFixed(2)} ms`);
});
