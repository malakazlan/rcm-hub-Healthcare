import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { directoryStore, ObjectStoreError, type ObjectStore } from '@rcm/object-store';
import { startServer } from '@rcm/test-db';
import { bringRows, productDatabase, productPooler, tables } from '@rcm/test-product';
import { fileService, FileServiceError, type KeyName, type KeyRefusal } from './index.ts';
import {
  openDesk,
  somebodyWaits,
  type Answer,
  type Desk,
  type Row,
  type Stated,
} from './test-support/desk.ts';
import { readers, readerToken, type Reader, type WantedPart } from './test-support/documents.ts';
import { memoryKeys } from './test-support/memory-keys.ts';
import { a1, a2, b1, firmA, firmB, nowhere, people } from './test-support/uploads.ts';

const server = startServer();
const folder = mkdtempSync(join(tmpdir(), 'rcm-masks-'));
mkdirSync(join(folder, 'objects'));
const store = directoryStore(join(folder, 'objects'));
/** What the store and the keys were asked to let go, in order, and how the next fails. */
const gone: unknown[] = [];
let storeFails = false;
let refusal: KeyRefusal['reason'] | null = null;
/** Runs when bytes are about to go. */
let atDeletion: (() => void) | null = null;
const watched: ObjectStore = {
  ...store,
  delete: async (location) => {
    gone.push(location);
    atDeletion?.();
    if (storeFails) throw new ObjectStoreError('io');
    await store.delete(location);
  },
};
const keys = memoryKeys();
const releasing = {
  ...keys,
  release: (named: KeyName & { reference: string }) => {
    gone.push(named);
    return Promise.resolve(
      refusal === null ? ({ ok: true } as const) : ({ ok: false, reason: refusal } as const),
    );
  },
};
const files = fileService({ store, keys });

let name: string;
let desk: Desk;
/** The same operations on a server whose key client releases nothing yet. */
let without: Desk;
before(async () => {
  name = await productDatabase(server);
  const pooler = await productPooler(server);
  const place = { name, tables, sql: server.sql, url: (login: string) => pooler.url(name, login) };
  desk = openDesk(place, { store: watched, keys: releasing });
  without = openDesk({ ...place, sql: () => '' }, { store: watched, keys });
  await bringRows(server, name, desk.release);
});
beforeEach(() => {
  server.sql(name, 'TRUNCATE files.page_mask, files.page CASCADE');
  desk.clear();
  gone.length = 0;
  storeFails = false;
  refusal = null;
  atDeletion = null;
});
after(async () => {
  await desk.end();
  await without.end();
  rmSync(folder, { recursive: true, force: true });
  server.stop();
});

interface Area {
  left: number;
  top: number;
  width: number;
  height: number;
}
const area = (left: number, top: number, width: number, height: number): Area => ({
  left,
  top,
  width,
  height,
});
/** The number on a cheque, invented. */
const number = area(100, 200, 300, 40);
const wider = area(90, 200, 310, 40);
const confirm = 'file.classify.confirm';
const no = (answer: string) => ({ answer });
const text = (value: string | null): string => (value === null ? 'NULL' : `'${value}'`);
const json = (value: Area | null): string =>
  value === null ? 'NULL' : `'${JSON.stringify(value)}'`;

interface WantedPage {
  part?: string;
  /** Its document, where it has none yet. */
  of?: WantedPart;
  place?: number;
  turn?: number;
  destroyed?: boolean;
}
/** Puts a page of 1,700 by 2,200 points there, with its document, and gives its identifier. */
function placed({
  of = {},
  part,
  place = 1,
  turn = 0,
  destroyed = false,
}: WantedPage = {}): string {
  return server.sql(
    name,
    `INSERT INTO files.page (firm_id, practice_id, part_id, file_page_number, part_page_number, width, height,
                             turn_corrected, drawing_version, unmasked_destroyed_at)
     SELECT firm_id, practice_id, id, ${String(place)}, ${String(place)}, 1700, 2200, ${String(turn)},
            'pd1-pdfium1-pil1', ${destroyed ? 'clock_timestamp()' : 'NULL'}
       FROM files.part WHERE id = '${part ?? desk.placed(of)}' RETURNING id`,
  );
}
interface WantedMask {
  at?: Area | null;
  reason?: string;
  state?: string;
  replaces?: string | null;
  request?: string | null;
}
/** The statement that writes a mask, as code proposes one or a person puts one in force. */
const maskSql = (page: string, wanted: WantedMask = {}): string => {
  const { at = number, reason = 'cheque', state = 'proposed' } = wanted;
  const { replaces = null, request = null } = wanted;
  const isForced = state === 'in_force';
  const person = isForced ? `'${readers.sorter.account}'` : 'NULL';
  return `INSERT INTO files.page_mask (firm_id, practice_id, page_id, whole_page, area, reason, proposed_by_code,
                                       marked_by, confirmed_by, confirmed_at, replaces_id, change_request_id, state)
     SELECT firm_id, practice_id, id, ${String(at === null)}, ${json(at)}, '${reason}', ${String(!isForced)},
            ${person}, ${person}, ${isForced ? 'clock_timestamp()' : 'NULL'},
            ${text(replaces)}, ${text(request)}, '${state}'
       FROM files.page WHERE id = '${page}'`;
};
/** Puts a mask there, with what its page says of it, and gives its identifier. */
const masked = (page: string, wanted: WantedMask = {}): string =>
  server.sql(
    name,
    `WITH told AS (UPDATE files.page SET mask_state = '${wanted.state ?? 'proposed'}' WHERE id = '${page}')
     ${maskSql(page, wanted)} RETURNING id`,
  );
const maskRows = (page: string): Row[] =>
  desk.asked(
    `SELECT id, firm_id, practice_id, whole_page, area, reason, proposed_by_code, marked_by, confirmed_by,
            confirmed_under, confirmed_at IS NOT NULL AS was_confirmed, replaces_id, change_request_id, state
       FROM files.page_mask WHERE page_id = '${page}' ORDER BY id`,
  );
const statesOf = (page: string): unknown[] => maskRows(page).map(({ state }) => state);
const pageRow = (page: string): Row =>
  desk.asked(
    `SELECT mask_state, masked_image, image_hash, version FROM files.page WHERE id = '${page}'`,
  )[0] ?? assert.fail('no page');
const objectState = (object: string): string =>
  server.sql(name, `SELECT state FROM files.stored_object WHERE id = '${object}'`);

type Does = 'mark' | 'confirm' | 'correct' | 'enlarge' | 'view';
const call = (does: Does, input: Row, who: Reader = 'ordinary', key?: string): Promise<Answer> =>
  desk.call(who, `mask.${does}`, { practice: a1, ...input }, key);
const covers = (at: Area | null) => ({ whole_page: at === null, area: at });
const mark = (page: string, at: Area | null, who?: Reader): Promise<Answer> =>
  call('mark', { page, reason: 'cheque', ...covers(at) }, who);
/** What a call made, which has to be good. */
const made = ({ answer, output }: Answer): Row => {
  assert.equal(answer, 'ok');
  return output ?? assert.fail('nothing was made');
};

/** The constraint, or the message, that a statement was refused with, or `done`. */
function refused(work: () => unknown): string {
  try {
    work();
    return 'done';
  } catch (error) {
    const said = String(error);
    return /constraint "(\w+)"/.exec(said)?.[1] ?? /ERROR:\s+(.*)/.exec(said)?.[1] ?? said;
  }
}
/** What the owner of the functions is told when it writes by itself, in the scope of a firm. */
const byOwner = (sql: string, stated: Stated = {}): string =>
  refused(() => desk.under('rcm_owner_files', stated, sql));
const moved = (mask: string, state: string, request: string | null = null): string =>
  `UPDATE files.page_mask SET state = '${state}'${request === null ? '' : `, change_request_id = '${request}'`}
    WHERE id = '${mask}'`;
/** A confirmer of the first practice, with something else in the scope. */
const confirmer = (more: Stated = {}): Stated => ({
  permissions: ['file.view', confirm],
  ...more,
});
const asLogin = (sql: string, more: Stated = {}): string =>
  refused(() => desk.under('rcm_application', confirmer(more), sql));

type Work<T> = Parameters<typeof desk.db.inScope<T>>[1];
async function inScope<T>(who: Reader, work: Work<T>): Promise<T> {
  const answer = await desk.db.inScope(readerToken(who), work);
  assert.ok(answer.opened);
  return answer.value;
}
/** Keeps an image of a page, as a view of it does, and gives its object. */
async function kept(page: string): Promise<{ id: string; token: string }> {
  async function* bytes() {
    yield await Promise.resolve(randomBytes(64));
  }
  const actor = { user: readers.sorter.account };
  const owner = { type: 'page', id: page };
  const { id, objectToken } = await inScope('sorter', (tx) =>
    files.storeObject(tx, { owner, practice: a1, actor }, bytes()),
  );
  server.sql(
    name,
    `UPDATE files.page AS g SET masked_image = s.id, image_hash = s.content_hash
       FROM files.stored_object AS s WHERE s.id = '${id}' AND g.id = '${page}'`,
  );
  return { id, token: objectToken };
}
const inStore = (token: string): Promise<boolean> =>
  store.head(`${token.slice(0, 2)}/${token}`).then((found) => found !== null);

test('masks: a proposed area is confirmed and the page is in force; corrected and the old row is replaced; a page without a proposal is marked whole by hand and is in force [FR-P4-142]', async () => {
  const { account } = readers.ordinary;
  const byThem = {
    firm_id: firmA,
    practice_id: a1,
    confirmed_by: account,
    confirmed_under: confirm,
    was_confirmed: true,
    change_request_id: null,
    state: 'in_force',
  };

  const first = placed();
  const proposal = masked(first, { reason: 'card' });
  assert.deepEqual(made(await call('confirm', { page: first, mask: proposal })), {
    mask: proposal,
    mask_state: 'in_force',
  });
  assert.deepEqual(maskRows(first), [
    {
      ...byThem,
      id: proposal,
      whole_page: false,
      area: number,
      reason: 'card',
      proposed_by_code: true,
      marked_by: null,
      replaces_id: null,
    },
  ]);
  assert.deepEqual(pageRow(first), {
    mask_state: 'in_force',
    masked_image: null,
    image_hash: null,
    version: 2,
  });

  // A proposal can be corrected to less than it was, and to the whole page.
  for (const at of [area(110, 210, 10, 10), null]) {
    const page = placed();
    const wrong = masked(page, { reason: 'card' });
    const { mask, mask_state } = made(await call('correct', { page, mask: wrong, ...covers(at) }));
    assert.equal(mask_state, 'in_force');
    const [old, corrected, ...more] = maskRows(page);
    assert.deepEqual(more, []);
    assert.deepEqual([old?.id, old?.state, old?.area], [wrong, 'replaced', number]);
    assert.deepEqual([old?.confirmed_by, old?.confirmed_under], [null, null]);
    assert.deepEqual(corrected, {
      ...byThem,
      id: mask,
      whole_page: at === null,
      area: at,
      reason: 'card',
      proposed_by_code: false,
      marked_by: account,
      replaces_id: wrong,
    });
    assert.deepEqual([pageRow(page).mask_state, pageRow(page).version], ['in_force', 2]);
  }

  const missed = placed();
  const { mask } = made(await mark(missed, null));
  assert.deepEqual(maskRows(missed), [
    {
      ...byThem,
      id: mask,
      whole_page: true,
      area: null,
      reason: 'cheque',
      proposed_by_code: false,
      marked_by: account,
      replaces_id: null,
    },
  ]);
  assert.equal(pageRow(missed).mask_state, 'in_force');
});

test('masks: a page says that a mask is proposed for as long as one is, whatever is in force beside it [FR-P4-142]', async () => {
  const page = placed();
  const one = masked(page);
  const two = masked(page, { at: area(0, 0, 5, 5) });
  // A mark, a confirmation and an enlargement, and a proposal waits through all of them.
  const { mask, mask_state } = made(await mark(page, area(500, 500, 10, 10)));
  assert.equal(mask_state, 'proposed');
  assert.equal(made(await call('confirm', { page, mask: one })).mask_state, 'proposed');
  const more = await call('enlarge', { page, mask, ...covers(area(500, 500, 20, 20)) });
  assert.equal(made(more).mask_state, 'proposed');
  assert.deepEqual([pageRow(page).mask_state, pageRow(page).version], ['proposed', 4]);
  // The last one is decided.
  const last = await call('correct', { page, mask: two, ...covers(area(1, 1, 2, 2)) });
  assert.equal(made(last).mask_state, 'in_force');
  assert.deepEqual([pageRow(page).mask_state, pageRow(page).version], ['in_force', 5]);
  // Of another page nothing was read or written.
  const other = placed();
  masked(other);
  const beside = placed();
  assert.equal(made(await mark(beside, null)).mask_state, 'in_force');
  assert.deepEqual([pageRow(other).mask_state, pageRow(other).version], ['proposed', 1]);
});

test('masks: a state that an act does not start from is a conflict and changes nothing [FR-P4-142]', async () => {
  const page = placed();
  const proposal = masked(page);
  const whole = { page, mask: proposal, ...covers(null) };
  assert.deepEqual(await call('enlarge', whole), no('conflict'));
  made(await call('confirm', { page, mask: proposal }));
  assert.deepEqual(await call('confirm', { page, mask: proposal }), no('conflict'));
  // What was a proposal is a confirmed mask now, which nobody corrects alone.
  assert.deepEqual(await call('correct', whole), no('conflict'));
  const less = covers(area(110, 210, 10, 10));
  assert.deepEqual(await call('correct', { page, mask: proposal, ...less }), no('conflict'));
  // The same area is in force already.
  assert.deepEqual(await mark(page, number), no('conflict'));
  const same = { page, mask: proposal, ...covers(number) };
  assert.deepEqual(await call('enlarge', same), no('conflict'));
  const { mask } = made(await call('enlarge', { page, mask: proposal, ...covers(wider) }));
  assert.deepEqual(await call('confirm', { page, mask: proposal }), no('conflict'));
  assert.deepEqual(await call('correct', whole), no('conflict'));
  assert.deepEqual(await call('enlarge', whole), no('conflict'));
  assert.deepEqual(
    maskRows(page).map(({ id, state }) => [id, state]),
    [
      [proposal, 'replaced'],
      [mask, 'in_force'],
    ],
  );
  assert.equal(pageRow(page).version, 3);
});

test("masks: one person enlarges a mask to an area that contains the old; a smaller area, a removal and a shrink by the owner's update without a change request are each refused by the guard [FR-P4-148]", async () => {
  const page = placed();
  let mask = masked(page, { state: 'in_force', reason: 'card' });
  // One edge at a time short of the old one, and one that is as large and stands elsewhere.
  for (const at of [
    area(101, 200, 300, 40),
    area(100, 201, 300, 40),
    area(100, 200, 299, 40),
    area(100, 200, 300, 39),
    area(50, 200, 349, 40),
    area(100, 150, 300, 89),
    area(400, 200, 300, 40),
  ]) {
    assert.deepEqual(await call('enlarge', { page, mask, ...covers(at) }), no('conflict'));
    assert.equal(
      byOwner(maskSql(page, { at, state: 'in_force', replaces: mask })),
      'page_mask_smaller_needs_change_request',
      JSON.stringify(at),
    );
  }
  assert.deepEqual(statesOf(page), ['in_force']);
  const { account } = readers.ordinary;
  for (const at of [area(100, 200, 301, 40), area(99, 199, 302, 42), null]) {
    const answer = made(await call('enlarge', { page, mask, ...covers(at) }));
    const row = maskRows(page).at(-1);
    assert.deepEqual(
      [row?.id, row?.area, row?.whole_page, row?.replaces_id, row?.state],
      [answer.mask, at, at === null, mask, 'in_force'],
    );
    assert.deepEqual(
      [row?.reason, row?.marked_by, row?.confirmed_by, row?.confirmed_under, row?.was_confirmed],
      ['card', account, account, confirm, true],
    );
    mask = String(answer.mask);
  }
  assert.deepEqual(statesOf(page), ['replaced', 'replaced', 'replaced', 'in_force']);
  // The whole page is more than any area of it, and than one of the size of the page.
  const all = area(0, 0, 1700, 2200);
  assert.deepEqual(await call('enlarge', { page, mask, ...covers(all) }), no('conflict'));

  assert.equal(byOwner(moved(mask, 'removed')), 'page_mask_removal_needs_change_request');
  assert.equal(byOwner(moved(mask, 'replaced')), 'page_mask_removal_needs_change_request');
  // The area alone, of a mask that has one.
  const ofAnArea = masked(placed());
  const elsewhere = `UPDATE files.page_mask SET area = ${json(wider)} WHERE id = '${ofAnArea}'`;
  assert.equal(
    refused(() => server.sql(name, elsewhere)),
    'page_mask_kept',
  );
  for (const change of [
    `area = '{"left":1,"top":1,"width":1,"height":1}', whole_page = false`,
    'whole_page = false',
    `page_id = '${placed()}'`,
    `reason = 'cheque'`,
    'replaces_id = NULL',
    'proposed_by_code = true',
    `marked_by = '${people.biller.account}'`,
  ]) {
    const sql = `UPDATE files.page_mask SET ${change} WHERE id = '${mask}'`;
    // The owner has no right to these columns, and the guard holds one who has.
    assert.equal(byOwner(sql), 'permission denied for table page_mask', change);
    assert.equal(
      refused(() => server.sql(name, sql)),
      'page_mask_kept',
      change,
    );
  }
});

test('masks: the guard lets a state go one way, and a mask be replaced by one in force that covers it [FR-P4-142, FR-P4-148]', () => {
  const request = randomUUID();
  const two = 'page_mask_removal_needs_change_request';
  const smaller = 'page_mask_smaller_needs_change_request';
  const inside = area(110, 210, 10, 10);

  const page = placed();
  const proposal = masked(page);
  // A proposal goes three ways, and only two people take one away.
  assert.equal(byOwner(moved(proposal, 'removed')), two);
  assert.equal(byOwner(moved(proposal, 'removed', request)), 'done');
  assert.equal(byOwner(moved(proposal, 'replaced')), two);
  const corrected = maskSql(page, { at: inside, state: 'in_force', replaces: proposal });
  assert.equal(byOwner(`${corrected}; ${moved(proposal, 'replaced')}`), 'done');
  // By another proposal it is not replaced: nobody has said yet what is covered.
  const again = maskSql(page, { at: null, replaces: proposal });
  assert.equal(byOwner(`${again}; ${moved(proposal, 'replaced')}`), two);
  // One in force beside that proposal is what counts, whichever came first.
  assert.equal(byOwner(`${again}; ${corrected}; ${moved(proposal, 'replaced')}`), 'done');
  // Nor is a mask replaced by one of another page.
  const other = placed();
  const stray = maskSql(other, { at: null, state: 'in_force', replaces: proposal });
  assert.equal(byOwner(stray), 'page_mask_replaces');
  const ofNothing = maskSql(page, { at: null, state: 'in_force', replaces: nowhere });
  assert.equal(byOwner(ofNothing), 'page_mask_replaces');
  const taken = `UPDATE files.page_mask SET state = 'in_force', confirmed_by = '${readers.sorter.account}',
      confirmed_at = clock_timestamp() WHERE id = '${proposal}'`;
  assert.equal(byOwner(taken), 'done');
  // Less than a proposal, written before that is confirmed, is less than a confirmed mask after.
  assert.equal(byOwner(`${corrected}; ${taken}; ${moved(proposal, 'replaced')}`), smaller);

  const mask = masked(page, { state: 'in_force', at: wider });
  const less = (more: WantedMask = {}) =>
    maskSql(page, { at: inside, state: 'in_force', replaces: mask, ...more });
  assert.equal(byOwner(less()), smaller);
  assert.equal(byOwner(`${less({ request })}; ${moved(mask, 'replaced')}`), 'done');
  assert.equal(byOwner(moved(mask, 'removed', request)), 'done');
  assert.equal(byOwner(moved(mask, 'proposed')), 'page_mask_state');

  // What covered it and is gone again stands in the place of nothing.
  const left = masked(page, { state: 'in_force', at: area(700, 700, 20, 20) });
  const over = masked(page, { state: 'in_force', at: area(690, 690, 40, 40), replaces: left });
  server.sql(name, moved(over, 'removed', randomUUID()));
  assert.equal(byOwner(moved(left, 'replaced')), two);
  // Nothing comes back, and what has ended is replaced by nothing.
  const ends = {
    removed: moved(mask, 'removed', request),
    replaced: `${less({ at: null })}; ${moved(mask, 'replaced')}`,
  };
  for (const [end, ended] of Object.entries(ends)) {
    const others = ['proposed', 'in_force', 'replaced', 'removed'].filter((one) => one !== end);
    for (const back of others) {
      assert.equal(byOwner(`${ended}; ${moved(mask, back)}`), 'page_mask_state', `${end} ${back}`);
    }
    assert.equal(byOwner(`${ended}; ${less({ at: wider })}`), 'page_mask_replaces', end);
  }
  // What is no change of the state is none of its business.
  assert.equal(byOwner(moved(mask, 'in_force')), 'done');
});

test('masks: a step that turns a page turns its masks with it, and no person moves one so [FR-P4-148, FR-P4-144]', () => {
  // Its masks are moved first, and then the page says how it is turned.
  const page = placed();
  const smaller = 'page_mask_smaller_needs_change_request';
  const two = 'page_mask_removal_needs_change_request';
  // 300 by 40 points, a quarter turn further.
  const turned = area(1960, 100, 40, 300);
  const half = area(1300, 1960, 300, 40);
  const job: Stated = { kind: 'job' };
  for (const state of ['proposed', 'in_force']) {
    const mask = masked(page, { state });
    const by = (at: Area | null, more: WantedMask = {}) =>
      `${maskSql(page, { at, state, replaces: mask, ...more })}; ${moved(mask, 'replaced')}`;
    for (const at of [turned, half]) {
      assert.equal(byOwner(by(at), job), 'done', state);
      // The scope of a person: a proposal is corrected by a mask in force, and by no other.
      assert.equal(byOwner(by(at)), state === 'proposed' ? two : smaller, state);
      for (const kind of ['portal', 'operator', 'platform', 'link']) {
        assert.notEqual(byOwner(by(at), { kind }), 'done', `${state} ${kind}`);
      }
    }
    // Another size is no turn, and the insert alone tells it of a mask in force.
    for (const at of [
      area(1960, 100, 40, 299),
      area(1960, 100, 39, 300),
      area(1960, 100, 300, 39),
      area(1960, 100, 299, 40),
      area(1960, 100, 120, 100),
      // Nor is one that leaves the page: its sides are exchanged with those of the mask.
      area(2161, 100, 40, 300),
      area(1960, 1401, 40, 300),
      area(1401, 1960, 300, 40),
      area(1300, 2161, 300, 40),
      // One that lies in the page the other way round alone.
      area(1301, 1801, 40, 300),
      area(1801, 1460, 300, 40),
    ]) {
      const answer = byOwner(by(at), job);
      assert.equal(answer, state === 'proposed' ? two : smaller, `${state} ${JSON.stringify(at)}`);
    }
  }
  // To the edge of the page, on a page that lies on its side already, and a square either way.
  for (const [turn, was, at] of [
    [0, number, area(2160, 1400, 40, 300)],
    [0, number, area(1400, 2160, 300, 40)],
    [90, number, area(1660, 1900, 40, 300)],
    [270, number, area(1900, 1660, 300, 40)],
    [0, area(5, 5, 60, 60), area(2140, 1640, 60, 60)],
    [0, area(5, 5, 60, 60), area(1640, 2140, 60, 60)],
  ] as const) {
    const edge = placed({ turn });
    const mask = masked(edge, { state: 'in_force', at: was });
    const put = (to: Area) => maskSql(edge, { at: to, state: 'in_force', replaces: mask });
    assert.equal(byOwner(put(at), job), 'done', JSON.stringify([turn, at]));
    for (const past of [
      { ...at, left: at.left + 1 },
      { ...at, top: at.top + 1 },
    ]) {
      assert.equal(byOwner(put(past), job), smaller, JSON.stringify([turn, past]));
    }
  }
  // A mask in force does not become a proposal by a turn.
  const force = masked(page, { state: 'in_force', at: wider });
  const proposed = maskSql(page, { at: area(1960, 90, 40, 310), replaces: force });
  assert.equal(byOwner(`${proposed}; ${moved(force, 'replaced')}`, job), two);
  // What covers the whole page covers it however it is turned: an area does not take its place.
  const whole = masked(page, { state: 'in_force', at: null });
  const less = maskSql(page, { at: turned, state: 'in_force', replaces: whole });
  assert.equal(byOwner(less, job), smaller);
  // Nothing moves on a page whose pictures are gone.
  const last = placed({ destroyed: true });
  const left = masked(last, { state: 'in_force' });
  assert.equal(
    byOwner(maskSql(last, { at: turned, state: 'in_force', replaces: left }), job),
    'page_mask_destroyed_page',
  );
});

test('masks: a request pays for one reduction, and is written with it alone [FR-P4-148]', () => {
  const request = randomUUID();
  const another = randomUUID();
  const page = placed();
  const first = masked(page, { state: 'in_force', at: wider });
  const inside = area(110, 210, 10, 10);
  const less = masked(page, { state: 'in_force', at: inside, replaces: first, request });
  server.sql(name, moved(first, 'replaced'));
  const two = 'page_mask_removal_needs_change_request';
  // What it made smaller it neither removes nor makes smaller once more.
  assert.equal(byOwner(moved(less, 'removed')), two);
  assert.equal(byOwner(moved(less, 'removed', request)), two);
  const without = `UPDATE files.page_mask SET state = 'removed', change_request_id = NULL WHERE id = '${less}'`;
  assert.equal(byOwner(without), two);
  assert.equal(byOwner(moved(less, 'removed', another)), 'done');
  const least = (by: string) =>
    maskSql(page, { at: area(111, 211, 2, 2), state: 'in_force', replaces: less, request: by });
  assert.equal(byOwner(least(request)), 'page_mask_smaller_needs_change_request');
  assert.equal(byOwner(`${least(another)}; ${moved(less, 'replaced')}`), 'done');
  // Nor is one planted on a mask first, taken from it, or exchanged.
  const plain = masked(page, { state: 'in_force', at: area(700, 700, 5, 5) });
  const proposal = masked(page, { at: area(800, 800, 5, 5) });
  const requestOf = (mask: string, to: string) =>
    byOwner(`UPDATE files.page_mask SET change_request_id = ${to} WHERE id = '${mask}'`);
  for (const mask of [plain, proposal, less, first]) {
    assert.equal(requestOf(mask, `'${another}'`), 'page_mask_kept');
  }
  assert.equal(requestOf(less, 'NULL'), 'page_mask_kept');
});

test('masks: who confirmed a mask, under what and when is kept once it is said [FR-P4-148]', () => {
  const page = placed();
  const proposal = masked(page);
  const inForce = masked(page, { state: 'in_force', at: wider });
  const changes = [
    `confirmed_by = '${readers.ordinary.account}'`,
    `confirmed_under = 'statement.sort'`,
    `confirmed_at = clock_timestamp() + interval '1 day'`,
    'confirmed_by = NULL, confirmed_under = NULL, confirmed_at = NULL',
  ];
  const by = `state = 'in_force', confirmed_by = '${readers.sorter.account}', confirmed_at = clock_timestamp()`;
  const set = (mask: string, change: string) =>
    `UPDATE files.page_mask SET ${change} WHERE id = '${mask}'`;
  assert.equal(byOwner(set(proposal, by)), 'done');
  for (const change of changes) {
    assert.equal(byOwner(set(inForce, change)), 'page_mask_kept', change);
    const ended = `${change}, state = 'removed', change_request_id = '${randomUUID()}'`;
    assert.equal(byOwner(set(inForce, ended)), 'page_mask_kept', change);
    assert.equal(byOwner(`${set(proposal, by)}; ${set(proposal, change)}`), 'page_mask_kept');
  }
});

test('masks: a proposal goes without a request while a mask in force covers it, and for as long alone [FR-P4-142, FR-P4-148]', () => {
  const two = 'page_mask_removal_needs_change_request';
  // One edge at a time short of it is not all of it.
  for (const at of [
    area(101, 200, 300, 40),
    area(100, 201, 300, 40),
    area(100, 200, 299, 40),
    area(100, 200, 300, 39),
  ]) {
    const page = placed();
    const proposal = masked(page);
    masked(page, { state: 'in_force', at });
    assert.equal(byOwner(moved(proposal, 'removed')), two, JSON.stringify(at));
  }
  for (const destroyed of [false, true]) {
    const page = placed({ destroyed });
    const proposal = masked(page);
    const whole = masked(page, { at: null });
    const alone = destroyed ? 'page_mask_destroyed_page' : two;
    const gone = (mask: string) => byOwner(moved(mask, 'removed'));
    // Beside it, over a part of it, on another page, and only proposed as well.
    masked(page, { state: 'in_force', at: area(101, 200, 300, 40) });
    masked(placed(), { state: 'in_force', at: null });
    masked(page, { at: number });
    assert.deepEqual([gone(proposal), gone(whole)], [alone, alone]);
    const over = masked(page, { state: 'in_force', at: number });
    assert.deepEqual([gone(proposal), gone(whole)], ['done', alone]);
    // The one that covers it is itself taken away by nobody alone.
    assert.equal(gone(over), alone);
    if (!destroyed) {
      server.sql(name, moved(over, 'removed', randomUUID()));
      assert.equal(gone(proposal), two);
    }
    const all = masked(page, { state: 'in_force', at: null });
    assert.deepEqual([gone(proposal), gone(whole), gone(all)], ['done', 'done', alone]);
  }
});

test('masks: a proposal that a mask in force covers already is answered with that mask, and waits no more [FR-P4-142]', async () => {
  // A cheque and a card that code saw in one place.
  const page = placed();
  const [cheque, card] = [masked(page), masked(page, { reason: 'card' })];
  assert.deepEqual(made(await call('confirm', { page, mask: cheque })), {
    mask: cheque,
    mask_state: 'proposed',
  });
  const old = await kept(page);
  const key = randomUUID();
  for (const again of ['', 'the same call']) {
    const answer = await call('confirm', { page, mask: card }, 'ordinary', key);
    assert.deepEqual(again ? answer.made : answer.output, { mask: cheque, mask_state: 'in_force' });
  }
  assert.deepEqual(statesOf(page), ['in_force', 'removed']);
  assert.deepEqual([pageRow(page).mask_state, pageRow(page).version], ['in_force', 3]);
  assert.equal(maskRows(page)[1]?.confirmed_by, null);
  assert.equal(objectState(old.id), 'discarded');
  assert.deepEqual(await call('confirm', { page, mask: card }), no('conflict'));
  const [, last] = desk.events();
  assert.deepEqual(last?.detail, { reason: 'cheque', whole_page: false, replaces: card });

  // A mark by hand over what code proposed, on a page of its own for each act.
  for (const [does, at] of [
    ['confirm', undefined],
    ['correct', area(110, 210, 10, 10)],
    ['correct', wider],
    ['correct', number],
  ] as const) {
    const one = placed();
    const proposal = masked(one, { reason: 'card' });
    const { mask, mask_state } = made(await mark(one, wider));
    assert.equal(mask_state, 'proposed');
    const input = { page: one, mask: proposal, ...(at && covers(at)) };
    assert.deepEqual(made(await call(does, input)), { mask, mask_state: 'in_force' });
    assert.deepEqual(statesOf(one), ['removed', 'in_force']);
  }
  // A mark of the whole page settles whatever is proposed on it.
  const hidden = placed();
  const [part, full] = [masked(hidden), masked(hidden, { at: null })];
  const { mask: over } = made(await mark(hidden, null));
  for (const mask of [part, full]) {
    assert.equal(made(await call('confirm', { page: hidden, mask })).mask, over);
  }
  assert.deepEqual(statesOf(hidden), ['removed', 'removed', 'in_force']);
  // Whoever corrects it to what is not covered yet has that covered.
  const more = placed();
  const proposal = masked(more, { reason: 'card' });
  made(await mark(more, wider));
  const beyond = area(90, 200, 311, 40);
  const answer = made(await call('correct', { page: more, mask: proposal, ...covers(beyond) }));
  assert.deepEqual(statesOf(more), ['replaced', 'in_force', 'in_force']);
  assert.deepEqual([maskRows(more)[2]?.id, maskRows(more)[2]?.area], [answer.mask, beyond]);
  // So it is where another proposal covers it, or a mask in force that does not cover the proposal.
  for (const [inForce, beside, at] of [
    [wider, null, beyond],
    // One edge at a time beyond the mask in force.
    [wider, null, area(89, 200, 10, 40)],
    [wider, null, area(90, 199, 10, 10)],
    [wider, null, area(390, 200, 11, 10)],
    [wider, null, area(90, 230, 10, 11)],
    [area(110, 210, 10, 10), null, area(111, 211, 2, 2)],
    [area(110, 210, 10, 10), number, area(111, 211, 2, 2)],
  ] as const) {
    masked(placed(), { state: 'in_force', at: null });
    const one = placed();
    const wrong = masked(one, { reason: 'card' });
    masked(one, { at: beside });
    made(await mark(one, inForce));
    made(await call('correct', { page: one, mask: wrong, ...covers(at) }));
    assert.deepEqual(statesOf(one), ['replaced', 'proposed', 'in_force', 'in_force']);
    assert.deepEqual([maskRows(one)[3]?.area, maskRows(one)[3]?.replaces_id], [at, wrong]);
  }
  // And what names the whole page and an area is no mask, whoever calls the function.
  const odd = placed();
  const ofOdd = masked(odd);
  masked(odd, { state: 'in_force', at: wider });
  assert.equal(
    asLogin(`SELECT FROM files.mask_correct('${a1}', '${odd}', '${ofOdd}', true, ${json(number)})`),
    'page_mask_whole_or_area',
  );
  // Where two masks do it, the one that covers what was asked for is told.
  const both = placed();
  const small = masked(both, { at: area(5, 5, 5, 5) });
  made(await mark(both, area(5, 5, 5, 5)));
  const { mask: far } = made(await mark(both, number));
  const inside = { page: both, mask: small, ...covers(area(110, 210, 10, 10)) };
  assert.equal(made(await call('correct', inside)).mask, far);
  assert.deepEqual(statesOf(both), ['removed', 'in_force', 'in_force']);
});

test('masks: with unmasked_destroyed_at set, enlarging is still allowed and every other change is refused [FR-P4-145]', async () => {
  const request = randomUUID();
  const page = placed({ destroyed: true });
  const first = masked(page, { state: 'in_force', reason: 'card' });
  const old = await kept(page);
  const inside = area(110, 210, 10, 10);
  // Two people are refused as well.
  for (const by of [null, request]) {
    const less = maskSql(page, { at: inside, state: 'in_force', replaces: first, request: by });
    assert.equal(byOwner(less), 'page_mask_destroyed_page');
    assert.equal(byOwner(moved(first, 'removed', by)), 'page_mask_destroyed_page');
  }
  const { mask } = made(await call('enlarge', { page, mask: first, ...covers(wider) }));
  assert.deepEqual(statesOf(page), ['replaced', 'in_force']);
  // The picture with less covered is served no more, and is all that is left of the page: it
  // stays in the store for whoever covers more of it.
  assert.deepEqual([pageRow(page).masked_image, pageRow(page).image_hash], [null, null]);
  assert.equal(objectState(old.id), 'stored');
  assert.deepEqual(gone, []);
  assert.ok(await inStore(old.token));

  const proposal = masked(page, { at: area(500, 500, 50, 50) });
  const shrunk = { page, mask: proposal, ...covers(area(510, 510, 10, 10)) };
  assert.deepEqual(await call('correct', shrunk), no('conflict'));
  assert.equal(byOwner(moved(proposal, 'removed', request)), 'page_mask_destroyed_page');
  // A proposal is confirmed as it is, or corrected to more, and something is added.
  made(await call('correct', { ...shrunk, ...covers(area(490, 490, 70, 70)) }));
  const next = masked(page, { at: area(900, 900, 50, 50) });
  made(await call('confirm', { page, mask: next }));
  made(await mark(page, area(1, 1, 1, 1)));
  assert.equal(maskRows(page).filter(({ state }) => state === 'in_force').length, 4);
  assert.equal(maskRows(page).find(({ id }) => id === mask)?.state, 'in_force');
});

test("masks: after a mark, the page's masked_image is cleared, the old object is discarded, and its bytes and its key go after the commit [FR-P4-144]", async () => {
  const page = placed();
  const { mask: marked } = made(await mark(page, number));
  assert.deepEqual(gone, [], 'a page without an image lets nothing go');
  const proposal = masked(page, { at: area(1, 1, 5, 5) });
  const wrong = masked(page, { at: area(9, 9, 5, 5) });
  const acts: [Does, Row][] = [
    ['mark', { reason: 'cheque', ...covers(area(600, 600, 5, 5)) }],
    ['enlarge', { mask: marked, ...covers(wider) }],
    ['confirm', { mask: proposal }],
    ['correct', { mask: wrong, ...covers(area(8, 8, 5, 5)) }],
  ];
  for (const [does, input] of acts) {
    gone.length = 0;
    const old = await kept(page);
    const reference = server.sql(
      name,
      `SELECT key_reference FROM files.stored_object WHERE id = '${old.id}'`,
    );
    // When the bytes go, whoever looks sees already that they are gone.
    let seen: unknown[] = [];
    atDeletion = () => {
      seen = [objectState(old.id), pageRow(page).masked_image, pageRow(page).image_hash];
    };
    const { version } = pageRow(page);
    made(await call(does, { page, ...input }));
    assert.deepEqual(seen, ['discarded', null, null], does);
    // Whoever read the page before learns that it is another by now.
    assert.equal(pageRow(page).version, Number(version) + 1, does);
    assert.deepEqual(gone, [
      `${old.token.slice(0, 2)}/${old.token}`,
      {
        firm: firmA,
        practice: a1,
        objectToken: old.token,
        reference,
        actor: { user: readers.ordinary.account },
      },
    ]);
    assert.equal(await inStore(old.token), false);
    // It is opened by nobody any more, and a check of it changes nothing.
    for (const work of [files.openObject, files.checkObject]) {
      await assert.rejects(
        inScope<unknown>('sorter', (tx) => work(tx, old.id, { user: readers.sorter.account })),
        (error) => error instanceof FileServiceError && error.reason === 'not_found',
      );
    }
    assert.equal(objectState(old.id), 'discarded');
  }
  // An act that is refused lets nothing go.
  gone.length = 0;
  const last = await kept(page);
  assert.deepEqual(await call('confirm', { page, mask: proposal }), no('conflict'));
  assert.deepEqual(gone, []);
  assert.equal(objectState(last.id), 'stored');
  assert.equal(pageRow(page).masked_image, last.id);
  assert.deepEqual(
    desk.lines.filter((line) => !line.includes('operation.refused')),
    [],
  );
});

test('masks: a check that finds an object broken after it was discarded leaves it discarded [FR-P4-144]', async () => {
  const page = placed();
  const { id, token } = await kept(page);
  const actor = { user: readers.sorter.account };
  // The bytes end too early, and the object is discarded before the check says so.
  const cut = fileService({
    store: {
      ...store,
      get: async function* () {
        yield await Promise.resolve(new Uint8Array(3));
        server.sql(name, `UPDATE files.stored_object SET state = 'discarded' WHERE id = '${id}'`);
      },
    },
    keys,
  });
  assert.equal(await inScope('sorter', (tx) => cut.checkObject(tx, id, actor)), 'withheld');
  assert.equal(objectState(id), 'discarded');
  assert.ok(await inStore(token));
});

test('masks: only the image that the page keeps is discarded, and only one that is stored [SR-P4-029]', async () => {
  const page = placed();
  // Another object of the same page, and the image of another one.
  const earlier = await kept(page);
  const other = placed();
  const beside = await kept(other);
  const image = await kept(page);
  made(await mark(page, null));
  assert.deepEqual(
    [earlier, beside, image].map(({ id }) => objectState(id)),
    ['stored', 'stored', 'discarded'],
  );
  assert.equal(pageRow(other).masked_image, beside.id);
  // One that was found broken stays as it was found, and its bytes stay to be looked at.
  gone.length = 0;
  server.sql(name, `UPDATE files.stored_object SET state = 'withheld' WHERE id = '${beside.id}'`);
  made(await mark(other, null));
  assert.equal(objectState(beside.id), 'withheld');
  assert.equal(pageRow(other).masked_image, null);
  assert.deepEqual(gone, []);
  // The owner of the functions changes the state of an object of its firm, and nothing else.
  const change = (sql: string, firm = firmA) =>
    byOwner(
      `WITH u AS (UPDATE files.stored_object SET ${sql} RETURNING id) SELECT 1 / count(*) FROM u`,
      { firm },
    );
  assert.equal(change(`state = 'discarded'`), 'done');
  assert.equal(change(`state = 'discarded'`, firmB), 'division by zero');
  assert.equal(change('size = 1'), 'permission denied for table stored_object');
  assert.equal(change('last_checked_at = NULL'), 'permission denied for table stored_object');
});

test('masks: an image that cannot be let go is told by a code, and the mask is in force all the same [FR-P4-144]', async () => {
  const cases: [string, Desk, () => void, boolean][] = [
    ['the store', desk, () => (storeFails = true), true],
    ['the keys', desk, () => (refusal = 'unavailable'), false],
    ['no way to release a key', without, () => undefined, false],
  ];
  for (const [which, on, fail, isThere] of cases) {
    storeFails = false;
    refusal = null;
    on.lines.length = 0;
    const page = placed();
    const old = await kept(page);
    fail();
    const input = { practice: a1, page, reason: 'cheque', ...covers(null) };
    assert.equal(made(await on.call('ordinary', 'mask.mark', input)).mask_state, 'in_force');
    assert.equal(objectState(old.id), 'discarded');
    assert.equal(await inStore(old.token), isThere, which);
    const [line, ...more] = on.lines.map((one) => JSON.parse(one) as Row);
    assert.deepEqual(more, []);
    assert.deepEqual([line?.level, line?.code], ['error', 'mask.old_image_kept'], which);
    const said = on.lines.join('\n');
    for (const secret of [old.id, old.token, page]) assert.ok(!said.includes(secret));
  }
});

test("masks: a login role cannot insert or update page_mask or page; the four functions do, under the scope's practice [SR-P4-029]", () => {
  const page = placed();
  const proposal = masked(page);
  const force = masked(page, { state: 'in_force', at: wider });
  for (const role of ['rcm_application', 'rcm_job_normal']) {
    for (const sql of [
      'SELECT FROM files.page',
      'SELECT FROM files.page_mask',
      'UPDATE files.page SET version = 9',
      moved(proposal, 'in_force'),
      `INSERT INTO files.page_mask (firm_id) VALUES ('${firmA}')`,
      `INSERT INTO files.page (firm_id) VALUES ('${firmA}')`,
    ]) {
      const said = refused(() => desk.under(role, confirmer(), sql));
      assert.match(said, /^permission denied for table page(?:_mask)?$/, `${role} ${sql}`);
    }
  }
  const marked = (of = page, practice: string | null = a1): string =>
    `SELECT mask FROM files.mask_mark(${text(practice)}, '${of}', 'cheque', true, NULL)`;
  const all: Record<string, string> = {
    mask_mark: marked(),
    mask_confirm: `SELECT mask FROM files.mask_confirm('${a1}', '${page}', '${proposal}')`,
    mask_correct: `SELECT mask FROM files.mask_correct('${a1}', '${page}', '${proposal}', true, NULL)`,
    mask_enlarge: `SELECT mask FROM files.mask_enlarge('${a1}', '${page}', '${force}', true, NULL)`,
    masks_of: `SELECT id FROM files.masks_of('${a1}', '${page}')`,
  };
  const may = 'a mask is set by a person who may';
  const hidden = 'not_found';
  for (const [does, sql] of Object.entries(all)) {
    assert.equal(asLogin(sql), 'done', does);
    assert.equal(asLogin(sql, { all: true, practices: [] }), 'done', does);
    // The permission for another practice, for what is one's own, or none of it.
    assert.equal(asLogin(sql, { practices: [a2] }), hidden, does);
    assert.equal(asLogin(sql, { marks: ['firm', 'own'] }), may, does);
    assert.equal(asLogin(sql, { permissions: ['file.view'] }), may, does);
    assert.equal(asLogin(sql, { permissions: [confirm] }), hidden, does);
    assert.equal(asLogin(sql, { firm: firmB, practices: [b1], all: true }), hidden, does);
    for (const kind of ['job', 'portal', 'platform', 'operator', 'link']) {
      assert.equal(asLogin(sql, { kind }), may, `${does} ${kind}`);
    }
    assert.equal(
      refused(() => desk.under('rcm_job_normal', confirmer(), sql)),
      `permission denied for function ${does}`,
    );
  }
  // The practice that is named is that of the page, for one who works for both.
  const both = { practices: [a1, a2] };
  const elsewhere = placed({ of: { practice: a2 } });
  assert.equal(asLogin(marked(page, a2), both), hidden);
  assert.equal(asLogin(marked(elsewhere, a2), both), 'done');
  assert.equal(asLogin(marked(elsewhere), both), hidden);
  assert.equal(asLogin(marked(nowhere), both), hidden);
  assert.equal(asLogin(marked(page, null), both), hidden);
  assert.deepEqual(statesOf(page), ['proposed', 'in_force']);
});

test('masks: an area lies within its page as it is turned, and one of its size does [FR-P4-142]', async () => {
  // The width and the height of the page as a person sees it.
  for (const [turn, wide, high] of [
    [0, 1700, 2200],
    [90, 2200, 1700],
    [180, 1700, 2200],
    [270, 2200, 1700],
  ] as const) {
    const page = placed({ turn });
    for (const at of [
      area(1, 0, wide, 1),
      area(0, 1, 1, high),
      area(wide, 0, 1, 1),
      area(0, high, 1, 1),
    ]) {
      assert.deepEqual(await mark(page, at), no('conflict'), JSON.stringify([turn, at]));
    }
    const proposal = masked(page);
    const force = masked(page, { state: 'in_force', at: area(5, 5, 5, 5) });
    const larger = covers(area(0, 0, wide + 1, high));
    for (const [does, mask] of [
      ['correct', proposal],
      ['enlarge', force],
    ] as const) {
      assert.deepEqual(await call(does, { page, mask, ...larger }), no('conflict'), does);
    }
    // The last point of the page belongs to it.
    made(await mark(page, area(wide - 1, high - 1, 1, 1)));
    made(await mark(page, area(0, 0, wide, high)));
    // Beside those a whole page is marked, and the page has them all in force.
    made(await mark(page, null));
    assert.equal(statesOf(page).filter((state) => state === 'in_force').length, 4);
  }
  const page = placed();
  for (const at of [area(0, 0, 2 ** 31, 1), area(0, 0, Number.MAX_SAFE_INTEGER, 1)]) {
    assert.deepEqual(await mark(page, at), no('conflict'));
  }
  const outside = json(area(1, 0, 1700, 1));
  const marked = (at: string) =>
    asLogin(`SELECT FROM files.mask_mark('${a1}', '${page}', 'cheque', false, ${at})`);
  assert.equal(marked(outside), 'page_mask_area_outside');
  // One that is not whole is outside, whoever calls the function.
  assert.equal(marked(`'{"left":1}'`), 'page_mask_area_outside');
});

test('masks: an input says one area or the whole page, in whole points [FR-P4-142]', async () => {
  const page = placed();
  const whole = { page, reason: 'cheque', ...covers(null) };
  const of = (at: unknown): Row => ({ ...whole, whole_page: false, area: at });
  const wrong: Row[] = [
    { ...whole, area: number },
    of(null),
    of({ ...number, left: -1 }),
    of({ ...number, top: -1 }),
    of({ ...number, width: 0 }),
    of({ ...number, height: 0 }),
    of({ ...number, left: 0.5 }),
    of({ ...number, name: 'Zzyzx Marker' }),
    of({ left: 1, top: 1, width: 1 }),
    { ...whole, reason: 'other' },
    { ...whole, note: 'Zzyzx Marker' },
    { ...whole, whole_page: 'true' },
  ];
  for (const input of wrong) {
    assert.equal((await call('mark', input)).answer, 'invalid_input', JSON.stringify(input));
  }
  const mask = masked(page);
  for (const does of ['correct', 'enlarge'] as const) {
    const input = { page, mask, whole_page: true, area: number };
    assert.equal((await call(does, input)).answer, 'invalid_input', does);
  }
  assert.deepEqual(statesOf(page), ['proposed']);
});

test('masks: who may confirm for the practice does, and a page or a mask that is not theirs is not found [SR-P4-029, FR-P4-130]', async () => {
  const page = placed();
  const mask = masked(page);
  const acts = (of: string, on = mask): [Does, Row][] => [
    ['mark', { page: of, reason: 'cheque', ...covers(null) }],
    ['confirm', { page: of, mask: on }],
    ['correct', { page: of, mask: on, ...covers(null) }],
    ['enlarge', { page: of, mask: on, ...covers(null) }],
    ['view', { page: of }],
  ];
  for (const [does, input] of acts(page)) {
    // One who may see the document and decides nothing of it, and one of another practice.
    assert.deepEqual(await call(does, input, 'manager'), no('refused'), does);
    assert.deepEqual(await call(does, input, 'neighbour'), no('refused'), does);
    const elsewhere = { ...input, practice: a2 };
    assert.deepEqual(await call(does, elsewhere), no('not_found'), does);
    assert.deepEqual(await call(does, elsewhere, 'sorter'), no('not_found'), does);
  }
  // A contract is seen by a holder of its permission alone, also by one who may confirm.
  const contract = placed({ of: { kind: 'insurer_contract' } });
  const ofContract = masked(contract);
  const removed = placed({ of: { state: 'removed' } });
  const unsafe = placed({ of: { fileStateOk: false } });
  for (const [hidden, on] of [
    [contract, ofContract],
    [removed, masked(removed)],
    [unsafe, masked(unsafe)],
    [nowhere, mask],
  ] as const) {
    for (const [does, input] of acts(hidden, on)) {
      assert.deepEqual(await call(does, input), no('not_found'), does);
    }
  }
  assert.equal((await call('view', { page: contract }, 'contracts')).answer, 'ok');
  made(await call('confirm', { page: contract, mask: ofContract }, 'contracts'));
  assert.deepEqual(await mark(page, null, 'contracts'), no('not_found'));
  // A mask of another page is not one of this page, whoever sees both.
  const other = placed();
  for (const [does, input] of acts(other).slice(1, 4)) {
    assert.deepEqual(await call(does, input), no('not_found'), does);
  }
  assert.deepEqual(statesOf(page), ['proposed']);
  assert.deepEqual(statesOf(other), []);
});

test('masks: a page of a reference document of the firm is masked by who may confirm for the firm [FR-P4-141, FR-P4-153, SR-P4-029]', async () => {
  const page = placed({ of: { practice: null, kind: 'insurer_reference_document' } });
  const ofFirm = { page, practice: null };
  const put = async (does: Does, input: Row = {}) =>
    made(await call(does, { ...ofFirm, ...input }, 'librarian'));
  const { mask } = await put('mark', { reason: 'cheque', ...covers(number) });
  await put('enlarge', { mask, ...covers(wider) });
  await put('confirm', { mask: masked(page, { at: area(1, 1, 5, 5) }) });
  await put('correct', { mask: masked(page, { at: area(9, 9, 5, 5) }), ...covers(null) });
  assert.equal(((await put('view')).masks as Row[]).length, 3);
  assert.deepEqual(
    maskRows(page).map(({ practice_id }) => practice_id),
    [null, null, null, null, null],
  );
  // There is no practice for the event, so the detail names the page.
  const events = desk.events();
  assert.equal(events.length, 5);
  for (const { practice, type, record, detail } of events) {
    assert.deepEqual([practice, type, record], [null, null, null]);
    assert.equal((detail as Row).page, page);
  }
  assert.deepEqual(events[0]?.detail, {
    page,
    reason: 'cheque',
    whole_page: false,
    replaces: null,
  });

  const ofPractice = placed();
  const proposal = masked(ofPractice);
  const acts = (of: string, on: unknown): [Does, Row][] => [
    ['mark', { page: of, reason: 'cheque', ...covers(null) }],
    ['confirm', { page: of, mask: on }],
    ['correct', { page: of, mask: on, ...covers(null) }],
    ['enlarge', { page: of, mask: on, ...covers(null) }],
    ['view', { page: of }],
  ];
  for (const [does, input] of acts(ofPractice, proposal)) {
    // Whoever names no practice finds no page of one.
    assert.deepEqual(await call(does, { ...input, practice: null }, 'sorter'), no('not_found'));
  }
  for (const [does, input] of acts(page, mask)) {
    // Neither the permission for a practice nor one for the firm opens a manual by itself.
    for (const who of ['ordinary', 'sorter'] as const) {
      assert.deepEqual(await call(does, { ...input, practice: null }, who), no('not_found'), does);
    }
    assert.deepEqual(await call(does, input, 'librarian'), no('not_found'), does);
  }
  assert.deepEqual(statesOf(ofPractice), ['proposed']);
  // Whoever sees the manual and confirms for the practices alone does not confirm for the firm.
  const marked = `SELECT FROM files.mask_mark(NULL, '${page}', 'card', true, NULL)`;
  const permissions = ['playbook.view', confirm];
  assert.equal(asLogin(marked, { permissions }), 'page_mask_in_force_once');
  assert.equal(
    asLogin(marked, { permissions, marks: ['firm', 'assigned'] }),
    'a mask is set by a person who may',
  );
});

test('masks: an object that was discarded stays so, whoever writes its state [FR-P4-144, SR-P4-029]', async () => {
  const { id } = await kept(placed());
  const to = (state: string) =>
    `UPDATE files.stored_object SET state = '${state}' WHERE id = '${id}'`;
  for (const role of ['rcm_application', 'rcm_owner_files']) {
    const told = (sql: string) => refused(() => desk.under(role, confirmer(), sql));
    for (const state of ['stored', 'withheld', 'discarded']) {
      assert.equal(told(to(state)), 'done', `${role} ${state}`);
    }
    for (const back of ['stored', 'withheld']) {
      const sql = `${to('discarded')}; ${to(back)}`;
      assert.equal(told(sql), 'stored_object_discarded_final', `${role} ${back}`);
    }
    assert.equal(told(`${to('discarded')}; ${to('discarded')}`), 'done', role);
  }
  // The rights of the table name the columns, and the time of a check may still be written.
  const checked = `UPDATE files.stored_object SET last_checked_at = now() WHERE id = '${id}'`;
  assert.equal(asLogin(`${to('discarded')}; ${checked}`), 'done');
});

test('masks: a page of a document that is held for a card is confirmed, and one that is held for anything else is not found [FR-P4-145, SR-P4-029]', async () => {
  const heldFor = (
    reason: string | null,
    of: WantedPart = {},
    state = 'held',
  ): [page: string, mask: string] => {
    const page = placed({ of });
    server.sql(
      name,
      `UPDATE files.part SET state = '${state}', reason = ${text(reason)}
        WHERE id = (SELECT part_id FROM files.page WHERE id = '${page}')`,
    );
    return [page, masked(page, { reason: 'card' })];
  };
  const [page, mask] = heldFor('card_data');
  assert.equal((made(await call('view', { page })).masks as Row[]).length, 1);
  made(await call('confirm', { page, mask }));
  const ofPage = `(SELECT part_id FROM files.page WHERE id = '${page}')`;
  assert.equal(server.sql(name, `SELECT state FROM files.part WHERE id = ${ofPage}`), 'held');
  // Through the document itself it is as hidden as before.
  const part = server.sql(name, `SELECT ${ofPage}`);
  assert.deepEqual(
    await desk.call('ordinary', 'document.open', { practice: a1, part }),
    no('not_found'),
  );
  // Whoever asks the gate of the masks for themselves learns the same.
  const shown = (more: Stated): string =>
    desk.under(
      'rcm_owner_files',
      more,
      `SELECT files.mask_part_visible(p) FROM files.part AS p WHERE p.id = '${part}'`,
    );
  assert.equal(shown(confirmer()), 't');
  assert.equal(shown({ permissions: ['file.view'] }), 'f');
  assert.equal(shown(confirmer({ marks: ['firm', 'own'] })), 'f');
  for (const [hidden, on] of [
    heldFor(null),
    heldFor('confidence_low'),
    heldFor('failed_later_scan'),
    // The gate asks for the kind and the file as ever, and a card opens no other state.
    heldFor('card_data', { kind: 'insurer_contract' }),
    heldFor('card_data', { fileStateOk: false }),
    heldFor('card_data', {}, 'being_erased'),
    heldFor('card_data', {}, 'quarantined'),
  ]) {
    assert.deepEqual(await call('view', { page: hidden }), no('not_found'));
    assert.deepEqual(await call('confirm', { page: hidden, mask: on }), no('not_found'));
  }
});

test('masks: mask.view lists what is proposed and in force, and not what was replaced or removed [FR-P4-142]', async () => {
  const page = placed();
  assert.deepEqual(made(await call('view', { page })), { masks: [] });
  const proposal = masked(page, { reason: 'card' });
  const first = masked(page, { state: 'in_force', at: area(1, 2, 3, 4) });
  const { mask } = made(await call('enlarge', { page, mask: first, ...covers(null) }));
  const removed = masked(page, { at: area(7, 7, 7, 7) });
  server.sql(name, moved(removed, 'removed', randomUUID()));
  masked(placed());
  const [one, two, ...more] = made(await call('view', { page })).masks as Row[];
  assert.deepEqual(more, []);
  assert.deepEqual(one, {
    id: proposal,
    state: 'proposed',
    reason: 'card',
    whole_page: false,
    area: number,
    proposed_by_code: true,
    confirmed_at: null,
  });
  const { confirmed_at, ...rest } = two ?? {};
  assert.deepEqual(rest, {
    id: mask,
    state: 'in_force',
    reason: 'cheque',
    whole_page: true,
    area: null,
    proposed_by_code: false,
  });
  assert.ok(Math.abs(Date.now() - Date.parse(String(confirmed_at))) < 60_000);
});

test("masks: marked, confirmed, corrected and enlarged each leave their event with the reason and the kind of change, and no area's numbers name a person [SR-P4-043, SR-P4-028]", async () => {
  const page = placed();
  const [one, two] = [masked(page, { reason: 'card' }), masked(page, { at: area(7, 7, 7, 7) })];
  made(await mark(page, area(31, 37, 41, 43)));
  made(await call('confirm', { page, mask: one }));
  const { mask } = made(await call('correct', { page, mask: two, ...covers(area(8, 8, 2, 2)) }));
  made(await call('enlarge', { page, mask, ...covers(null) }));
  made(await call('view', { page }));
  assert.deepEqual(await call('confirm', { page, mask: one }), no('conflict'));
  const did = (action: string, detail: Row | null, outcome = 'done') => ({
    action,
    outcome,
    practice: a1,
    type: 'page',
    record: page,
    detail,
  });
  assert.deepEqual(desk.events(), [
    did('mask.marked', { reason: 'cheque', whole_page: false, replaces: null }),
    did('mask.confirmed', { reason: 'card', whole_page: false, replaces: null }),
    did('mask.corrected', { reason: 'cheque', whole_page: false, replaces: two }),
    did('mask.enlarged', { reason: 'cheque', whole_page: true, replaces: mask }),
    did('page.masks_viewed', null),
    did('mask.confirmed', null, 'refused'),
  ]);
  // The name of the file stands in its document, and nowhere else.
  assert.doesNotMatch(JSON.stringify([desk.events(), desk.lines]), /invented name|"left"|area/);
});

test('masks: the same call with its key gives the same mask, and makes no second one [ADR-040]', async () => {
  const page = placed();
  const key = randomUUID();
  const input = { page, reason: 'cheque', ...covers(number) };
  const { mask } = made(await call('mark', input, 'ordinary', key));
  const again = await call('mark', input, 'ordinary', key);
  assert.deepEqual(again, { answer: 'ok', replayed: true, made: { mask, mask_state: 'in_force' } });
  assert.deepEqual(statesOf(page), ['in_force']);
  assert.deepEqual(
    desk.events().map(({ action, detail }) => [action, (detail as Row).replay ?? false]),
    [
      ['mask.marked', false],
      ['mask.marked', true],
    ],
  );
});

test('masks: of two who confirm the same proposal at once one does, and a page of a document waits for another [ADR-055]', async () => {
  const page = placed();
  const mask = masked(page);
  const part = server.sql(name, `SELECT part_id FROM files.page WHERE id = '${page}'`);
  const beside = placed({ part, place: 2 });
  const cases: [string, () => Promise<Answer>, string][] = [
    [
      `files.mask_confirm('${a1}', '${page}', '${mask}')`,
      () => call('confirm', { page, mask }),
      'conflict',
    ],
    [`files.mask_mark('${a1}', '${page}', 'card', true, NULL)`, () => mark(beside, null), 'ok'],
  ];
  for (const [first, second, wanted] of cases) {
    const waits = await inScope('sorter', async (tx) => {
      await tx.query(`SELECT mask FROM ${first}`);
      const waiting = second();
      await somebodyWaits(tx);
      return { waiting };
    });
    assert.equal((await waits.waiting).answer, wanted);
  }
  assert.deepEqual(statesOf(page), ['in_force', 'in_force']);
  assert.deepEqual(statesOf(beside), ['in_force']);
});

test('masks: what became of a page while a mask waited for it is what the mask is judged by [ADR-055]', async () => {
  // Another writer that holds the page alone, as one that turns it or takes it to another document.
  server.sql(
    name,
    `CREATE FUNCTION files.move_page(page uuid, turn smallint, part uuid) RETURNS void
       LANGUAGE sql SECURITY DEFINER AS $$
         UPDATE files.page SET turn_corrected = $2, part_id = coalesce($3, part_id) WHERE id = $1 $$;
     GRANT EXECUTE ON FUNCTION files.move_page(uuid, smallint, uuid) TO rcm_application`,
  );
  // Within the page as it stands, and below its edge once it lies on its side.
  const low = area(100, 1900, 300, 40);
  for (const [turn, part, wanted] of [
    [90, null, 'conflict'],
    [0, desk.placed({}), 'not_found'],
  ] as const) {
    const page = placed();
    const { waiting } = await inScope('sorter', async (tx) => {
      await tx.query('SELECT files.move_page($1, $2, $3)', [page, turn, part]);
      const second = mark(page, low);
      await somebodyWaits(tx);
      return { waiting: second };
    });
    assert.deepEqual(await waiting, no(wanted));
    assert.deepEqual(statesOf(page), []);
  }
});

test('masks: what the guard does not let pass is a refusal in the trail and in the log, not a failure [SR-P4-043]', async () => {
  const page = placed();
  const { mask } = made(await mark(page, number));
  const past = placed({ destroyed: true });
  const proposal = masked(past);
  const less = covers(area(110, 210, 10, 10));
  assert.deepEqual(await mark(page, area(1690, 0, 11, 1)), no('conflict'));
  assert.deepEqual(await call('enlarge', { page, mask, ...less }), no('conflict'));
  assert.deepEqual(await call('correct', { page: past, mask: proposal, ...less }), no('conflict'));
  assert.deepEqual(
    desk.events().map(({ outcome }) => outcome),
    ['done', 'refused', 'refused', 'refused'],
  );
  assert.deepEqual(
    desk.lines.map((line) => (JSON.parse(line) as Row).code),
    ['operation.refused', 'operation.refused', 'operation.refused'],
  );
});

test('masks: no operation here makes a mask smaller or removes one; the guard refuses the rows [SR-P4-040]', async () => {
  const page = placed();
  const { mask } = made(await mark(page, number));
  for (const does of ['remove', 'shrink', 'reduce']) {
    assert.deepEqual(await call(does as Does, { page, mask }), no('not_found'));
  }
  const less = area(110, 210, 10, 10);
  // By every way that one person has.
  for (const does of ['correct', 'enlarge'] as const) {
    assert.deepEqual(await call(does, { page, mask, ...covers(less) }), no('conflict'), does);
  }
  made(await mark(page, less));
  assert.deepEqual(
    maskRows(page).map(({ area: at, state }) => [at, state]),
    [
      [number, 'in_force'],
      [less, 'in_force'],
    ],
  );
  const smaller = maskSql(page, { at: less, state: 'in_force', replaces: String(mask) });
  assert.equal(byOwner(smaller), 'page_mask_smaller_needs_change_request');
  assert.equal(byOwner(moved(String(mask), 'removed')), 'page_mask_removal_needs_change_request');
});
