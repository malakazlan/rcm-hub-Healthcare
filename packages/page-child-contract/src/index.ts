import * as z from 'zod';

/**
 * Table 2 of the files, as far as pages go, and bounds of ours. A survey of 2,000 pages full of
 * text took 5 seconds when it was written: a runner gives it 120.
 */
export const limits = Object.freeze({
  pages: 2_000,
  megapixels: 100,
  /** The pages and the megapixels of one draw request together. */
  drawPages: 10,
  drawMegapixels: 200,
  /** Bytes. An answer lists up to 2,000 pages of up to 47 bytes each. */
  answer: 131_072,
  /** Bytes. One page of 100 megapixels in colour: the longest file that the child writes. */
  pageBytes: 300_000_000,
  /** The points an inch at which a page of a PDF is drawn. An image has its own size. */
  dpi: 200,
  /** The words of the text layer of one page and the bytes of their file: past them it is none. */
  layerWords: 20_000,
  layerBytes: 2_097_152,
  /** The signs of one word. The child makes two of a longer one. */
  layerChars: 200,
});

/** What stands in the input directory and in the output directory of the child. */
export const names = Object.freeze({
  input: 'file',
  request: 'request.json',
  answer: 'answer.json',
  pages: 'pages',
});

/** Where the child writes the points of a page, under the output directory. */
export const pageFile = (number: number): string =>
  `${names.pages}/${String(number).padStart(4, '0')}.raw`;

/** Where the child writes the words that the file itself has for a page. */
export const layerFile = (number: number): string =>
  `${names.pages}/${String(number).padStart(4, '0')}.layer.json`;

/** The kinds of Table 1 that have pages. */
export const pageKinds = ['pdf', 'png', 'jpeg', 'tiff'] as const;
export type PageKind = (typeof pageKinds)[number];

/** Degrees, clockwise. */
export const turns = [0, 90, 180, 270] as const;

const pageNumber = z.int().min(1).max(limits.pages);
const side = z.int().min(1);

const areWithin = (pages: { width: number; height: number }[], megapixels: number): boolean =>
  pages.reduce((sum, { width, height }) => sum + width * height, 0) <= megapixels * 1_000_000;
const rise = (pages: { number: number }[]): boolean =>
  pages.every(({ number }, at) => at === 0 || number > (pages[at - 1]?.number ?? number));

export const SurveyRequest = z.strictObject({
  version: z.literal(1),
  mode: z.literal('survey'),
  kind: z.enum(pageKinds),
});

export const PageToDraw = z.strictObject({
  number: pageNumber,
  turn: z.literal(turns),
  /** Degrees with one decimal, counter-clockwise, applied after the turn. */
  tilt: z.number().min(-45).max(45).multipleOf(0.1),
});
export type PageToDraw = z.infer<typeof PageToDraw>;

export const DrawRequest = z
  .strictObject({
    version: z.literal(1),
    mode: z.literal('draw'),
    kind: z.enum(pageKinds),
    pages: z.array(PageToDraw).min(1).max(limits.drawPages),
  })
  .refine(({ pages }) => rise(pages));

/** For the text that the file has beside its picture. Only a PDF can have one. */
export const LayerRequest = z
  .strictObject({
    version: z.literal(1),
    mode: z.literal('layer'),
    kind: z.enum(pageKinds),
    pages: z.array(PageToDraw).min(1).max(limits.drawPages),
  })
  .refine(({ pages }) => rise(pages));

export const Request = z.discriminatedUnion('mode', [SurveyRequest, DrawRequest, LayerRequest]);
export type Request = z.infer<typeof Request>;

export const refusals = [
  'broken',
  'password_protected',
  'kind_mismatch',
  'over_pages',
  'over_megapixels',
  'page_missing',
  'over_draw_limit',
] as const;
export type RefusalReason = (typeof refusals)[number];

/** The limit that a refusal names. */
export const limitOfRefusal = Object.freeze({
  over_pages: 'pages',
  over_megapixels: 'megapixels',
  over_draw_limit: 'drawMegapixels',
} as const satisfies Partial<Record<RefusalReason, keyof typeof limits>>);

/** The refusals that can be of one page. */
const ofOnePage: readonly RefusalReason[] = ['over_megapixels', 'page_missing', 'broken'];

/** The versions of the child and of what it draws with: another one can draw other points. */
const drawingVersion = z
  .string()
  .max(40)
  .regex(/^pd\d+-pdfium[\d.]+-pil[\d.]+$/);

const Surveyed = z
  .strictObject({
    version: z.literal(1),
    outcome: z.literal('surveyed'),
    kind: z.enum(pageKinds),
    /** Every page of the file, with the size in points that it is drawn at. */
    pages: z
      .array(z.strictObject({ number: pageNumber, width: side, height: side }))
      .min(1)
      .max(limits.pages),
    drawingVersion,
  })
  .refine(({ pages }) =>
    pages.every((page, at) => page.number === at + 1 && areWithin([page], limits.megapixels)),
  );

const DrawnPage = z
  .strictObject({
    number: pageNumber,
    width: side,
    height: side,
    /** Red, green and blue, a byte each: row by row, from the top. */
    channels: z.literal(3),
    bytes: z.int().min(3).max(limits.pageBytes),
  })
  .refine(({ width, height, bytes }) => bytes === width * height * 3);

const Drawn = z
  .strictObject({
    version: z.literal(1),
    outcome: z.literal('drawn'),
    pages: z.array(DrawnPage).min(1).max(limits.drawPages),
    drawingVersion,
  })
  .refine(({ pages }) => rise(pages) && areWithin(pages, limits.drawMegapixels));

const Layered = z
  .strictObject({
    version: z.literal(1),
    outcome: z.literal('layered'),
    pages: z
      .array(
        z.union([
          z.strictObject({
            number: pageNumber,
            words: z.int().min(0).max(limits.layerWords),
            bytes: z.int().min(1).max(limits.layerBytes),
          }),
          /** It has more words, or a longer file, than a page may have: there is no file. */
          z.strictObject({ number: pageNumber, outcome: z.literal('over_limit') }),
        ]),
      )
      .min(1)
      .max(limits.drawPages),
    drawingVersion,
  })
  .refine(({ pages }) => rise(pages));

/** In points of the picture. That it lies in the picture is for the runner to see. */
const Rectangle = z.strictObject({
  left: z.int().min(0),
  top: z.int().min(0),
  width: side,
  height: side,
});

export const LayerWord = z.strictObject({
  text: z.string().min(1).max(limits.layerChars),
  box: Rectangle,
  /** The size of its type as it is drawn, in points of 1/72 inch, or null where none is known. */
  fontSize: z.number().min(0).nullable(),
});
export type LayerWord = z.infer<typeof LayerWord>;

/** The file of one page, in the order that the text has in the PDF. */
export const LayerWords = z.strictObject({
  version: z.literal(1),
  words: z.array(LayerWord).max(limits.layerWords),
});
export type LayerWords = z.infer<typeof LayerWords>;

const Refused = z
  .strictObject({
    version: z.literal(1),
    outcome: z.literal('refused'),
    reason: z.enum(refusals),
    limit: z.enum(Object.values(limitOfRefusal)).optional(),
    page: pageNumber.optional(),
  })
  .refine(
    ({ reason, limit, page }) =>
      limit === (limitOfRefusal as Partial<Record<RefusalReason, string>>)[reason] &&
      (page === undefined || ofOnePage.includes(reason)),
  );

export const Answer = z.discriminatedUnion('outcome', [Surveyed, Drawn, Layered, Refused]);
export type Answer = z.infer<typeof Answer>;
