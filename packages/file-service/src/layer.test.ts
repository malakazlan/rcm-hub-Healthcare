import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { LayerWord } from '@rcm/page-child-contract';
import type { Picture, Rectangle } from '@rcm/picture';
import { limits, type Word } from '@rcm/read-child-contract';
import { cards } from '@rcm/read-child-test';
import { compared, objectOf, type PageText } from './layer.ts';

const dpi = 200;
const at = (left: number, top: number, width = 60, height = 24): Rectangle => ({
  ...{ left, top, width, height },
});
const read = (...words: [text: string, box: Rectangle, confidence?: number][]): Word[] =>
  words.map(([text, box, confidence = 0.4], index) => ({
    ...{ number: index + 1, text, box, confidence },
    line: { block: 1, paragraph: 1, line: 1 },
  }));
const said = (text: string, box: Rectangle, fontSize: number | null = 12): LayerWord => ({
  ...{ text, box, fontSize },
});

/** A white page with ink in the middle of each of these boxes, black unless another is named. */
function page(boxes: readonly Rectangle[], ink = 0, size = { width: 400, height: 300 }): Picture {
  const points = new Uint8Array(size.width * size.height * 3).fill(255);
  for (const { left, top, width, height } of boxes) {
    for (let y = top; y < top + height; y += 2) {
      points.fill(ink, (y * size.width + left) * 3, (y * size.width + left + width) * 3);
    }
  }
  return { ...size, channels: 3, bits: 8, points };
}
const textsOf = ({ words }: PageText): string[] => words.map(({ text }) => text);
const statesOf = ({ layer }: PageText): string[] =>
  layer.map(({ text, state }) => `${text} ${state}`);

test('layer: a word of the layer that the reading confirms gives its exact signs and is sure, and the others keep theirs [FR-P4-071]', () => {
  const [one, two, three, four] = [at(10, 10), at(100, 10), at(200, 10), at(10, 100)];
  const words = read(['balance', one], ['Due', two], ['1,234.50', three], ['alone', four, 0.7]);
  const found = compared(
    words,
    [said('BALANCE', one), said('Due,', at(102, 12)), said('1,234.50', three)],
    page([one, two, three, four]),
    dpi,
  );
  assert.deepEqual(textsOf(found), ['BALANCE', 'Due,', '1,234.50', 'alone']);
  assert.deepEqual(
    found.words.map(({ confidence }) => confidence),
    [1, 1, 1, 0.7],
  );
  assert.deepEqual([found.source, found.layer, found.region], ['text_layer', [], null]);
  // Where, in which order and in which line a word stands is what was read of it.
  assert.deepEqual(
    found.words.map(({ number, box, line }) => ({ number, box, line })),
    words.map(({ number, box, line }) => ({ number, box, line })),
  );
  // Forms of one letter are one: a joined f and i, and a letter as wide as those beside it.
  const forms = compared(read(['Office', one]), [said('O\u{fb03}ce', one)], page([one]), dpi);
  assert.deepEqual([textsOf(forms), forms.layer], [['O\u{fb03}ce'], []]);
  // Without a layer, and with one of no word that is confirmed, the page is a scan.
  const none = compared(words, [], page([one, two, three, four]), dpi);
  assert.deepEqual(none, { words, layer: [], source: 'scan', region: null });
});

test('layer: a layer whose words are in another order changes no word numbers; a layer word with no read word in its box is hidden [LD-15-114b]', () => {
  const [one, two] = [at(10, 10), at(100, 10)];
  const words = read(['first', one], ['second', two]);
  const other = [said('Second', two), said('First', one), said('unseen', at(200, 200))];
  const found = compared(words, other, page([one, two]), dpi);
  assert.deepEqual(
    found.words.map(({ number, text }) => [number, text]),
    [
      [1, 'First'],
      [2, 'Second'],
    ],
  );
  assert.deepEqual(found.layer, [{ text: 'unseen', box: at(200, 200), state: 'hidden' }]);
  assert.deepEqual(found.region, at(200, 200));
});

test('layer: a word that says another thing than the picture is differing, by one sign where it has a digit [FR-P4-072]', () => {
  const box = at(100, 50);
  const outcomes = (text: string, layer: string): string => {
    const found = compared(read([text, box]), [said(layer, box)], page([box]), dpi);
    assert.deepEqual(textsOf(found), [found.source === 'scan' ? text : layer]);
    assert.deepEqual(found.region, found.source === 'scan' ? box : null);
    return `${found.source} ${statesOf(found).join()}`;
  };
  const same = 'text_layer ';
  assert.equal(outcomes('1.234.50', '1,234.50'), 'scan 1,234.50 differing');
  assert.equal(outcomes('45.00', '45.00,'), 'scan 45.00, differing');
  assert.equal(outcomes('45.00.', '45.00'), 'scan 45.00 differing');
  assert.equal(outcomes('n56', 'N56'), 'scan N56 differing');
  assert.equal(outcomes('45', '\u{ff14}\u{ff15}'), 'scan \u{ff14}\u{ff15} differing');
  assert.equal(outcomes('l0', 'lo'), 'scan lo differing');
  assert.equal(outcomes('denied', 'paid'), 'scan paid differing');
  assert.equal(outcomes('denied', 'de-nied'), 'scan de-nied differing');
  assert.equal(outcomes('"Denied".', '(denied)'), same);
  assert.equal(outcomes('straße', 'STRASSE'), 'scan STRASSE differing');
  // Signs without a letter are compared as they are.
  const signs = ['%-', '.-', '/\u{2014}', '&%', '\u{2022}*', '"('];
  for (const [one = '', other = ''] of signs.map((pair) => Array.from(pair))) {
    assert.equal(outcomes(one, other), `scan ${other} differing`);
    assert.equal(outcomes(other, one), `scan ${one} differing`);
    assert.equal(outcomes(one, one), same);
  }
  // Letters of another script that look like those.
  assert.equal(outcomes('paid', 'p\u{430}id'), 'scan p\u{430}id differing');
});

test('layer: a word is only that of the box that holds its middle and half of the smaller of the two [FR-P4-072]', () => {
  const box = at(100, 50, 40, 20);
  const outcome = (own: Rectangle, text = 'word'): string => {
    const found = compared(read(['word', box]), [said(text, own)], page([box]), dpi);
    return statesOf(found).join();
  };
  assert.equal(outcome(box), '');
  // The middle on the edge of the box is in it, one point further is beside it.
  assert.equal(outcome(at(80, 50, 40, 20)), '');
  assert.equal(outcome(at(120, 50, 40, 20)), '');
  assert.equal(outcome(at(78, 50, 40, 20)), 'word hidden');
  assert.equal(outcome(at(122, 50, 40, 20)), 'word hidden');
  assert.equal(outcome(at(100, 40, 40, 20)), '');
  assert.equal(outcome(at(100, 38, 40, 20)), 'word hidden');
  assert.equal(outcome(at(100, 62, 40, 20)), 'word hidden');
  // A narrow one within it, and a wide one around it: half of the smaller is covered.
  assert.equal(outcome(at(118, 58, 4, 4)), '');
  assert.equal(outcome(at(50, 25, 140, 70)), '');
  // Its middle is there, and only a fifth of the smaller one lies over the other.
  assert.equal(outcome(at(115, 10, 10, 100)), 'word hidden');
  // One that lies around two others, and whose middle is between them, is that of neither.
  const [left, right] = [at(100, 50, 40, 20), at(160, 50, 40, 20)];
  const both = compared(
    read(['one', left], ['word', right]),
    [said('word', at(100, 50, 100, 20))],
    page([left, right]),
    dpi,
  );
  assert.deepEqual([statesOf(both), both.source], [['word hidden'], 'scan']);
  // The same with another text, which no word of that box says.
  assert.equal(outcome(at(80, 50, 40, 20), 'other'), 'other differing');
  assert.equal(outcome(at(78, 50, 40, 20), 'other'), 'other hidden');
});

test('layer: a word that is confirmed counts only from 5 points of type and a contrast of 3 to 1 on [FR-P4-072]', () => {
  const box = at(100, 50);
  const outcome = (picture: Picture, layer: LayerWord): string => {
    const found = compared(read(['word', box]), [layer], picture, dpi);
    // It stays as it was read.
    if (found.source === 'scan') assert.deepEqual(found.words, read(['word', box]));
    return statesOf(found).join();
  };
  const black = page([box]);
  assert.equal(outcome(black, said('word', box, 5)), '');
  assert.equal(outcome(black, said('word', box, 4.99)), 'word hidden');
  assert.equal(outcome(black, said('word', box, 4)), 'word hidden');
  // Low letters of a large type are no small type. Without a size the height of the box says it:
  // 5 of 72 of an inch are 14 points.
  assert.equal(outcome(black, said('word', at(100, 60, 60, 12), 9)), '');
  assert.equal(outcome(black, said('word', at(100, 55, 60, 14), null)), '');
  assert.equal(outcome(black, said('word', at(100, 55, 60, 13), null)), 'word hidden');

  // White on white, black on black, and a grey of 128 that is light: none has two sides.
  assert.equal(outcome(page([]), said('word', box)), 'word hidden');
  const allBlack = page([]);
  allBlack.points.fill(0);
  assert.equal(outcome(allBlack, said('word', box)), 'word hidden');
  assert.equal(outcome(page([box], 128), said('word', box)), 'word hidden');
  assert.equal(outcome(page([box], 127), said('word', box)), '');
  // On a ground of 190 a grey of 127 stands out by 2.15, and one of 90 by 3.71.
  const onGrey = (ink: number): Picture => {
    const picture = page([box], ink);
    return { ...picture, points: picture.points.map((value) => (value === 255 ? 190 : value)) };
  };
  assert.equal(outcome(onGrey(127), said('word', box)), 'word hidden');
  assert.equal(outcome(onGrey(90), said('word', box)), '');
});

test('layer: a sign that fills its box has the paper around it for its contrast, also at the edge of the page [FR-P4-072]', () => {
  const size = { width: 40, height: 30 };
  for (const box of [at(10, 10, 8, 3), at(0, 0, 8, 3), at(32, 27, 8, 3)]) {
    const picture = page([], 0, size);
    for (let y = box.top; y < box.top + box.height; y += 1) {
      const from = (y * size.width + box.left) * 3;
      picture.points.fill(0, from, from + box.width * 3);
    }
    const found = compared(read(['-', box]), [said('-', box)], picture, dpi);
    assert.deepEqual([found.source, found.layer], ['text_layer', []]);
  }
});

test('layer: 20,000 words laid around one that is read measure the picture once [FR-P4-072]', () => {
  const box = at(100, 50);
  const { points, ...rest } = page([box], 128);
  let measured = 0;
  const watched: Picture = {
    ...rest,
    get points() {
      measured += 1;
      return points;
    },
  };
  const whole = at(0, 0, 260, 124); // its middle is that of the box
  const hostile = Array.from({ length: 20_000 }, () => said('word', whole));
  const found = compared(read(['word', box]), hostile, watched, dpi);
  assert.equal(measured, 1);
  assert.equal(found.layer.length, 20_000);
  // And a word that nothing confirms is not looked for in the picture at all.
  compared(read(['word', box]), [said('other', box), said('word', at(0, 200))], watched, dpi);
  assert.equal(measured, 1);
});

test('layer: the number of a card that the picture does not show is kept as the word withheld, with its place [LD-F-75, FR-P4-072, FR-P4-145]', () => {
  const box = (at_: number): Rectangle => at(10, at_ * 20, 60, 10);
  /** What is kept of texts that the picture does not show, one after the other. */
  const kept = (...texts: string[]): string[] => {
    const found = compared(
      [],
      texts.map((text, index) => said(text, box(index))),
      page([]),
      dpi,
    );
    assert.deepEqual(
      found.layer.map((issue) => [issue.box, issue.state]),
      texts.map((_, index) => [box(index), 'hidden']),
    );
    return found.layer.map(({ text }) => text);
  };
  const gone = 'withheld';
  // The numbers of the read child's tests, and by hand the shortest and the longest that pass.
  const card = cards[0].replaceAll(/\D/g, '');
  const [a = '', b = '', c = '', d = ''] = card.match(/.{4}/g) ?? [];
  assert.deepEqual(kept(card), [gone]);
  assert.deepEqual(kept(`${a}-${b}\u{2013}${c}\u{2212}${d}`), [gone]);
  assert.deepEqual(kept(`Card:${card}!`), [gone]);
  assert.deepEqual(kept('PAY', a, b, c, `${d}.`, 'TODAY'), [
    'PAY',
    gone,
    gone,
    gone,
    gone,
    'TODAY',
  ]);
  assert.deepEqual(kept(`(${a},`, `${b},`, c, '-', `${d})`), [gone, gone, gone, '-', gone]);
  assert.deepEqual(kept(...card.split('')), Array(card.length).fill(gone));
  assert.deepEqual(
    kept(card.replaceAll(/\d/g, (one) => String.fromCodePoint(0xff10 + Number(one)))),
    [gone],
  );
  assert.deepEqual(kept('0'.repeat(13)), [gone]);
  assert.deepEqual(kept('0'.repeat(19)), [gone]);
  // A number beside it is not one of its digits, unless the two of them pass as well.
  assert.deepEqual(kept('17', card, '17'), ['17', gone, '17']);
  // Too short, too long, a digit that is wrong, other signs between, and words between.
  const last = String((Number(card.at(-1)) + 1) % 10);
  for (const texts of [
    ...[['0'.repeat(12)], ['0'.repeat(20)], [card.slice(0, -1) + last], [`${a}.${b}.${c}.${d}`]],
    ...[
      [`${a}/${b}`, c, d],
      [a, b, 'to', c, d],
      ['1,234.50', '2027-01-15'],
    ],
  ]) {
    assert.deepEqual(kept(...texts), texts);
  }
  // One that the picture shows otherwise is withheld too, and what is read of it stays.
  const place = at(100, 50);
  const found = compared(read(['PAID', place]), [said(card, place)], page([place]), dpi);
  assert.deepEqual([textsOf(found), statesOf(found)], [['PAID'], [`${gone} differing`]]);
  assert.deepEqual(found.region, place);
  assert.doesNotMatch(objectOf(found).toString(), new RegExp(`${a}|${d}`));
});

test('layer: the region is the smallest rectangle around every word that is flagged [FR-P4-072]', () => {
  const [seen, white, false_] = [at(10, 10), at(300, 200, 50, 20), at(150, 30, 70, 30)];
  const words = read(['seen', seen], ['denied', false_]);
  const found = compared(
    words,
    [said('seen', seen), said('pale', white), said('paid', false_)],
    page([seen, false_]),
    dpi,
  );
  assert.deepEqual(statesOf(found), ['pale hidden', 'paid differing']);
  assert.deepEqual(found.region, { left: 150, top: 30, width: 200, height: 190 });
  assert.deepEqual([found.source, textsOf(found)], ['text_layer', ['seen', 'denied']]);
});

test('layer: the object of a page holds its words in one form and what is flagged beside them, within its bound [FR-P4-072] [FR-P4-074]', () => {
  const box = at(1, 2, 3, 4);
  const line = { block: 1, paragraph: 2, line: 3 };
  const words = [
    { line, confidence: 0.599, box, text: 'a', number: 1 },
    { line, confidence: 0.6, box, text: 'b', number: 2 },
  ];
  const text: PageText = { words, source: 'text_layer', layer: [], region: null };
  const issue = { text: 'x', box, state: 'hidden' as const };
  assert.equal(
    objectOf({ ...text, layer: [issue] }).toString(),
    '{"version":1,"source":"text_layer","words":[' +
      '{"number":1,"text":"a","box":{"left":1,"top":2,"width":3,"height":4},"confidence":0.599,' +
      '"line":{"block":1,"paragraph":2,"line":3},"doubtful":true},' +
      '{"number":2,"text":"b","box":{"left":1,"top":2,"width":3,"height":4},"confidence":0.6,' +
      '"line":{"block":1,"paragraph":2,"line":3},"doubtful":false}],' +
      '"layer":[{"text":"x","box":{"left":1,"top":2,"width":3,"height":4},"state":"hidden"}]}',
  );
  const layerOf = (count: number, long = 1, sign = 'x'): unknown[] => {
    const layer = Array.from({ length: count }, () => ({ ...issue, text: sign.repeat(long) }));
    const object = objectOf({ ...text, layer });
    assert.ok(object.length <= limits.wordsBytes, String(object.length));
    return (JSON.parse(object.toString()) as { layer: unknown[] }).layer;
  };
  assert.equal(layerOf(5_000).length, 5_000);
  assert.deepEqual(layerOf(5_000).at(-1), issue);
  const cut = layerOf(5_001);
  assert.equal(cut.length, 5_001);
  assert.deepEqual(cut.slice(-2), [issue, { truncated: true }]);
  // Where the words leave less room, as many as there is room for.
  const wide = layerOf(5_000, 600);
  assert.ok(wide.length > 3_000 && wide.length < 3_200, String(wide.length));
  assert.deepEqual(wide.at(-1), { truncated: true });
  // The room is counted in bytes, of which this sign has three.
  const signs = layerOf(5_000, 200, '\u{4e00}');
  assert.ok(signs.length > 3_000 && signs.length < 3_200, String(signs.length));
  // Words that leave no room at all are as long as they are: whoever keeps them looks.
  const many = Array.from({ length: 20_000 }, () => ({ ...words[0], text: 'x'.repeat(200) }));
  const full = objectOf({ ...text, words: many as Word[], layer: [issue] });
  assert.ok(full.length > limits.wordsBytes);
  assert.ok(full.toString().endsWith('"layer":[{"truncated":true}]}'));
});
