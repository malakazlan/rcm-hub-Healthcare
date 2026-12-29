import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { catalogue } from '@rcm/catalogue';
import { answers, type Answer } from '@rcm/contract-answers';
import { openDatabase, type Database } from '@rcm/data';
import { dispatcher, unrecordedTo, type Call, type Result } from '@rcm/dispatcher';
import { createLogger } from '@rcm/logger';
import { startServer } from '@rcm/test-db';
import { bringRows, productDatabase, productPooler, tables } from '@rcm/test-product';
import type { FastifyInstance } from 'fastify';
import { createApp } from './app.ts';
import {
  a1,
  a2,
  b1,
  fixture,
  noNote,
  noteOfA1,
  noteOfA2,
  noteOfB1,
  sampleActions,
  sampleOperations,
  sampleRows,
  sampleTokenOf,
  tokenOf,
  type Person,
} from './test-support/samples.ts';

const server = startServer();
let name: string;
let database: Database;
let app: FastifyInstance;
let port: number;
/** What this file wrote to the log, and every text its calls brought in. */
const lines: string[] = [];
const brought = new Set<string>();
/** How often the dispatcher was called, and how often it opened a transaction. */
const counts = { calls: 0, opened: 0 };

const log = createLogger({ service: 'api', build: 'dev' }, (line) => void lines.push(line));

before(async () => {
  name = await productDatabase(server);
  server.sql(name, fixture);
  await bringRows(server, name, sampleRows());
  const pooler = await productPooler(server);
  database = openDatabase({
    connectionString: pooler.url(name, 'rcm_application'),
    tables,
    connections: 2,
    onUnrecorded: unrecordedTo(log),
  });
  const registry = catalogue(sampleOperations, sampleActions);
  assert.ok(registry.ok);
  const { dispatch } = dispatcher({
    registry,
    logger: log,
    database: {
      ...database,
      act: (...args) => ((counts.opened += 1), database.act(...args)),
      inScope: (...args) => ((counts.opened += 1), database.inScope(...args)),
    },
  });
  app = createApp(log, 'dev', {
    operations: {
      dispatch: (call) => ((counts.calls += 1), dispatch(call)),
      tokenOf: sampleTokenOf,
    },
  });
  await app.listen({ host: '127.0.0.1', port: 0 });
  ({ port } = app.server.address() as AddressInfo);
});
after(async () => {
  await app.close();
  await database.end();
  server.stop();
});

interface Sent {
  method?: string;
  /** What stands in the path in the place of the name, as it is. */
  path?: string;
  who?: Person;
  token?: string | null;
  type?: string | null;
  key?: string | string[];
  /** Another header, sent just before the key. */
  note?: string;
  /** The body: a text or bytes as they are, or a value. */
  body?: unknown;
}
interface Answered {
  status: number | undefined;
  headers: Record<string, unknown>;
  text: string;
}

/** One request over a socket, since no client between would send it as it is written here. */
async function send(operation: string, sent: Sent = {}): Promise<Answered> {
  const { method = 'POST', path = `/api/op/${operation}`, type = 'application/json', key } = sent;
  const { who = 'worker', token = tokenOf(who), body = { practice_id: a1 } } = sent;
  const isAsItIs = typeof body === 'string' || body instanceof Uint8Array;
  const text = isAsItIs ? body : JSON.stringify(body);
  const headers: Record<string, string | string[]> = {
    'content-length': String(Buffer.byteLength(text)),
    ...(type !== null && { 'content-type': type }),
    ...(token !== null && { 'x-sample-token': token }),
    ...(sent.note !== undefined && { 'x-note': sent.note }),
    ...(key !== undefined && { 'Idempotency-Key': key }),
  };
  for (const value of [token, ...[key ?? []].flat()]) if (value) brought.add(value);
  if (!(body instanceof Uint8Array)) noted(body);
  const asked = request({ host: '127.0.0.1', port, method, path, headers });
  // The server may answer a body that is too large before it has read all of it.
  asked.on('error', () => undefined);
  asked.end(text);
  const [answer] = (await once(asked, 'response')) as [
    AsyncIterable<Buffer> & { statusCode?: number; headers: Record<string, unknown> },
  ];
  let said = '';
  for await (const chunk of answer) said += chunk.toString();
  const { date, connection, ...rest } = answer.headers;
  delete rest['keep-alive'];
  assert.equal(typeof date, 'string');
  assert.ok(connection === 'keep-alive' || connection === 'close');
  return { status: answer.statusCode, headers: rest, text: said };
}
function noted(value: unknown): void {
  if (typeof value === 'string') {
    if (value.length > 3) brought.add(value);
  } else if (typeof value === 'object' && value !== null) Object.values(value).forEach(noted);
}

/** An answer as it is to come, whole: the status, the headers and the body. */
const whole = (status: number, body: string, headers: Record<string, string> = {}): Answered => ({
  status,
  headers: {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
    ...headers,
  },
  text: body,
});
const signedOut = whole(401, '{"answer":"signed_out","words":"You are not signed in."}');
const notFound = whole(404, '{"answer":"not_found","words":"This was not found."}');
const keyMissing = whole(
  400,
  '{"answer":"key_missing","words":"This change came without the key that keeps it from being made twice."}',
);
const invalid = (fields = ''): Answered =>
  whole(
    400,
    `{"answer":"invalid_input","words":"Something that was sent is not in the right form.","fields":[${fields}]}`,
  );
const malformed = whole(400, '{"error":"bad_request"}');
/** The answer to an address with no route, which is the same all over the server. */
const noRoute: Answered = whole(404, '{"error":"not_found"}');
delete noRoute.headers['cache-control'];

const read = { practice_id: a1, note_id: noteOfA1 };
const goodRead = whole(
  200,
  `{"answer":"ok","output":{"id":"${noteOfA1}","body":"the first note"}}`,
);
const eventsOf = (action: string): string =>
  server.sql(
    name,
    `SELECT outcome || ' ' || coalesce(host(source_address), '-') FROM audit.event
     WHERE action = '${action}' ORDER BY id`,
  );
const notesOf = (body: string): string =>
  server.sql(name, `SELECT count(*) FROM sample.note WHERE body = '${body}'`);

/** Runs it, and says how often the dispatcher was called and how often it opened something. */
async function counted(work: () => Promise<void>): Promise<typeof counts> {
  const { calls, opened } = counts;
  await work();
  return { calls: counts.calls - calls, opened: counts.opened - opened };
}

test('route: an operation is reached by its name, and nothing else is [ADR-040]', async () => {
  assert.deepEqual(await send('sample.note_read', { body: read }), goodRead);
  // What the query and other headers say is nothing to it.
  const path = '/api/op/sample.note_read?name=sample.note_add';
  assert.deepEqual(await send('', { path, body: read }), goodRead);
  assert.equal(eventsOf('note.viewed'), 'done 127.0.0.1\ndone 127.0.0.1');

  const long = 'n'.repeat(10_000);
  const reached = await counted(async () => {
    for (const other of ['/api/op/', '/api/op', '/api/op/a/b', '/api/op/sample.note_read/']) {
      assert.deepEqual(await send('', { path: other, body: read }), noRoute, other);
    }
    assert.deepEqual(await send(long), noRoute);
  });
  assert.deepEqual(reached, { calls: 0, opened: 0 });

  const names = [
    'a%2Fb',
    'sample%2Fnote_read',
    '..%2f..%2fhealthz',
    '%2e%2e%2fhealthz',
    '%00',
    'sample.note_read%00',
    'sample.note_read%20',
    'Sample.note_read',
    'sample__note_read',
    '__proto__',
    'constructor',
    'toString',
  ];
  const looked = await counted(async () => {
    for (const other of names) assert.deepEqual(await send(other, { body: read }), notFound, other);
  });
  // Opened to see that there is a session, and for nothing else.
  assert.deepEqual(looked, { calls: names.length, opened: names.length });
});

test('route: a method that is not POST is told so [ADR-040]', async () => {
  const body = '{"error":"method_not_allowed"}';
  const refused = whole(405, body, { allow: 'POST' });
  const reached = await counted(async () => {
    for (const method of ['GET', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'TRACE']) {
      assert.deepEqual(await send('sample.note_read', { method, body: read }), refused, method);
    }
    assert.deepEqual(await send('sample.note_read', { method: 'HEAD', body: '' }), {
      ...refused,
      text: '',
    });
    // One that Fastify does not know finds no route, as at any other address.
    assert.deepEqual(await send('sample.note_read', { method: 'PROPFIND', body: read }), noRoute);
    // Neither its body nor whether there is such an operation matters.
    assert.deepEqual(await send('none', { method: 'PUT', type: 'text/xml', body: '<' }), refused);
  });
  assert.deepEqual(reached, { calls: 0, opened: 0 });
});

test('route: who calls is said by the token alone [ADR-040]', async () => {
  const reached = await counted(async () => {
    for (const token of [null, 'not a token of ours']) {
      for (const operation of ['sample.note_read', 'nothing.like_it']) {
        assert.deepEqual(await send(operation, { token, body: read }), signedOut);
        // Not even that its form is wrong is said.
        for (const wrong of [{ body: [] }, { body: '{' }, { body: read, type: null }]) {
          assert.deepEqual(await send(operation, { token, ...wrong }), signedOut);
        }
      }
    }
  });
  assert.deepEqual(reached, { calls: 0, opened: 0 });
  // One of the right form that the database does not know. It learns of no operation: a
  // good call, a name of none, one for others, a wrong input and a change without its key.
  const token = tokenOf('nobody');
  for (const [operation, body] of [
    ['sample.note_read', read],
    ['nothing.like_it', read],
    ['sample.note_portal', { practice_id: a1 }],
    ['sample.note_read', { practice_id: 7 }],
    ['sample.note_read', '[]'],
    ['sample.note_add', `{"practice_id":"${a1}","body":"\\u0000"}`],
    ['sample.note_add', { practice_id: a1, body: 'of nobody' }],
  ] as const) {
    assert.deepEqual(await send(operation, { token, body }), signedOut, operation);
  }

  // An app that is given no `tokenOf`, or one that gives an empty text, asks nobody.
  for (const given of [undefined, () => undefined, () => '']) {
    let calls = 0;
    const dispatch = (): Promise<Result> => {
      calls += 1;
      return Promise.resolve({ answer: 'ok', output: {} });
    };
    const one = createApp(log, 'dev', { operations: { dispatch, tokenOf: given } });
    const answer = await one.inject({
      method: 'POST',
      url: '/api/op/sample.note_read',
      headers: { 'x-sample-token': tokenOf('worker'), authorization: tokenOf('worker') },
      payload: read,
    });
    assert.deepEqual([answer.statusCode, answer.body, calls], [401, signedOut.text, 0]);
  }
});

test('route: without operations the path does not exist [ADR-040]', async () => {
  const bare = createApp(log, 'dev');
  for (const method of ['GET', 'POST'] as const) {
    const answer = await bare.inject({ method, url: '/api/op/sample.note_read' });
    assert.deepEqual([answer.statusCode, answer.body], [404, noRoute.text]);
  }
});

test('route: each answer has its status and its body, and nothing more [ADR-040]', async () => {
  // By hand, but for the words, which are proven where they are written.
  const statuses: Record<Exclude<Answer, 'ok'>, [status: number, retry?: string]> = {
    invalid_input: [400],
    key_missing: [400],
    signed_out: [401],
    reauthenticate: [401],
    refused: [403],
    firm_state: [403],
    needs_second_person: [403],
    proof_stale: [403],
    not_found: [404],
    in_progress: [409, '1'],
    conflict: [409],
    key_reused: [422],
    busy: [503, '1'],
    failed: [500],
  };
  assert.deepEqual([...Object.keys(statuses), 'ok'].sort(), Object.keys(answers).sort());
  for (const [answer, [status, retry]] of Object.entries(statuses)) {
    const { words } = answers[answer as Answer];
    assert.deepEqual(
      await send('sample.note_refuse', { body: { practice_id: a1, answer } }),
      whole(
        status,
        JSON.stringify({ answer, words }),
        retry === undefined ? {} : { 'retry-after': retry },
      ),
    );
  }

  // Those that a caller meets for a reason of its own.
  assert.deepEqual(
    await send('sample.note_read', { who: 'visitor', body: read }),
    whole(403, '{"answer":"refused","words":"You cannot do this."}'),
  );
  assert.deepEqual(
    await send('sample.note_read', { body: { note_id: 'n', of: 'a caller' } }),
    invalid('"note_id","practice_id"'),
  );

  // A change, the same once more, and its key on another change.
  const key = randomUUID();
  const body = { practice_id: a1, body: 'a note by the route' };
  const added = await send('sample.note_add', { key, body });
  const id = /"id":"([0-9a-f-]{36})"/.exec(added.text)?.[1] ?? '';
  assert.deepEqual(added, whole(200, `{"answer":"ok","output":{"id":"${id}"}}`));
  assert.deepEqual(
    await send('sample.note_add', { key, body }),
    whole(200, `{"answer":"ok","replayed":true,"made":{"note":"${id}","version":1}}`),
  );
  assert.equal(notesOf(body.body), '1');
  assert.deepEqual(
    await send('sample.note_add', { key, body: { ...body, body: 'another by the route' } }),
    whole(422, '{"answer":"key_reused","words":"This key was already used for something else."}'),
  );
  assert.deepEqual(
    await send('sample.note_add', { key: randomUUID(), body }),
    whole(409, '{"answer":"conflict","words":"This does not fit what is stored now."}'),
  );
});

test('route: an answer that is not of the list is a failure of ours [ADR-040]', async () => {
  for (const answer of ['done', 'toString', '__proto__', '']) {
    const dispatch = (): Promise<Result> =>
      Promise.resolve({ answer, output: 'not to be seen' } as unknown as Result);
    const one = createApp(log, 'dev', { operations: { dispatch, tokenOf: () => 'a token' } });
    const said = await one.inject({ method: 'POST', url: '/api/op/a.b', payload: {} });
    assert.equal(said.statusCode, 500, answer);
    assert.match(said.body, /^\{"error":"internal","reference":"[0-9a-f-]{36}"\}$/);
    assert.equal(said.headers['cache-control'], 'no-store');
  }
});

test('route: a handler that throws is told as a failure, with nothing of it [ADR-040]', async () => {
  const body = { practice_id: a1, body: 'thrown with the error' };
  assert.deepEqual(
    await send('sample.note_fail', { body }),
    whole(500, '{"answer":"failed","words":"Something went wrong on our side."}'),
  );
});

test("route: what does not exist and what is not the caller's look the same [SR-P2-030]", async () => {
  // A record that is nowhere, one of another practice and one of another firm, asked for
  // under the caller's practice and under their own; and an operation that is not there,
  // and one that is for others.
  for (const [operation, practice_id, note_id] of [
    ['sample.note_read', a1, noNote],
    ['sample.note_read', a1, noteOfA2],
    ['sample.note_read', a1, noteOfB1],
    ['sample.note_read', a2, noteOfA2],
    ['sample.note_read', b1, noteOfB1],
    ['sample.note_read', noNote, noNote],
    ['sample.note_portal', a1, noteOfA1],
    ['sample.note_nowhere', a1, noteOfA1],
  ] as const) {
    const body = { practice_id, note_id };
    assert.deepEqual(await send(operation, { body }), notFound, `${operation} ${note_id}`);
  }
  // The same of the other side.
  assert.deepEqual(await send('sample.note_read', { who: 'outsider', body: read }), notFound);
});

test('route: a request of another form is refused before anything is opened [ADR-040]', async () => {
  const unsupported = whole(415, '{"error":"bad_request"}');
  const tooLarge = whole(413, '{"error":"bad_request"}');
  const text = JSON.stringify(read);
  const limit = 1_048_576;
  const filled = (length: number): string => `${' '.repeat(length - text.length)}${text}`;

  const reached = await counted(async () => {
    for (const type of [
      null,
      'text/plain',
      'application/json; charset=latin1',
      'application/json; charset=utf-8; charset=latin1',
      'application/json; version=1',
      'application/json, text/plain',
      'application/jsonp',
      'application/problem+json',
      'text/plain; application/json',
      'application/x-www-form-urlencoded',
    ]) {
      assert.deepEqual(
        await send('sample.note_read', { type, body: text }),
        unsupported,
        String(type),
      );
    }
    assert.deepEqual(await send('sample.note_read', { type: null, body: '' }), unsupported);

    const practice = `"practice_id":"${a1}"`;
    for (const body of [
      '',
      ' ',
      '{',
      `${text}}`,
      `${text}${text}`,
      "{'a':1}",
      // A field given twice, plainly, in another writing, and further down.
      `{${practice},"note_id":"${noNote}","note_id":"${noteOfA1}"}`,
      `{${practice},"note_id":"${noNote}","\\u006eote_id":"${noteOfA1}"}`,
      `{${practice},"note_id":[{"a":{"b":1},"a":2}]}`,
      `{"__proto__":{"note_id":"${noteOfA1}"},${practice}}`,
      `{"\\u005f_proto__":{"polluted":true},${practice}}`,
      `{${practice},"note_id":{"__proto__":{"polluted":true}}}`,
      `{"constructor":{"prototype":{"polluted":true}},${practice}}`,
    ]) {
      assert.deepEqual(await send('sample.note_read', { body }), malformed, body.slice(0, 80));
    }
    assert.deepEqual(await send('sample.note_read', { body: filled(limit + 1) }), tooLarge);
  });
  assert.deepEqual(reached, { calls: 0, opened: 0 });

  // What the dispatcher refuses, when it has seen that there is a session.
  const deep = (open: string, close: string): string =>
    `{"practice_id":"${a1}","note_id":${open.repeat(10_000)}1${close.repeat(10_000)}}`;
  const refused = await counted(async () => {
    for (const body of ['[]', `[${text}]`, 'null', '1', 'true', '"text"']) {
      assert.deepEqual(await send('sample.note_read', { body }), invalid(), body);
    }
    for (const [body, fields] of [
      ['{}', '"note_id","practice_id"'],
      [`{"constructor":1,"prototype":{},${text.slice(1)}`, ''],
    ] as const) {
      assert.deepEqual(await send('sample.note_read', { body }), invalid(fields), body);
    }
    for (const body of [deep('[', ']'), deep('{"a":', '}')]) {
      const answer = await send('sample.note_read', { body });
      assert.equal(answer.status, 400);
      assert.match(answer.text, /^\{"answer":"invalid_input",/);
    }
  });
  assert.deepEqual(refused, { calls: 10, opened: 10 });
  assert.equal(({} as { polluted?: unknown }).polluted, undefined);

  // What is not refused: the types as they may be written, the limit itself, names that
  // stand in two objects, and names or signs inside a text.
  for (const type of [
    'application/JSON',
    'application/json; charset=utf-8',
    'application/json;charset=UTF-8',
    'application/json; charset="utf-8"',
  ]) {
    assert.deepEqual(await send('sample.note_read', { type, body: text }), goodRead, type);
  }
  assert.deepEqual(await send('sample.note_read', { body: filled(limit) }), goodRead);
  const written = '"body":"twice","body":"\\"body\\": {[';
  const body = { practice_id: a1, body: written };
  assert.equal((await send('sample.note_add', { key: randomUUID(), body })).status, 200);
  assert.equal(notesOf(written), '1');
  const twins = `{"practice_id":"${a1}","note_id":[{"a":1},{"a":1},{"a":{"a":1}}]}`;
  assert.deepEqual(await send('sample.note_read', { body: twins }), invalid('"note_id"'));

  // A text that is all signs costs no more than another.
  const signs = JSON.stringify({ practice_id: a1, note_id: '\\"'.repeat(limit / 4 - 50) });
  assert.deepEqual(await send('sample.note_read', { body: signs }), invalid('"note_id"'));
});

test('route: a text that cannot be kept as it was sent is refused [ADR-040]', async () => {
  const before = server.sql(name, 'SELECT count(*) FROM sample.note');
  const change = (text: string): string => `{"practice_id":"${a1}","body":${text}}`;
  const bytes = (...wrong: number[]): Buffer => {
    const [start, end] = change('"cut |here"').split('|');
    return Buffer.concat([Buffer.from(start ?? ''), Buffer.from(wrong), Buffer.from(end ?? '')]);
  };
  const reached = await counted(async () => {
    // Bytes that are no UTF-8: some that never are, one written too long, one half of a
    // character, half of a pair, and one past the last character.
    for (const wrong of [
      [0xff],
      [0xc0, 0x80],
      [0xe2, 0x82],
      [0xed, 0xa0, 0x80],
      [0xf4, 0x90, 0x80, 0x80],
    ]) {
      const body = bytes(...wrong);
      assert.deepEqual(await send('sample.note_add', { key: randomUUID(), body }), malformed);
    }
  });
  assert.deepEqual(reached, { calls: 0, opened: 0 });

  // Halves of a pair and the sign that the database cannot hold, as a value or as a name,
  // at the top and further down.
  for (const wrong of ['\\ud800', 'a\\udc00b', '\\uDC00\\uD800', '\\u0000', 'a\\u0000']) {
    for (const body of [
      change(`"${wrong}"`),
      change(`[[{"a":["${wrong}"]}]]`),
      change(`{"${wrong}":1}`),
      `{"${wrong}":1,${change('"a"').slice(1)}`,
    ]) {
      assert.deepEqual(await send('sample.note_add', { key: randomUUID(), body }), invalid(), body);
    }
  }
  assert.equal(server.sql(name, 'SELECT count(*) FROM sample.note'), before);

  // What only looks like one of them, and other signs than these, are kept as they are.
  for (const [written, body] of [
    ['"\\\\u0000 \\\\ud800"', '\\u0000 \\ud800'],
    ['"\\ud83d\\ude00 \\u00e9"', '\u{1f600} \u00e9'],
    ['"\u{1f600} \u00e9 \ufffd"', '\u{1f600} \u00e9 \ufffd'],
    ['"\\u0001"', '\u0001'],
  ] as const) {
    const sent = { key: randomUUID(), body: change(written) };
    assert.equal((await send('sample.note_add', sent)).status, 200, written);
    assert.equal(
      server.sql(name, `SELECT count(*) FROM sample.note WHERE body = '${body}'`),
      '1',
      written,
    );
  }
  // The mark that some programs write first is no part of the text.
  const marked = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from(JSON.stringify(read)),
  ]);
  assert.deepEqual(await send('sample.note_read', { body: marked }), goodRead);
});

test('route: a key that is not given once in its form is none [ADR-040]', async () => {
  const key = randomUUID();
  const body = { practice_id: a1, body: 'a note without its key' };
  const refused = await counted(async () => {
    for (const given of [
      undefined,
      '',
      'a key',
      key.toUpperCase().replace(/^./, 'A'),
      `{${key}}`,
      `${key} ${key}`,
      `${key.slice(0, 8)} ${key.slice(9)}`,
      `${key}, ${key}`,
      [key, key],
      [key, randomUUID()],
      [key, ''],
    ]) {
      const sent = given === undefined ? { body } : { key: given, body };
      assert.deepEqual(await send('sample.note_add', sent), keyMissing, String(given));
    }
  });
  assert.deepEqual(refused, { calls: 11, opened: 11 });
  assert.equal(notesOf(body.body), '0');
  // Another header that holds the name of this one is not one more.
  const named = { key, note: 'idempotency-key', body: { ...body, body: 'a note with its key' } };
  assert.equal((await send('sample.note_add', named)).status, 200);
  // A read has no key, so what comes as one is not looked at.
  assert.deepEqual(await send('sample.note_read', { key: [key, key], body: read }), goodRead);
});

test('route: the dispatcher is given what the request says, and no more [ADR-040]', async () => {
  const calls: Call[] = [];
  const dispatch = (call: Call): Promise<Result> => {
    calls.push(call);
    return Promise.resolve({ answer: 'not_found' });
  };
  const one = createApp(log, 'dev', { operations: { dispatch, tokenOf: () => 'the token' } });
  const key = randomUUID();
  const ask = async (headers: Record<string, string>, remoteAddress: string): Promise<unknown> => {
    const url = '/api/op/any.name';
    await one.inject({ method: 'POST', url, headers, payload: { a: 1 }, remoteAddress });
    return calls.pop();
  };
  const always = { name: 'any.name', caller: 'session', token: 'the token', input: { a: 1 } };
  const from = (sourceAddress: string) => ({ origin: { sourceAddress } });

  // Nothing that a header says of the address counts.
  const forged = { 'x-forwarded-for': '198.51.100.7', forwarded: 'for=198.51.100.7' };
  assert.deepEqual(await ask({ ...forged, 'idempotency-key': key }, '203.0.113.9'), {
    ...always,
    key,
    ...from('203.0.113.9'),
  });
  assert.deepEqual(await ask({}, '2001:db8::1'), { ...always, ...from('2001:db8::1') });
  assert.deepEqual(await ask({}, '::ffff:203.0.113.9'), {
    ...always,
    ...from('::ffff:203.0.113.9'),
  });
  // One that the database would not take is left out, and so is a key of another form.
  for (const address of ['fe80::1%eth0', 'unknown', '203.0.113.9:80']) {
    assert.deepEqual(await ask({ 'idempotency-key': 'a key' }, address), always, address);
  }
});

test('route: a hundred calls at once on two connections are all answered [ADR-040]', async () => {
  const all = await Promise.all(
    Array.from({ length: 100 }, () => send('sample.note_read', { body: read })),
  );
  const busy = whole(
    503,
    '{"answer":"busy","words":"This could not be done just now, please try again."}',
    { 'retry-after': '1' },
  );
  for (const answer of all) assert.deepEqual(answer, answer.status === 503 ? busy : goodRead);
  assert.ok(all.some(({ status }) => status === 200));
});

// The last test of the file: it reads what every one above it wrote.
test('route: the log says that an operation was called, and nothing that was sent [ADR-040, NFR-SEC-09]', () => {
  const said = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  const ops = new Set(said.filter(({ code }) => code === 'request.done').map(({ op }) => op));
  assert.deepEqual([...ops].sort(), ['op.call', 'request.unmatched']);
  // The dispatcher names the operations that it knows.
  const known = new Set<unknown>(sampleOperations.map((operation) => operation.name));
  for (const { code, op } of said) {
    assert.ok(op === 'op.call' || op === 'request.unmatched' || known.has(op), String(op));
    assert.notEqual(code, 'operation.unrecorded');
  }
  assert.equal(
    said.some((line) => 'dropped' in line),
    false,
  );

  const text = lines.join('');
  assert.ok(brought.size > 50);
  for (const value of brought) {
    // A word that a call asked to be refused with is one of our own list.
    if (Object.hasOwn(answers, value)) continue;
    assert.equal(text.includes(value), false, 'the log holds something that was sent');
  }
});
