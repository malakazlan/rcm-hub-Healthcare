import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { DatabaseError, openDatabase, type Database, type Transaction } from '@rcm/data';
import { startServer, type Pooler } from '@rcm/test-db';
import { productDatabase, productPooler, tables } from '@rcm/test-product';
import { claim, inputHash, settle, unsettled, type Asked, type Claimed } from './index.ts';

const server = startServer();
let name: string;
let pooler: Pooler;
let db: Database;
after(async () => {
  await db.end();
  server.stop();
});

const uuid = (tail: string): string => `0193a000-0000-7000-8000-0000000000${tail}`;
const firmA = uuid('0a');
const firmB = uuid('0b');
const people = {
  first: { account: uuid('c1'), firm: firmA },
  second: { account: uuid('c2'), firm: firmA },
  elsewhere: { account: uuid('d1'), firm: firmB },
} as const;
type Person = keyof typeof people;

/** A session token, invented here from a name. */
const tokenOf = (who: string): string =>
  createHash('sha256').update(`an invented session of ${who}`).digest('base64url');
const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

before(async () => {
  name = await productDatabase(server);
  const all = Object.entries(people);
  server.sql(
    name,
    `INSERT INTO identity.firm (id, state, restricted_administration)
     VALUES ('${firmA}', 'active', false), ('${firmB}', 'active', false);
     INSERT INTO identity.account (id, firm_id, kind, state) VALUES
     ${all.map(([, { account, firm }]) => `('${account}', '${firm}', 'firm_user', 'active')`).join(', ')};
     INSERT INTO identity.session
       (firm_id, account_id, identifier_hash, started_at, last_activity_at, last_authenticated_at, state)
     VALUES
     ${all
       .map(
         ([who, { account, firm }]) =>
           `('${firm}', '${account}', decode('${sha256(tokenOf(who))}', 'hex'),
             clock_timestamp(), clock_timestamp(), clock_timestamp(), 'active')`,
       )
       .join(', ')};
     CREATE SCHEMA sample;
     GRANT USAGE ON SCHEMA sample TO rcm_application;
     CREATE TABLE sample.note (id uuid PRIMARY KEY DEFAULT uuidv7(), firm_id uuid NOT NULL, body text NOT NULL);
     GRANT SELECT, INSERT ON sample.note TO rcm_application;`,
  );
  pooler = await productPooler(server);
  db = openDatabase({
    connectionString: pooler.url(name, 'rcm_application'),
    tables,
    connections: 10,
  });
});

/** The value of an opening that must have opened. */
async function inside<T>(who: Person, work: (tx: Transaction) => Promise<T>): Promise<T> {
  const answer = await db.inScope(tokenOf(who), work);
  assert.ok(answer.opened, `${who} did not open`);
  return answer.value;
}
/** The kind and code of the error of the database a promise is refused with. */
async function refused(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof DatabaseError) return `${error.kind} ${String(error.code)}`;
    throw error;
  }
  return assert.fail('it was not refused');
}
const write = (tx: Transaction, body: string): Promise<unknown[]> =>
  tx.query('INSERT INTO sample.note (firm_id, body) VALUES ($1, $2)', [tx.principal.firmId, body]);
const notes = (body: string): number =>
  Number(server.sql(name, `SELECT count(*) FROM sample.note WHERE body = '${body}'`));
/** The rows of a key, as the superuser reads them. */
const rowsOf = (key: string): number =>
  Number(
    server.sql(
      name,
      `SELECT count(*) FROM platform.request_key WHERE key_hash = decode('${sha256(key)}', 'hex')`,
    ),
  );

const asking = (more: Partial<Asked> = {}): Asked => ({
  operation: 'note.add',
  key: randomUUID(),
  input: { body: 'invented' },
  ...more,
});
const made = { note: uuid('f1'), version: 1 };
const done = { is: 'done', outcome: 'added', made } as const;

/** A change as the dispatcher will run it: claimed, then its effect, then settled. */
async function act(tx: Transaction, asked: Asked): Promise<Claimed> {
  const claimed = await claim(tx, asked);
  if (claimed.is === 'new') {
    await write(tx, asked.key);
    await settle(tx, asked, { outcome: 'added', made });
  }
  return claimed;
}
const send = (asked: Asked, who: Person = 'first'): Promise<Claimed> =>
  inside(who, (tx) => act(tx, asked));

/** A promise and the function that keeps it. */
function signal(): { given: Promise<void>; give: () => void } {
  let give = (): void => undefined;
  const given = new Promise<void>((resolve) => {
    give = resolve;
  });
  return { given, give };
}
/** Asks the server, on the transaction that is waited for, until another one waits for it. */
async function untilWaitedFor(tx: Transaction): Promise<void> {
  const end = performance.now() + 5000;
  while (performance.now() < end) {
    const [row] = await tx.query<{ waiting: number }>(
      `SELECT count(*)::int AS waiting FROM pg_catalog.pg_locks
        WHERE locktype = 'transactionid' AND NOT granted`,
    );
    if ((row?.waiting ?? 0) > 0) return;
  }
  assert.fail('no transaction waits for this one');
}

test('keys: a change sent twice, in turn, has one effect [ADR-040]', async () => {
  const asked = asking();
  assert.deepEqual(await send(asked), { is: 'new' });
  assert.equal(notes(asked.key), 1);
  // Again and again: the first answer, and nothing to settle.
  assert.deepEqual(await send(asked), done);
  assert.deepEqual(await send(asked), done);
  assert.equal(notes(asked.key), 1);
  assert.equal(rowsOf(asked.key), 1);
  // Inside one transaction too, once it is settled.
  const other = asking();
  await inside('first', async (tx) => {
    assert.deepEqual(await act(tx, other), { is: 'new' });
    assert.deepEqual(await act(tx, other), done);
  });
  assert.equal(notes(other.key), 1);
});

test('keys: a change sent twice at once has one effect [ADR-040]', async () => {
  // The first commits while the second waits for it: the second gets its answer.
  const waited = asking();
  const isClaimed = signal();
  const first = inside('first', async (tx) => {
    const claimed = await act(tx, waited);
    isClaimed.give();
    await untilWaitedFor(tx);
    return claimed;
  });
  await isClaimed.given;
  assert.deepEqual(await send(waited), done);
  assert.deepEqual(await first, { is: 'new' });
  assert.equal(notes(waited.key), 1);

  // The same, with other content in the second.
  const changed = asking();
  const isHeld = signal();
  const holder = inside('first', async (tx) => {
    await act(tx, changed);
    isHeld.give();
    await untilWaitedFor(tx);
  });
  await isHeld.given;
  assert.deepEqual(await send({ ...changed, input: { body: 'another' } }), { is: 'reused' });
  await holder;

  // Many at one moment: one is new, and whatever the others are told, nothing is done twice.
  const crowd = asking();
  const answers = await Promise.all(Array.from({ length: 12 }, () => send(crowd)));
  assert.equal(answers.filter(({ is }) => is === 'new').length, 1);
  assert.ok(answers.every(({ is }) => is === 'new' || is === 'done' || is === 'running'));
  assert.equal(notes(crowd.key), 1);
});

test('keys: a change whose twin stays open is told so, and its own transaction goes on [ADR-040]', async () => {
  const asked = asking();
  const [isClaimed, mayEnd] = [signal(), signal()];
  const first = inside('first', async (tx) => {
    await act(tx, asked);
    isClaimed.give();
    await mayEnd.given;
  });
  await isClaimed.given;
  const other = asking();
  try {
    await inside('first', async (tx) => {
      assert.deepEqual(await claim(tx, asked), { is: 'running' });
      // The refused insert was undone alone: this transaction still writes, and commits.
      assert.deepEqual(await act(tx, other), { is: 'new' });
    });
  } finally {
    mayEnd.give();
    await first;
  }
  assert.equal(notes(other.key), 1);
  assert.deepEqual(await send(other), done);
  assert.deepEqual(await send(asked), done);
  assert.equal(notes(asked.key), 1);
});

test('keys: a change whose twin is undone while it waits is new [ADR-040]', async () => {
  const asked = asking();
  const isClaimed = signal();
  const stop = new Error('the first is undone');
  const first = assert.rejects(
    inside('first', async (tx) => {
      await act(tx, asked);
      isClaimed.give();
      await untilWaitedFor(tx);
      throw stop;
    }),
    stop,
  );
  await isClaimed.given;
  assert.deepEqual(await send(asked), { is: 'new' });
  await first;
  assert.equal(notes(asked.key), 1);
  assert.equal(rowsOf(asked.key), 1);
});

test('keys: a key that comes back with other content is refused [ADR-040]', async () => {
  const input = { amount: 1, to: { lines: [{ code: 'x', count: 2 }], note: null } };
  const asked = asking({ input });
  assert.deepEqual(await send(asked), { is: 'new' });
  const others: Partial<Asked>[] = [
    { input: { ...input, amount: 2 } },
    { input: { ...input, amount: '1' } },
    { input: { ...input, to: { ...input.to, lines: [{ code: 'x', count: 3 }] } } },
    { input: { ...input, to: { lines: input.to.lines } } },
    { input: { ...input, more: false } },
    { operation: 'note.change' },
  ];
  for (const other of others) {
    assert.deepEqual(await send({ ...asked, ...other }), { is: 'reused' }, JSON.stringify(other));
  }
  assert.equal(notes(asked.key), 1);
  // Any other refusal of the row is no key that came back: it stays the error it is.
  assert.equal(await refused(send({ ...asked, operation: 'Note' })), 'check 23514');
  // The same content with its fields in another order, at every depth, is the same request.
  const turned = { to: { note: null, lines: [{ count: 2, code: 'x' }] }, amount: 1.0 };
  assert.deepEqual(await send({ ...asked, input: turned }), done);

  // Either of the two that differs is enough: the operation is compared for itself.
  server.sql(
    name,
    `UPDATE platform.request_key SET operation = 'note.other'
      WHERE key_hash = decode('${sha256(asked.key)}', 'hex')`,
  );
  assert.deepEqual(await send(asked), { is: 'reused' });
});

test('keys: an act that was undone leaves no key, and runs again [ADR-040]', async () => {
  const asked = asking();
  const stop = new Error('the act fails after its work');
  await assert.rejects(
    inside('first', async (tx) => {
      assert.deepEqual(await act(tx, asked), { is: 'new' });
      throw stop;
    }),
    stop,
  );
  assert.equal(notes(asked.key), 0);
  assert.equal(rowsOf(asked.key), 0);
  assert.deepEqual(await send(asked), { is: 'new' });
  assert.equal(notes(asked.key), 1);
});

test('keys: the table holds no key and nothing to guess one with [ADR-040]', async () => {
  const content = 'an invented text of the input';
  const asked = Array.from({ length: 10 }, () => asking({ input: { body: content } }));
  for (const one of asked) assert.deepEqual(await send(one), { is: 'new' });
  const whole = server.sql(name, 'SELECT t::text FROM platform.request_key t');
  assert.ok(whole.split('\n').length >= 10);
  for (const { key } of asked) {
    for (const trace of [key, key.replaceAll('-', ''), Buffer.from(key).toString('hex')]) {
      assert.ok(!whole.includes(trace), 'a key is in the table');
    }
    assert.ok(whole.includes(sha256(key)), 'its hash is');
  }
  // Nor the content: not as text, and not as a hash that anybody could make from a guess.
  const canonical = `{"body":"${content}"}`;
  for (const trace of [
    content,
    Buffer.from(content).toString('hex'),
    sha256(canonical),
    sha256(`note.add\0${canonical}`),
  ]) {
    assert.ok(!whole.includes(trace), 'the content can be known from the table');
  }
  // The same content under ten keys gives ten hashes; each row holds two, of 32 bytes.
  const hashes = asked.map(({ key }) => `decode('${sha256(key)}', 'hex')`).join(', ');
  assert.equal(
    server.sql(
      name,
      `SELECT count(DISTINCT input_hash), min(length(key_hash)), max(length(key_hash)),
              min(length(input_hash)), max(length(input_hash))
         FROM platform.request_key WHERE key_hash IN (${hashes})`,
    ),
    '10|32|32|32|32',
  );
  assert.equal(
    server.sql(
      name,
      `SELECT string_agg(column_name, ' ' ORDER BY ordinal_position) FROM information_schema.columns
        WHERE table_schema = 'platform' AND table_name = 'request_key'`,
    ),
    'firm_id account_id key_hash operation input_hash outcome made created_at',
  );
});

test('keys: a key of one account means nothing to another, nor to another firm [ADR-002]', async () => {
  const asked = asking();
  for (const who of ['first', 'second', 'elsewhere'] as const) {
    assert.deepEqual(await send(asked, who), { is: 'new' }, who);
  }
  assert.equal(rowsOf(asked.key), 3);
  for (const who of ['first', 'second', 'elsewhere'] as const) {
    assert.deepEqual(await send(asked, who), done, who);
    assert.deepEqual(
      await inside(who, (tx) =>
        tx.query(
          `SELECT firm_id::text AS firm, account_id::text AS account
             FROM platform.request_key WHERE key_hash = $1`,
          [createHash('sha256').update(asked.key).digest()],
        ),
      ),
      [people[who]].map(({ firm, account }) => ({ firm, account })),
      who,
    );
  }
  // Nor can one be left in the name of another.
  for (const other of ['second', 'elsewhere'] as const) {
    assert.equal(
      await refused(
        inside('first', (tx) =>
          tx.query(
            `INSERT INTO platform.request_key (firm_id, account_id, key_hash, operation, input_hash)
             VALUES ($1, $2, $3, 'note.add', $3)`,
            [people[other].firm, people[other].account, Buffer.alloc(32, 7)],
          ),
        ),
      ),
      'denied 42501',
      other,
    );
  }
});

test('keys: a change is settled once, after it was claimed [ADR-040]', async () => {
  const result = { outcome: 'added', made };
  // Without a claim, and with the claim of another key.
  assert.equal(await refused(inside('first', (tx) => settle(tx, asking(), result))), 'defect null');
  const asked = asking();
  assert.equal(
    await refused(
      inside('first', async (tx) => {
        await claim(tx, asked);
        await settle(tx, asked, result);
        await settle(tx, asked, { ...result, outcome: 'again' });
      }),
    ),
    'defect null',
  );
  assert.equal(rowsOf(asked.key), 0);
  // Of a row that is committed the answer does not change either.
  await send(asked);
  assert.equal(
    await refused(inside('first', (tx) => settle(tx, asked, { ...result, outcome: 'again' }))),
    'defect null',
  );
  assert.deepEqual(await send(asked), done);

  // Of two claims in one transaction, each is settled by its own key.
  const [one, two] = [asking(), asking()];
  await inside('first', async (tx) => {
    await claim(tx, one);
    await claim(tx, two);
    assert.equal(await unsettled(tx), 2);
    await settle(tx, two, { outcome: 'second', made: {} });
    assert.equal(await unsettled(tx), 1);
    await settle(tx, one, { outcome: 'first', made: {} });
    assert.equal(await unsettled(tx), 0);
  });
  assert.deepEqual(await send(two), { is: 'done', outcome: 'second', made: {} });
  assert.deepEqual(await send(one), { is: 'done', outcome: 'first', made: {} });

  // Claimed again before it is settled: no answer exists, and none is made up.
  const open = asking();
  assert.equal(
    await refused(
      inside('first', async (tx) => {
        await claim(tx, open);
        await claim(tx, open);
      }),
    ),
    'defect null',
  );
});

test('keys: what an act made is a flat list of texts and numbers, of 4,096 bytes at most [ADR-040]', async () => {
  // As the database writes it, `{"a": "…"}` holds nine characters beside the text.
  const of = (size: number): { a: string } => ({ a: 'x'.repeat(size - 9) });
  const settled = async (result: unknown): Promise<string> => {
    const asked = asking();
    await inside('first', async (tx) => {
      await claim(tx, asked);
      await settle(tx, asked, { outcome: 'added', made: result as typeof made });
    });
    return asked.key;
  };
  assert.equal(rowsOf(await settled(of(4096))), 1);
  assert.equal(await refused(settled(of(4097))), 'check 23514');
  assert.equal(rowsOf(await settled({ note: uuid('f2'), version: 9007199254740991 })), 1);

  for (const [result, message] of [
    [{ to: { id: 1 } }, 'made.to: not a text or a number'],
    [{ to: [1] }, 'made.to: not a text or a number'],
    [{ to: null }, 'made.to: not a text or a number'],
    [{ to: true }, 'made.to: not a text or a number'],
    [{ to: undefined }, 'made.to: not a text or a number'],
    [{ to: Number.NaN }, 'made.to: not a finite number'],
    [[1], 'made: not an object'],
    [null, 'made: not an object'],
    ['text', 'made: not an object'],
    [new Date(0), 'made: an object of a class'],
  ] as const) {
    // Before anything is sent: the transaction is as it was, and still settles.
    const asked = asking();
    await inside('first', async (tx) => {
      await claim(tx, asked);
      await assert.rejects(
        settle(tx, asked, { outcome: 'added', made: result as unknown as typeof made }),
        { name: 'TypeError', message },
      );
      await settle(tx, asked, { outcome: 'added', made });
    });
    assert.deepEqual(await send(asked), done);
  }
});

test('keys: a key is a uuid in small letters [ADR-040]', async () => {
  const key = '0193a000-0000-4000-8000-0000000000aa';
  await inside('first', async (tx) => {
    for (const wrong of [
      key.toUpperCase(),
      `{${key}}`,
      key.slice(1),
      `${key}\n`,
      key.replaceAll('-', ''),
      '',
      undefined,
      7,
    ]) {
      const asked = asking({ key: wrong as string });
      const refusal = { name: 'TypeError', message: 'key: not a uuid in small letters' };
      await assert.rejects(claim(tx, asked), refusal);
      await assert.rejects(settle(tx, asked, { outcome: 'added', made }), refusal);
      assert.throws(() => inputHash(asked), refusal);
    }
    assert.equal(await unsettled(tx), 0);
  });
});

test('keys: the hash of an input is that of its canonical text [ADR-040]', () => {
  const key = '0193a000-0000-4000-8000-0000000000aa';
  const hash = (input: unknown, operation = 'note.add'): string =>
    Buffer.from(inputHash({ operation, key, input })).toString('hex');
  // Made with another program: HMAC-SHA-256 with the key over "note.add", a zero byte and
  // `{}`, then `{"a":1,"b":{"c":[true,null,"x"],"d":"א"}}`.
  assert.equal(hash({}), 'b66c0ce6ca1076d5097796f984f20ae1af0e8fd679a6c635b41e89795a23c477');
  assert.equal(
    hash({ b: { d: 'א', c: [true, null, 'x'] }, a: 1 }),
    '4de8b21da0f9c784294168ae6c1097c13fbb97289d7bb2c350fef0ec721f78c2',
  );

  const same: [unknown, unknown][] = [
    [{ a: 1 }, { a: 1.0 }],
    [{ a: 1, b: undefined }, { a: 1 }],
    [
      { b: 1, a: { d: [{ f: 1, e: 2 }], c: 3 } },
      { a: { c: 3, d: [{ e: 2, f: 1 }] }, b: 1 },
    ],
    [Object.assign(Object.create(null) as object, { a: 1 }), { a: 1 }],
  ];
  for (const [one, other] of same) assert.equal(hash(one), hash(other));

  const texts = [
    hash({}, 'note.adds'),
    ...[
      {},
      [],
      null,
      '',
      0,
      false,
      { a: 1 },
      { a: '1' },
      { a: 2 },
      { a: null },
      { a: [1] },
      { a: [1, 2] },
      { a: [2, 1] },
      { a: { a: 1 } },
      { b: 1 },
      { ab: 1 },
      { a: 'שלום' },
      { a: 'a","b":"c' },
      { a: 'a', b: 'c' },
      JSON.parse('{"__proto__":1}') as unknown,
    ].map((input) => hash(input)),
  ];
  assert.equal(new Set(texts).size, texts.length);
  // The same value in two places is no circle.
  const shared = { x: 1 };
  assert.equal(
    hash({ a: shared, b: [shared, shared] }),
    hash({ a: { x: 1 }, b: [{ x: 1 }, { x: 1 }] }),
  );
});

test('keys: an input that has no one canonical text is refused by its place [ADR-040]', async () => {
  const round: Record<string, unknown> = {};
  round.back = [round];
  class Money {
    amount = 1;
  }
  const hidden = Object.defineProperty({}, 'secret', { value: 1, enumerable: false });
  const computed = Object.defineProperty({}, 'now', { get: () => 1, enumerable: true });
  // A list with a hole, and one that carries a field of its own.
  const holed: unknown[] = [1];
  holed.length = 2;
  const extended = Object.assign([1], { more: 1 });
  const wrong: [unknown, string][] = [
    [{ a: 10n }, 'input.a: a bigint'],
    [{ a: () => 1 }, 'input.a: a function'],
    [{ a: Symbol('a') }, 'input.a: a symbol'],
    [{ a: Number.NaN }, 'input.a: not a finite number'],
    [{ a: Number.POSITIVE_INFINITY }, 'input.a: not a finite number'],
    [{ a: Number.NEGATIVE_INFINITY }, 'input.a: not a finite number'],
    [{ a: { b: [0, new Date(0)] } }, 'input.a.b[1]: an object of a class'],
    [{ a: new Uint8Array(2) }, 'input.a: an object of a class'],
    [{ a: new Map() }, 'input.a: an object of a class'],
    [new Money(), 'input: an object of a class'],
    [round, 'input.back[0]: a value that holds itself'],
    [undefined, 'input: nothing'],
    [{ a: [undefined] }, 'input.a[0]: nothing'],
    [{ a: holed }, 'input.a[1]: nothing'],
    // The count of its fields is that of a whole list.
    [{ a: Object.assign([...holed.slice(0, 1)], { length: 2, more: 1 }) }, 'input.a[1]: nothing'],
    [{ a: extended }, 'input.a: a list with a field of its own'],
    [{ a: new (class extends Array {})() }, 'input.a: an object of a class'],
    [new Proxy({ a: 1 }, {}), 'input: an object of a class'],
    [{ a: { [Symbol('s')]: 1 } }, 'input.a: a field that is hidden, computed or a symbol'],
    [hidden, 'input: a field that is hidden, computed or a symbol'],
    [computed, 'input: a field that is hidden, computed or a symbol'],
  ];
  for (const [input, message] of wrong) {
    assert.throws(() => inputHash(asking({ input })), { name: 'TypeError', message });
  }
  // Refused before anything is sent.
  await inside('first', async (tx) => {
    await assert.rejects(claim(tx, asking({ input: { a: 10n } })), { name: 'TypeError' });
    assert.equal(await unsettled(tx), 0);
  });
});

test('keys: the application changes no settled row and removes none [ADR-040]', async () => {
  const asked = asking();
  await send(asked);
  for (const column of [
    'firm_id',
    'account_id',
    'key_hash',
    'operation',
    'input_hash',
    'created_at',
  ]) {
    assert.equal(
      await refused(
        inside('first', (tx) => tx.query(`UPDATE platform.request_key SET ${column} = ${column}`)),
      ),
      'denied 42501',
      column,
    );
  }
  assert.equal(
    await refused(inside('first', (tx) => tx.query('DELETE FROM platform.request_key'))),
    'denied 42501',
  );
  // The time of a row is the database's to say.
  assert.equal(
    await refused(
      inside('first', (tx) =>
        tx.query(
          `INSERT INTO platform.request_key
             (firm_id, account_id, key_hash, operation, input_hash, created_at)
           VALUES ($1, $2, $3, 'note.add', $3, pg_catalog.now())`,
          [firmA, people.first.account, Buffer.alloc(32, 9)],
        ),
      ),
    ),
    'denied 42501',
  );
  assert.deepEqual(await send(asked), done);
});

test('keys: the table refuses a row that is not one of a request [ADR-040]', () => {
  const good = {
    key_hash: "decode(repeat('ab', 32), 'hex')",
    operation: "'note.add'",
    input_hash: "decode(repeat('cd', 32), 'hex')",
    outcome: "'added'",
    made: "'{}'",
    account_id: `'${people.first.account}'`,
  };
  const insert = (more: Partial<typeof good>): string => {
    const row = { ...good, ...more };
    return `BEGIN; INSERT INTO platform.request_key (firm_id, ${Object.keys(row).join(', ')})
            VALUES ('${firmA}', ${Object.values(row).join(', ')}); ROLLBACK;`;
  };
  const refusal = (more: Partial<typeof good>): string => {
    try {
      server.sql(name, insert(more));
    } catch (error) {
      return /constraint "(\w+)"/.exec(String(error))?.[1] ?? String(error);
    }
    return 'taken';
  };
  assert.equal(refusal({}), 'taken');
  assert.equal(refusal({ outcome: 'NULL', made: 'NULL' }), 'taken');
  assert.equal(refusal({ operation: `'a.${'b'.repeat(78)}'` }), 'taken');
  assert.equal(refusal({ outcome: `'${'a'.repeat(40)}'` }), 'taken');
  const wrong: [Partial<typeof good>, string][] = [
    [{ key_hash: "decode(repeat('ab', 31), 'hex')" }, 'request_key_key_hash_check'],
    [{ key_hash: "decode(repeat('ab', 33), 'hex')" }, 'request_key_key_hash_check'],
    [{ input_hash: "decode(repeat('ab', 31), 'hex')" }, 'request_key_input_hash_check'],
    [{ input_hash: "decode(repeat('ab', 33), 'hex')" }, 'request_key_input_hash_check'],
    [{ operation: "'note'" }, 'request_key_operation_check'],
    [{ operation: "'Note.add'" }, 'request_key_operation_check'],
    [{ operation: "'note.add it'" }, 'request_key_operation_check'],
    [{ operation: `'a.${'b'.repeat(79)}'` }, 'request_key_operation_check'],
    [{ outcome: "''" }, 'request_key_outcome_check'],
    [{ outcome: "'Added'" }, 'request_key_outcome_check'],
    [{ outcome: `'${'a'.repeat(41)}'` }, 'request_key_outcome_check'],
    [{ made: "'[]'" }, 'request_key_made_check'],
    [{ made: "'null'" }, 'request_key_made_check'],
    [{ outcome: 'NULL' }, 'request_key_check'],
    [{ made: 'NULL' }, 'request_key_check'],
    [{ account_id: `'${people.elsewhere.account}'` }, 'request_key_firm_id_account_id_fkey'],
  ];
  for (const [more, constraint] of wrong) {
    assert.equal(refusal(more), constraint, JSON.stringify(more));
  }
});

test('keys: a thousand claims of one account take under two seconds, by the one index [ADR-040]', async (t) => {
  const asked = Array.from({ length: 1000 }, () => asking());
  const start = performance.now();
  // Ten requests side by side, as the connections of this file allow.
  await Promise.all(
    Array.from({ length: 10 }, (_, part) =>
      inside('second', async (tx) => {
        for (const one of asked.slice(part * 100, (part + 1) * 100)) {
          assert.deepEqual(await claim(tx, one), { is: 'new' });
        }
      }),
    ),
  );
  const milliseconds = performance.now() - start;
  t.diagnostic(`${milliseconds.toFixed(0)} ms`);
  assert.ok(milliseconds < 2000, `it took ${milliseconds.toFixed(0)} ms`);
  assert.equal(
    server.sql(
      name,
      `SELECT string_agg(indexrelid::regclass::text, ' ') FROM pg_index
        WHERE indrelid = 'platform.request_key'::regclass`,
    ),
    'platform.request_key_pkey',
  );
  const [one] = asked;
  assert.ok(one);
  assert.match(
    server.sql(
      name,
      `ANALYZE platform.request_key;
       EXPLAIN SELECT FROM platform.request_key
        WHERE firm_id = '${firmA}' AND account_id = '${people.second.account}'
          AND key_hash = decode('${sha256(one.key)}', 'hex')`,
    ),
    /Index (?:Only )?Scan using request_key_pkey/,
  );
});
