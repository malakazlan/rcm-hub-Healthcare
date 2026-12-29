import { crc32, deflateSync } from 'node:zlib';

const u16 = (value: number): Buffer => Buffer.from([value >> 8, value & 255]);
const u32 = (value: number): Buffer => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
};

export interface PngParts {
  width: number;
  height: number;
  bits?: number;
  /** 0 grey, 2 colour, 3 a palette, 6 colour with its cover. */
  colourType: number;
  /** The bytes of each row, without its filter. */
  rows: number[][];
  /** Chunks between the header and the data, such as the palette. */
  chunks?: [type: string, data: number[]][];
}

export function png({ width, height, bits = 8, colourType, rows, chunks = [] }: PngParts): Buffer {
  const chunk = (type: string, data: Buffer): Buffer => {
    const named = Buffer.concat([Buffer.from(type), data]);
    return Buffer.concat([u32(data.length), named, u32(crc32(named))]);
  };
  return Buffer.concat([
    Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'),
    chunk(
      'IHDR',
      Buffer.concat([u32(width), u32(height), Buffer.from([bits, colourType, 0, 0, 0])]),
    ),
    ...chunks.map(([type, data]) => chunk(type, Buffer.from(data))),
    chunk('IDAT', deflateSync(Buffer.from(rows.flatMap((row) => [0, ...row])))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export interface TiffFrame {
  width: number;
  height: number;
  /** The bytes of its points: one bit each, white set, or a byte a grey. */
  data: Buffer;
  bits?: 1 | 8 | 16 | 32;
  /** What a sample is, when it is not a plain number: 2 one with a sign, 3 one with a fraction. */
  sampleFormat?: number;
  /** The tag by which a camera says how it was held. */
  orientation?: number;
  /** How the data is written: as it is when this is left out. */
  compression?: number;
  /** Where the data stands, when that is not told as it is. */
  offset?: number;
}

/**
 * Eight points by three as a fax machine writes them, by hand: a white row, which is the one
 * thought above it (1), a black row (001, no white 00110101, eight black 000101), the same row
 * (1, 1) and the end of the data.
 */
export const faxed: TiffFrame = {
  width: 8,
  height: 3,
  compression: 4,
  data: Buffer.from([0b10010011, 0b01010001, 0b01110000, 0b00000001, 0, 0b00010000]),
};

/** A TIFF of these frames. `after` is where the last of them says that one more is. */
export function tiff(frames: TiffFrame[], after = 0): Buffer {
  const parts: Buffer[] = [Buffer.from('MM\0*', 'latin1'), Buffer.alloc(4)];
  let length = 8;
  let next = parts[1];
  for (const frame of frames) {
    const { width, height, data, bits = 1, compression = 1, orientation, offset } = frame;
    const pad = Buffer.alloc(data.length % 2);
    const tags: [tag: number, long: boolean, value: number][] = [
      [256, true, width],
      [257, true, height],
      [258, false, bits],
      [259, false, compression],
      // In what a fax machine writes, white is the zero.
      [262, false, compression === 4 ? 0 : 1],
      [273, true, offset ?? length],
      ...(orientation === undefined ? [] : [[274, false, orientation] as [number, false, number]]),
      [277, false, 1],
      [278, true, height],
      [279, true, data.length],
      ...(frame.sampleFormat === undefined
        ? []
        : [[339, false, frame.sampleFormat] as [number, false, number]]),
    ];
    next?.writeUInt32BE(length + data.length + pad.length);
    next = Buffer.alloc(4);
    const entries = tags.map(([tag, long, value]) =>
      Buffer.concat([
        u16(tag),
        u16(long ? 4 : 3),
        u32(1),
        long ? u32(value) : Buffer.concat([u16(value), u16(0)]),
      ]),
    );
    const added = [data, pad, u16(entries.length), ...entries, next];
    parts.push(...added);
    length += added.reduce((sum, part) => sum + part.length, 0);
  }
  next?.writeUInt32BE(after);
  return Buffer.concat(parts);
}

export interface JpegParts {
  /** In blocks of eight by eight points, each of one colour: what its parts are by the standard. */
  blocks: number[][][];
  /** The one that is drawn in steps, from the coarse to the fine. */
  isProgressive?: boolean;
  /** Segments before the frame, such as what a camera writes. */
  segments?: [marker: number, data: Buffer][];
}

/** A JPEG of flat blocks. Three parts are brightness, blue and red; four are inks, inverted. */
export function jpeg({ blocks, isProgressive = false, segments = [] }: JpegParts): Buffer {
  const segment = (marker: number, data: Buffer): Buffer =>
    Buffer.concat([Buffer.from([0xff, marker]), u16(data.length + 2), data]);
  const parts = blocks[0]?.[0]?.length ?? 0;
  const ids = Array.from({ length: parts }, (_, at) => at + 1);
  const height = u16(blocks.length * 8);
  const width = u16((blocks[0]?.length ?? 0) * 8);

  // Twelve codes of four bits for the lengths of a difference, and one of one bit: no more.
  const lengths = [0x00, ...counts(4, 12), ...Array.from({ length: 12 }, (_, at) => at)];
  const nothing = [0x10, ...counts(1, 1), 0];
  let bits = '';
  const last = ids.map(() => 0);
  for (const block of blocks.flat()) {
    block.forEach((value, part) => {
      const difference = value - 128 - (last[part] ?? 0);
      last[part] = value - 128;
      const size = difference === 0 ? 0 : 32 - Math.clz32(Math.abs(difference));
      const low = difference < 0 ? difference + 2 ** size - 1 : difference;
      bits += size.toString(2).padStart(4, '0');
      if (size > 0) bits += low.toString(2).padStart(size, '0');
      if (!isProgressive) bits += '0';
    });
  }
  // The parts that are scanned, from which of their numbers to which, and the codes.
  const scan = (held: number[], from: number, to: number, codes: string): Buffer[] => {
    const bytes = codes.padEnd(Math.ceil(codes.length / 8) * 8, '1').match(/.{8}/g) ?? [];
    return [
      segment(0xda, Buffer.from([held.length, ...held.flatMap((id) => [id, 0]), from, to, 0])),
      Buffer.from(bytes.flatMap((byte) => (byte === '11111111' ? [255, 0] : [parseInt(byte, 2)]))),
    ];
  };
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    ...segments.map(([marker, held]) => segment(marker, held)),
    // The middle of a block is eight times its value: divided by eight, it is the value.
    segment(0xdb, Buffer.from([0, ...Array<number>(64).fill(8)])),
    segment(
      isProgressive ? 0xc2 : 0xc0,
      Buffer.concat([
        ...[Buffer.of(8), height, width, Buffer.of(parts)],
        ...ids.map((id) => Buffer.of(id, 0x11, 0)),
      ]),
    ),
    segment(0xc4, Buffer.from([...lengths, ...nothing])),
    ...scan(ids, 0, isProgressive ? 0 : 63, bits),
    // Without these a reader would guess what lies between two blocks.
    ...(isProgressive
      ? ids.flatMap((id) => scan([id], 1, 63, '0'.repeat(blocks.flat().length)))
      : []),
    Buffer.from([0xff, 0xd9]),
  ]);
}

/** How many codes there are of each length from 1 to 16 bits. */
const counts = (length: number, count: number): number[] =>
  Array.from({ length: 16 }, (_, at) => (at + 1 === length ? count : 0));

/** The segment by which a camera says how it was held. */
export const heldAs = (orientation: number): [marker: number, data: Buffer] => [
  0xe1,
  Buffer.concat([
    Buffer.from('Exif\0\0MM\0*\0\0\0\x08', 'latin1'),
    ...[u16(1), u16(274), u16(3), u32(1), u16(orientation), u16(0), u32(0)],
  ]),
];
