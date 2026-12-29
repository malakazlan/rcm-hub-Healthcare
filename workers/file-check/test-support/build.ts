import { crc32, deflateRawSync, deflateSync } from 'node:zlib';

// Every file of the tests is made here from its bytes: none is kept as a file, so that no
// scanner on a developer's machine meets one.

const u16 = (value: number): Buffer => {
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16LE(value);
  return bytes;
};
const u32 = (value: number): Buffer => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
};
const u64 = (value: number): Buffer => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
};
const u32be = (value: number): Buffer => u32(value).reverse();
const u16be = (value: number): Buffer => u16(value).reverse();

export interface PdfOptions {
  /** What `/Count` says, when it is not the number of the page objects. */
  count?: number | string;
  /** More text in the trailer's dictionary. */
  trailer?: string;
  /** Objects written before the others. */
  objects?: string;
  pageTree?: boolean;
  end?: string;
  /** A cross-reference stream in the place of the table and the trailer. */
  crossReferenceStream?: boolean;
  /** The catalogue and the page tree packed into an object stream, as given or as they are. */
  objectStream?: { pack?: (text: string) => Buffer; dictionary?: string };
}

/** A PDF of blank pages. */
export function pdf(pages: number, options: PdfOptions = {}): Buffer {
  const { count = pages, trailer = '', objects = '', pageTree = true, end = '%%EOF\n' } = options;
  const kids = Array.from({ length: pages }, (_, at) => `${String(at + 10)} 0 R`).join(' ');
  const catalogue = '<< /Type /Catalog /Pages 2 0 R >>';
  const tree = `<< /Type /Pages /Kids [${kids}] /Count ${String(count)} >>`;
  const body = [
    '%PDF-1.7\n',
    objects,
    ...(options.objectStream
      ? [objectStream([catalogue, tree], options.objectStream)]
      : [`1 0 obj\n${catalogue}\nendobj\n`, pageTree ? `2 0 obj\n${tree}\nendobj\n` : '']),
    ...Array.from(
      { length: pages },
      (_, at) =>
        `${String(at + 10)} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 72 72] >>\nendobj\n`,
    ),
  ].join('');
  const dictionary = `/Size ${String(pages + 10)} /Root 1 0 R ${trailer}`;
  const reference = options.crossReferenceStream
    ? `9 0 obj\n<< /Type /XRef ${dictionary} /W [1 2 1] /Length 4 >>\nstream\nabcd\nendstream\nendobj\n`
    : `xref\n0 1\n0000000000 65535 f \ntrailer\n<< ${dictionary} >>\n`;
  return Buffer.from(`${body}${reference}startxref\n${String(body.length)}\n${end}`, 'latin1');
}

/** Objects 1, 2 and so on in a stream: first their numbers and offsets, then their texts. */
export function objectStream(
  objects: string[],
  {
    pack = (text) => deflateSync(text),
    dictionary = '/Filter /FlateDecode',
  }: NonNullable<PdfOptions['objectStream']> = {},
): string {
  let offset = 0;
  const pairs = objects.map((text, at) => {
    const pair = `${String(at + 1)} ${String(offset)} `;
    offset += text.length + 1;
    return pair;
  });
  const first = pairs.join('');
  const data = pack(`${first}${objects.join('\n')}\n`).toString('latin1');
  const counts = `/N ${String(objects.length)} /First ${String(first.length)}`;
  return `8 0 obj\n<< /Type /ObjStm ${counts} ${dictionary} /Length ${String(data.length)} >>\nstream\n${data}\nendstream\nendobj\n`;
}

const pngChunk = (type: string, data: Buffer): Buffer => {
  const named = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  return Buffer.concat([u32be(data.length), named, u32be(crc32(named))]);
};

/** A PNG that states its size and holds no pixel. */
export const png = (width: number, height: number): Buffer =>
  Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', Buffer.concat([u32be(width), u32be(height), Buffer.from([8, 0, 0, 0, 0])])),
    pngChunk('IDAT', Buffer.alloc(0)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);

const jpegSegment = (marker: number, data: Buffer): Buffer =>
  Buffer.concat([Buffer.from([0xff, marker]), u16be(data.length + 2), data]);

/** A JPEG that states its size in a frame of the given marker, after any segments before it. */
export const jpeg = (
  width: number,
  height: number,
  { frame = 0xc0, before = [] as [marker: number, data: Buffer][] } = {},
): Buffer =>
  Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    ...before.map(([marker, data]) => jpegSegment(marker, data)),
    jpegSegment(
      frame,
      Buffer.concat([Buffer.from([8]), u16be(height), u16be(width), Buffer.from([1, 1, 0x11, 0])]),
    ),
    jpegSegment(0xda, Buffer.from([1, 1, 0, 0, 63, 0])),
    Buffer.from([0x00, 0xff, 0xd9]),
  ]);

export interface TiffOptions {
  bigEndian?: boolean;
  /** Where the last page points: 0 ends the chain, and the first page stands at 8. */
  last?: number;
}

/** A TIFF of pages that state their size and hold no pixel. */
export function tiff(
  sizes: [width: number, height: number][],
  { bigEndian = false, last = 0 }: TiffOptions = {},
): Buffer {
  const short = bigEndian ? u16be : u16;
  const long = bigEndian ? u32be : u32;
  const pageBytes = 2 + 2 * 12 + 4;
  const field = (tag: number, value: number): Buffer =>
    Buffer.concat([short(tag), short(4), long(1), long(value)]);
  return Buffer.concat([
    Buffer.from(bigEndian ? 'MM' : 'II'),
    short(42),
    long(8),
    ...sizes.map(([width, height], at) =>
      Buffer.concat([
        short(2),
        field(256, width),
        field(257, height),
        long(at === sizes.length - 1 ? last : 8 + (at + 1) * pageBytes),
      ]),
    ),
  ]);
}

export interface ZipEntry {
  name: string | Buffer;
  data?: Buffer | string;
  deflate?: boolean;
  /** Written in the place of the right values, in both headers. */
  claimedSize?: number;
  crc?: number;
  flags?: number;
  method?: number;
  mode?: number;
  extra?: Buffer;
  /** The local header holds zeros and the sizes follow the data. */
  descriptor?: boolean;
  /** Written in the local header only. */
  local?: { name?: string; size?: number; crc?: number; flags?: number };
  /** Said in both headers of the packed bytes, when it is not their right number. */
  claimedPacked?: number;
  /** Written in the central directory in the place of the right offset. */
  offset?: number;
}

export interface ZipOptions {
  zip64?: boolean;
  comment?: string;
  /** What the end record says, when it is not the number of the entries. */
  count?: number;
  /** What the end record says of the directory's length, when it is not the right one. */
  directoryBytes?: number;
  /** What the large end record says of its own length. */
  largeEndBytes?: number;
  /** What the small end record says beside a large one, in the place of "see there". */
  small?: { count?: number; size?: number; start?: number };
}

/** A ZIP archive with the faults that each entry asks for. */
export function zip(entries: ZipEntry[], options: ZipOptions = {}): Buffer {
  const { zip64 = false, comment = '', count = entries.length } = options;
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  const add = (part: Buffer): void => {
    parts.push(part);
    offset += part.length;
  };
  for (const entry of entries) {
    const name = Buffer.from(entry.name as string);
    const data = Buffer.from((entry.data ?? '') as string);
    const packed = entry.deflate ? deflateRawSync(data) : data;
    const method = entry.method ?? (entry.deflate ? 8 : 0);
    const crc = entry.crc ?? crc32(data);
    const size = entry.claimedSize ?? data.length;
    const flags = (entry.flags ?? 0) | (entry.descriptor ? 8 : 0);
    const at = entry.offset ?? offset;
    const packedSize = entry.claimedPacked ?? packed.length;
    const [localCrc, localPacked, localSize] = entry.descriptor
      ? [0, 0, 0]
      : [entry.local?.crc ?? crc, packedSize, entry.local?.size ?? size];
    const localName = Buffer.from(entry.local?.name ?? name);
    const large = zip64 ? 0xffffffff : null;
    const localExtra = zip64
      ? Buffer.concat([u16(1), u16(16), u64(localSize), u64(localPacked)])
      : Buffer.alloc(0);
    add(
      Buffer.concat([
        ...[
          u32(0x04034b50),
          u16(45),
          u16(entry.local?.flags ?? flags),
          u16(method),
          u32(0),
          u32(localCrc),
        ],
        ...[u32(large ?? localPacked), u32(large ?? localSize)],
        ...[u16(localName.length), u16(localExtra.length), localName, localExtra, packed],
      ]),
    );
    if (entry.descriptor) {
      add(Buffer.concat([u32(0x08074b50), u32(crc), u32(packed.length), u32(size)]));
    }
    const extra = Buffer.concat([
      zip64
        ? Buffer.concat([u16(1), u16(24), u64(size), u64(packedSize), u64(at)])
        : Buffer.alloc(0),
      entry.extra ?? Buffer.alloc(0),
    ]);
    central.push(
      Buffer.concat([
        ...[u32(0x02014b50), u16(0x0314), u16(45), u16(flags), u16(method), u32(0), u32(crc)],
        ...[u32(large ?? packedSize), u32(large ?? size), u16(name.length), u16(extra.length)],
        ...[u16(0), u16(0), u16(0), u32(((entry.mode ?? 0o100644) << 16) >>> 0), u32(large ?? at)],
        ...[name, extra],
      ]),
    );
  }
  const start = offset;
  const directory = Buffer.concat(central);
  add(directory);
  if (zip64) {
    const record = offset;
    add(
      Buffer.concat([
        ...[
          u32(0x06064b50),
          u64(options.largeEndBytes ?? 44),
          u16(45),
          u16(45),
          u32(0),
          u32(0),
          u64(count),
          u64(count),
        ],
        ...[u64(directory.length), u64(start)],
      ]),
    );
    add(Buffer.concat([u32(0x07064b50), u32(0), u64(record), u32(1)]));
  }
  const [records, bytes, where] = zip64
    ? [
        options.small?.count ?? 0xffff,
        options.small?.size ?? 0xffffffff,
        options.small?.start ?? 0xffffffff,
      ]
    : [count, options.directoryBytes ?? directory.length, start];
  add(
    Buffer.concat([
      ...[u32(0x06054b50), u16(0), u16(0), u16(records), u16(records), u32(bytes), u32(where)],
      ...[u16(comment.length), Buffer.from(comment)],
    ]),
  );
  return Buffer.concat(parts);
}

/** The least parts of a workbook, with the given ones added or put in their place. */
export function xlsx(parts: Record<string, string | Buffer | null> = {}): Buffer {
  const types = 'application/vnd.openxmlformats-officedocument.spreadsheetml';
  const all: Record<string, string | Buffer | null> = {
    '[Content_Types].xml':
      '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      `<Override PartName="/xl/workbook.xml" ContentType="${types}.sheet.main+xml"/></Types>`,
    '_rels/.rels':
      '<?xml version="1.0"?><Relationships><Relationship Id="r1" Target="xl/workbook.xml"/></Relationships>',
    'xl/workbook.xml': '<?xml version="1.0"?><workbook><sheets/></workbook>',
    ...parts,
  };
  return zip(
    Object.entries(all).flatMap(([name, data]) =>
      data === null ? [] : [{ name, data, deflate: true }],
    ),
  );
}

/** The first bytes of a program. */
export const program = Buffer.concat([
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]),
  Buffer.alloc(57),
]);

/** An envelope of the standard with nothing in it but its fixed fields, 106 bytes. */
export const x12 = Buffer.from(
  `ISA*00*${' '.repeat(10)}*00*${' '.repeat(10)}*ZZ*${'A'.repeat(15)}*ZZ*${'B'.repeat(15)}` +
    `*260101*0000*^*00501*000000001*0*T*:~\nGS*X~\n`,
);

/** Text of the given length that does not pack to a hundredth of it. */
export const filler = (length: number): string =>
  Array.from({ length: Math.ceil(length / 5) }, (_, at) =>
    String((at * 7_919) % 99_991).padStart(5),
  )
    .join('')
    .slice(0, length);
