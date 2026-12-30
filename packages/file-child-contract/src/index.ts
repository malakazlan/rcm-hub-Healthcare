import * as z from 'zod';

/** Table 2 of the files, and two bounds of ours. Bytes, but for the counts and the ratios. */
export const limits = Object.freeze({
  file: 209_715_200,
  pages: 2_000,
  megapixels: 100,
  archiveEntries: 1_000,
  archiveExpanded: 2_147_483_648,
  archiveRatio: 100,
  xlsxExpanded: 1_073_741_824,
  xlsxRatio: 100,
  /** An answer lists up to 1,000 names of up to 255 bytes, each written with up to six. */
  answer: 2_097_152,
  entryName: 255,
});

/** What stands in the input directory and in the output directory of a child. */
export const names = Object.freeze({
  input: 'file',
  request: 'request.json',
  answer: 'answer.json',
  entries: 'entries',
});

/** Where the child writes an entry, under the output directory: by its number, never its name. */
export const entryFile = (number: number): string =>
  `${names.entries}/${String(number).padStart(4, '0')}`;

/** The kinds of Table 1 that are accepted at this milestone. */
export const fileKinds = ['pdf', 'png', 'jpeg', 'tiff', 'csv', 'xlsx', 'zip'] as const;
export type FileKind = (typeof fileKinds)[number];

export const refusals = [
  'not_a_kind',
  'kind_not_yet_accepted',
  'password_protected',
  'broken',
  'over_file_size',
  'over_pages',
  'over_megapixels',
  'over_archive_entries',
  'over_archive_expanded',
  'over_archive_ratio',
  'archive_in_archive',
  'archive_link',
  'archive_absolute_path',
  'archive_path_leaves',
  'archive_encrypted',
  'xlsx_macro',
  'xlsx_doctype',
  'xlsx_external_entity',
  'xlsx_external_link',
  'over_xlsx_expanded',
  'over_xlsx_ratio',
  'csv_columns',
  'csv_not_text',
] as const;
export type RefusalReason = (typeof refusals)[number];
export type LimitName = keyof typeof limits;

/** The limit that a refusal names. */
export const limitOfRefusal: Readonly<Partial<Record<RefusalReason, LimitName>>> = Object.freeze({
  over_file_size: 'file',
  over_pages: 'pages',
  over_megapixels: 'megapixels',
  over_archive_entries: 'archiveEntries',
  over_archive_expanded: 'archiveExpanded',
  over_archive_ratio: 'archiveRatio',
  over_xlsx_expanded: 'xlsxExpanded',
  over_xlsx_ratio: 'xlsxRatio',
});

export const CheckRequest = z.strictObject({
  version: z.literal(1),
  declaredSize: z.int().min(1).max(limits.file),
});

/** A file of an archive. Its name can tell of a patient: it stays in the answer. */
export const Entry = z.strictObject({
  number: z.int().min(1).max(limits.archiveEntries),
  name: z
    .string()
    .min(1)
    .max(limits.entryName)
    .refine((name) => !name.includes('\0') && name.isWellFormed()),
  size: z.int().min(1).max(limits.file),
  kind: z.enum(fileKinds),
  /** How it is packed, and where its data stands in the archive: a part is made of it again. */
  method: z.enum(['stored', 'deflate']),
  start: z.int().min(0).max(limits.file),
  packedSize: z.int().min(1).max(limits.file),
});
export type Entry = z.infer<typeof Entry>;

const Accepted = z
  .strictObject({
    version: z.literal(1),
    outcome: z.literal('accepted'),
    kind: z.enum(fileKinds),
    size: z.int().min(1).max(limits.file),
    pages: z.int().min(1).max(limits.pages).optional(),
    width: z.int().min(1).optional(),
    height: z.int().min(1).optional(),
    entries: z.array(Entry).min(1).max(limits.archiveEntries).optional(),
  })
  .refine(hasWhatItsKindHas)
  .refine(({ entries = [] }) => areApart(entries));

const Refused = z
  .strictObject({
    version: z.literal(1),
    outcome: z.literal('refused'),
    reason: z.enum(refusals),
    limit: z.enum(Object.keys(limits) as LimitName[]).optional(),
  })
  .refine(({ reason, limit }) => limit === limitOfRefusal[reason]);

export const CheckAnswer = z.discriminatedUnion('outcome', [Accepted, Refused]);
export type CheckAnswer = z.infer<typeof CheckAnswer>;

/** Whether no two entries share a byte of the archive. */
function areApart(entries: Entry[]): boolean {
  let free = 0;
  return [...entries]
    .sort((one, other) => one.start - other.start)
    .every(({ start, packedSize }) => {
      const isFree = start >= free;
      free = start + packedSize;
      return isFree;
    });
}

interface Facts {
  kind: FileKind;
  pages?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
  entries?: Entry[] | undefined;
}

/** Pages of a PDF and a TIFF, a size of one image, entries of a ZIP: each there and nowhere else. */
function hasWhatItsKindHas({ kind, pages, width, height, entries }: Facts): boolean {
  const isOneImage = kind === 'png' || kind === 'jpeg' || (kind === 'tiff' && pages === 1);
  return (
    (pages !== undefined) === (kind === 'pdf' || kind === 'tiff') &&
    (width !== undefined) === isOneImage &&
    (height !== undefined) === isOneImage &&
    (width ?? 0) * (height ?? 0) <= limits.megapixels * 1_000_000 &&
    (entries !== undefined) === (kind === 'zip') &&
    (entries ?? []).every(
      (entry, at) => entry.number === at + 1 && entry.kind !== 'zip' && entry.kind !== 'xlsx',
    )
  );
}
