import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { StepKind } from '@rcm/catalogue';

/** The folders of one test file. Their names are short: the path of a socket may not be long. */
export function folders(at: string): { make: () => string; remove: () => void } {
  const top = mkdtempSync(join(at, '.t-'));
  let made = 0;
  return {
    make: () => {
      const folder = join(top, String((made += 1)));
      mkdirSync(folder, { mode: 0o700 });
      return folder;
    },
    remove: () => {
      rmSync(top, { recursive: true, force: true });
    },
  };
}

export const kindOf = (code: string, more: Partial<StepKind> = {}): StepKind => ({
  code,
  of: 'firm',
  class: 'normal',
  runtime: 'none',
  role: 'job_normal',
  maxCrashes: 5,
  maxFailures: 3,
  purposeFrom: 'job',
  owner: { table: 'sample.note', key: 'id' },
  ...more,
});

export function takerSettings(
  folder: string,
  runners: Record<string, string>,
  database: string,
  kinds: readonly StepKind[],
): Record<string, string> {
  const file = join(folder, 'certificate');
  writeFileSync(file, 'invented');
  return {
    RCM_TAKER_DATABASE_URL: `postgres://rcm_queue@rcm-pooler:6432/rcm?sslmode=verify-full&sslrootcert=${file}&sslcert=${file}&sslkey=${file}`,
    RCM_TAKER_RUNNERS: Object.entries(runners)
      .map(([word, path]) => `${word}=${path}`)
      .join(','),
    RCM_TAKER_STATE_FILE: join(folder, 'state'),
    TEST_DATABASE: database,
    TEST_KINDS: JSON.stringify(kinds),
  };
}

export interface Step {
  id: string;
  token: string;
}
/** One connection of the taker to a runner that a test plays. */
export interface Line {
  say: (message: object | string) => void;
  steps: () => Step[];
  isOver: () => boolean;
  drop: () => void;
}
/** A runner that a test plays: it listens, and says what the test says. */
export interface Played {
  lines: Line[];
  close: () => void;
}
export async function play(
  t: TestContext,
  path: string,
  greet: (line: Line) => void,
): Promise<Played> {
  const lines: Line[] = [];
  const sockets: Socket[] = [];
  const server = createServer((socket) => {
    sockets.push(socket);
    let heard = '';
    let isOver = false;
    socket.on('data', (chunk: Buffer) => (heard += chunk.toString()));
    socket.on('error', () => undefined);
    socket.on('close', () => (isOver = true));
    const line: Line = {
      say: (message) =>
        void socket.write(`${typeof message === 'string' ? message : JSON.stringify(message)}\n`),
      steps: () =>
        heard
          .split('\n')
          .slice(0, -1)
          .map((text) => JSON.parse(text) as Step),
      isOver: () => isOver,
      drop: () => void socket.destroy(),
    };
    lines.push(line);
    greet(line);
  }).listen(path);
  await once(server, 'listening');
  const close = (): void => {
    for (const socket of sockets) socket.destroy();
    server.close();
  };
  t.after(close);
  return { lines, close };
}

/** A way to a database that a test can cut. */
export async function relayTo(
  t: TestContext,
  address: string,
): Promise<{ url: string; cut: () => void }> {
  const { hostname, port } = new URL(address);
  const sockets: Socket[] = [];
  const server = createServer((from) => {
    const to = connect(Number(port), hostname);
    sockets.push(from, to);
    for (const [one, other] of [
      [from, to],
      [to, from],
    ] as const) {
      one.on('error', () => undefined);
      one.on('close', () => other.destroy());
      one.pipe(other);
    }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = new URL(address);
  url.port = String((server.address() as AddressInfo).port);
  const cut = (): void => {
    server.close();
    for (const socket of sockets) socket.destroy();
  };
  t.after(cut);
  return { url: url.href, cut };
}

/** What is asked of the server of a test. */
interface Server {
  sql: (database: string, text: string) => string;
}
/** Steps of a kind that wait and are due: of one job of a firm of their own. */
export function queued(
  server: Server,
  database: string,
  { code, class: of, runtime }: StepKind,
  { count = 1, more = '' } = {},
): { job: string; steps: string[] } {
  const [firm, person] = [randomUUID(), randomUUID()];
  server.sql(
    database,
    `INSERT INTO identity.firm (id, state, restricted_administration, time_zone)
     VALUES ('${firm}', 'active', false, 'America/New_York');
     INSERT INTO identity.account (id, firm_id, kind, state) VALUES ('${person}', '${firm}', 'firm_user', 'active');`,
  );
  const job = server.sql(
    database,
    `INSERT INTO identity.job (firm_id, started_by, purpose, all_practices, practice_count, practices_resolved, state)
     VALUES ('${firm}', '${person}', 'sample.run', true, 0, true, 'queued') RETURNING id`,
  );
  const steps = server.sql(
    database,
    `INSERT INTO queue.step (firm_id, job_id, class, runtime, step_kind, subject_kind, subject_id, step_key,
                             priority, due_at, crashes, failures, max_crashes, max_failures, state)
     SELECT '${firm}', '${job}', '${of}', '${runtime}', '${code}', 'practice', '${firm}',
            sha256(uuid_send(gen_random_uuid())), 5, now(), 0, 0, 5, 3, 'ready'
       FROM generate_series(1, ${String(count)}) RETURNING id`,
  );
  if (more !== '') server.sql(database, `UPDATE queue.step SET ${more} WHERE job_id = '${job}'`);
  return { job, steps: steps.split('\n') };
}

/** The lines that a program logged, each as its code and its fields. */
export const linesOf = (output: string): Record<string, unknown>[] =>
  output
    .split('\n')
    .slice(0, -1)
    .map((line) => {
      const { code, component, reason, count, op, why } = JSON.parse(line) as Record<
        string,
        unknown
      >;
      const all = { code, component, reason, count, op, why };
      return Object.fromEntries(Object.entries(all).filter(([, value]) => value !== undefined));
    });
