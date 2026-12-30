import type { LayerWord } from '@rcm/page-child-contract';
import { contrast, type Picture, type Rectangle } from '@rcm/picture';
import { limits, type Word } from '@rcm/read-child-contract';

/** What the file says and the picture does not show, or shows otherwise. */
export interface LayerIssue {
  text: string;
  box: Rectangle;
  state: 'hidden' | 'differing';
}

/** The words of a page, as they are kept. */
export interface PageText {
  words: Word[];
  /** Where the texts of the words are from: a layer that agrees with the picture, or the picture. */
  source: 'text_layer' | 'scan';
  layer: LayerIssue[];
  /** The smallest rectangle around all issues. */
  region: Rectangle | null;
}

/** Type that is smaller is not for a person to see. In points of 1/72 inch. */
const leastType = 5;
const leastContrast = 3;
/** So many points around a word are looked at with it: a hyphen fills its own box. */
const around = 2;
/** The issues that the object of a page lists. */
const mostIssues = 5_000;
/** A word that was read with less than this is marked as doubtful. */
const leastSure = 0.6;

/** What is kept in place of a text that holds digits of the number of a card. */
const withheld = 'withheld';
const [leastDigits, mostDigits] = [13, 19];
const betweenDigits = /^[- \u2010-\u2015\u2212]+$/u;

const hasDigit = /\p{N}/u;
const atItsEnds = /^\p{P}+|\p{P}+$/gu;

/** A text and what it is compared by, where neither of two has a digit or no letter. */
interface Said {
  text: string;
  letters: string | null;
}
function saidBy(text: string): Said {
  if (hasDigit.test(text)) return { text, letters: null };
  const letters = text.normalize('NFKC').toLowerCase().replaceAll(atItsEnds, '');
  return { text, letters: letters === '' ? null : letters };
}
/** An amount, a date, a number or a sign alone has to be the same to the sign, a word in its letters. */
const isSame = (one: Said, other: Said): boolean =>
  one.letters === null || other.letters === null
    ? one.text === other.text
    : one.letters === other.letters;

/** A word that was read, and whether it stands out, once that was measured. */
interface Read {
  word: Word;
  index: number;
  said: Said;
  standsOut?: boolean;
}

/**
 * Compares what the file says of a page with what was read of its picture. A text of the layer
 * is taken only where the reading has a word in that place that says the same, large enough and
 * plain enough to be seen; everything else of it is an issue. The words, their order and their
 * places are those of the reading.
 */
export function compared(
  read: readonly Word[],
  layer: readonly LayerWord[],
  picture: Picture,
  dpi: number,
): PageText {
  const words = [...read];
  const near = byPlace(read);
  const issues: LayerIssue[] = [];
  const cards = ofCards(layer);
  let source: PageText['source'] = 'scan';
  for (const [index, own] of layer.entries()) {
    const { text, box } = own;
    const said = saidBy(text);
    const there = near(box);
    const same = there.find((word) => isSame(said, word.said));
    if (same === undefined || isSmall(own, dpi) || !isPlain(picture, same)) {
      const state = same === undefined && there.length > 0 ? 'differing' : 'hidden';
      issues.push({ text: cards.has(index) ? withheld : text, box, state });
    } else {
      words[same.index] = { ...same.word, text, confidence: 1 };
      source = 'text_layer';
    }
  }
  return { words, source, layer: issues, region: regionOf(issues.map(({ box }) => box)) };
}

/**
 * Which texts hold digits of the number of a card: from 13 to 19 that pass its check, in one text
 * or in several one after the other. It is the rule by which the reading child finds a card in a
 * picture, whose signs may stand between the digits, and whose marks around a word do not count.
 */
function ofCards(layer: readonly LayerWord[]): Set<number> {
  const digits: { digit: number; word: number; begins: boolean; ends: boolean; run: number }[] = [];
  let run = 0;
  layer.forEach(({ text }, word) => {
    const [, within = ''] = /^\(?(.*?)[,.;:)]?$/su.exec(text.normalize('NFKC')) ?? [];
    for (const [part] of within.matchAll(/[0-9]+|[^0-9]+/gu)) {
      if (/^[0-9]/.test(part)) {
        Array.from(part, Number).forEach((digit, at) =>
          digits.push({ digit, word, run, begins: at === 0, ends: at === part.length - 1 }),
        );
      } else if (!betweenDigits.test(part)) run += 1;
    }
  });
  const found = new Set<number>();
  digits.forEach(({ begins, run: of }, first) => {
    if (!begins) return;
    // The digits that would be doubled if the number ended here, and those that would not.
    let [sum, other] = [0, 0];
    for (let at = first; at < first + mostDigits && digits[at]?.run === of; at += 1) {
      const { digit = 0, ends = false } = digits[at] ?? {};
      [sum, other] = [other + digit, sum + ((digit * 2) % 10) + Math.floor(digit / 5)];
      if (at - first + 1 < leastDigits || !ends || sum % 10 !== 0) continue;
      for (const { word } of digits.slice(first, at + 1)) found.add(word);
    }
  });
  return found;
}

/** Finds the words whose box holds the middle of another and lies over half of the smaller. */
function byPlace(read: readonly Word[]): (box: Rectangle) => Read[] {
  // In bands of the page, so that a word is not held against all the others.
  const high = 64;
  const bands = new Map<number, Read[]>();
  read.forEach((of, index) => {
    const { box, text } = of;
    const word = { word: of, index, said: saidBy(text) };
    for (let at = Math.floor(box.top / high); at * high <= box.top + box.height; at += 1) {
      const band = bands.get(at);
      if (band === undefined) bands.set(at, [word]);
      else band.push(word);
    }
  });
  return (box) => {
    const [x, y] = [box.left + box.width / 2, box.top + box.height / 2];
    return (bands.get(Math.floor(y / high)) ?? []).filter(({ word: { box: other } }) => {
      const [right, bottom] = [other.left + other.width, other.top + other.height];
      if (x < other.left || x > right || y < other.top || y > bottom) return false;
      const wide = Math.min(right, box.left + box.width) - Math.max(other.left, box.left);
      const tall = Math.min(bottom, box.top + box.height) - Math.max(other.top, box.top);
      return wide * tall * 2 >= Math.min(box.width * box.height, other.width * other.height);
    });
  };
}

/** The box is that of the letters: `sum` is low in any type, so the type itself is asked. */
const isSmall = ({ box, fontSize }: LayerWord, dpi: number): boolean =>
  fontSize === null ? box.height < Math.round((leastType * dpi) / 72) : fontSize < leastType;

/** Measured once for each word that was read, however many of the layer lie around it. */
function isPlain(picture: Picture, read: Read): boolean {
  read.standsOut ??= (contrast(picture, widened(read.word.box, picture)) ?? 0) >= leastContrast;
  return read.standsOut;
}

function widened({ left, top, width, height }: Rectangle, page: Picture): Rectangle {
  const [from, above] = [Math.max(0, left - around), Math.max(0, top - around)];
  return {
    left: from,
    top: above,
    width: Math.min(page.width, left + width + around) - from,
    height: Math.min(page.height, top + height + around) - above,
  };
}

function regionOf(boxes: readonly Rectangle[]): Rectangle | null {
  if (boxes.length === 0) return null;
  let [left, top, right, bottom] = [Infinity, Infinity, 0, 0];
  for (const box of boxes) {
    left = Math.min(left, box.left);
    top = Math.min(top, box.top);
    right = Math.max(right, box.left + box.width);
    bottom = Math.max(bottom, box.top + box.height);
  }
  return { left, top, width: right - left, height: bottom - top };
}

const placeOf = ({ left, top, width, height }: Rectangle): Rectangle => ({
  ...{ left, top, width, height },
});

/**
 * The words as they are kept: JSON in one form, whatever form the children gave it. Of the
 * issues it lists as many as there is room for. Words alone can be too long for a page.
 */
export function objectOf({ words, source, layer }: PageText): Buffer {
  const kept = words.map(({ number, text, box, confidence, line }) => ({
    ...{ number, text, box: placeOf(box), confidence },
    line: { block: line.block, paragraph: line.paragraph, line: line.line },
    doubtful: confidence < leastSure,
  }));
  const head = `{"version":1,"source":"${source}","words":${JSON.stringify(kept)},"layer":[`;
  const cut = '{"truncated":true}';
  const issues = layer
    .slice(0, mostIssues)
    .map(({ text, box, state }) => JSON.stringify({ text, box: placeOf(box), state }));
  let room = limits.wordsBytes - Buffer.byteLength(`${head}${cut}]}`);
  const fitting = issues.findIndex((issue) => (room -= Buffer.byteLength(issue) + 1) < 0);
  const listed = fitting === -1 ? issues : issues.slice(0, fitting);
  if (listed.length < layer.length) listed.push(cut);
  return Buffer.from(`${head}${listed.join(',')}]}`);
}
