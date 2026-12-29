import * as z from 'zod';

/** Bounds of one picture and of what is told of it. */
export const limits = Object.freeze({
  /** The points of the picture. */
  megapixels: 100,
  /** The words of a page and the bytes of their file: a page that has more is refused. */
  words: 20_000,
  wordsBytes: 2_097_152,
  /** The signs of one word. The child cuts a longer one. */
  wordChars: 200,
  /** The areas of ink that no word stands for, and the areas proposed. More are put together. */
  notRead: 500,
  proposals: 8,
  /** Bytes. */
  answer: 16_384,
  /** Points an inch. */
  dpi: Object.freeze({ min: 72, max: 600 }),
});

/** What stands in the input directory and in the output directory of the child. */
export const names = Object.freeze({
  input: 'file',
  request: 'request.json',
  answer: 'answer.json',
  /** There when words were read or ink was found that no word stands for. */
  words: 'words.json',
});

/** Degrees, clockwise. */
export const turns = [0, 90, 180, 270] as const;

const version = z.literal(1);
const side = z.int().min(1);

/** The size of the picture in the input file: red, green and blue in a byte each, row by row. */
export const Picture = z
  .strictObject({
    width: side,
    height: side,
    channels: z.literal(3),
    dpi: z.int().min(limits.dpi.min).max(limits.dpi.max),
  })
  .refine(({ width, height }) => width * height <= limits.megapixels * 1_000_000);
export type Picture = z.infer<typeof Picture>;

export const OrientRequest = z.strictObject({
  version,
  mode: z.literal('orient'),
  picture: Picture,
});

export const ReadRequest = z.strictObject({
  version,
  mode: z.literal('read'),
  picture: Picture,
  /** Whether cheques and cards are looked for. Only a test may leave that out. */
  detect: z.boolean(),
});

export const Request = z.discriminatedUnion('mode', [OrientRequest, ReadRequest]);
export type Request = z.infer<typeof Request>;

/** In points of the picture. That it lies in the picture is for the runner to see. */
export const Rectangle = z.strictObject({
  left: z.int().min(0),
  top: z.int().min(0),
  width: side,
  height: side,
});
export type Rectangle = z.infer<typeof Rectangle>;

const share = z.number().min(0).max(1);
const confidence = share.multipleOf(0.001);

export const Word = z.strictObject({
  /** The place of the word in the order of reading, from 1. */
  number: z.int().min(1),
  text: z.string().min(1).max(limits.wordChars),
  box: Rectangle,
  confidence,
  line: z.strictObject({ block: side, paragraph: side, line: side }),
});
export type Word = z.infer<typeof Word>;

/** The words file. A page of ink without a word has one, with no words in it. */
export const Words = z
  .strictObject({
    version,
    words: z.array(Word).max(limits.words),
    /** Ink that no word stands for. */
    notRead: z.array(Rectangle).max(limits.notRead),
  })
  .refine(({ words }) => words.every(({ number }, at) => number === at + 1));
export type Words = z.infer<typeof Words>;

export const proposalKinds = ['cheque', 'card'] as const;

/** Where a cheque or a card may be, and nothing of what stands there. */
export const Proposal = z.strictObject({ kind: z.enum(proposalKinds), area: Rectangle });
export type Proposal = z.infer<typeof Proposal>;

/** The versions of the child, of its engine and of its models: another one can read other words. */
const readerVersion = z
  .string()
  .max(40)
  .regex(/^rd\d+-tess[\d.]+-eng[0-9a-f]{8}-osd[0-9a-f]{8}$/);

const Oriented = z.strictObject({
  version,
  outcome: z.literal('oriented'),
  /** How far the picture is to be turned, clockwise, to stand upright. */
  turn: z.literal(turns),
  confidence: z.number().min(0),
  readerVersion,
});

const Unoriented = z.strictObject({
  version,
  outcome: z.literal('unoriented'),
  reason: z.literal('too_few_characters'),
  readerVersion,
});

const Read = z
  .strictObject({
    version,
    outcome: z.literal('read'),
    words: z.int().min(0).max(limits.words),
    /** The mean over the letters of the words. A page without words has none. */
    meanConfidence: confidence.nullable(),
    /** The part of the points that is ink, with six decimals. */
    inkShare: share,
    readerVersion,
  })
  .refine(({ words, meanConfidence }) => (words === 0) === (meanConfidence === null));

const Proposed = z.strictObject({
  version,
  outcome: z.literal('proposed'),
  proposals: z.array(Proposal).min(1).max(limits.proposals),
  readerVersion,
});

export const refusals = [
  'picture_length',
  'over_megapixels',
  'over_words',
  'engine_failed',
] as const;

const Refused = z.strictObject({
  version,
  outcome: z.literal('refused'),
  reason: z.enum(refusals),
});

export const Answer = z.discriminatedUnion('outcome', [
  Oriented,
  Unoriented,
  Read,
  Proposed,
  Refused,
]);
export type Answer = z.infer<typeof Answer>;
