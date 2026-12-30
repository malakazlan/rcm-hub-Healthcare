import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';

export interface PdfPage {
  /** The page's MediaBox, in points of 1/72 inch: 72 by 144 when it is left out. */
  box?: string;
  content?: string;
  /** What else the dictionary of the page holds. */
  more?: string;
}

export interface PdfParts {
  pages: PdfPage[];
  /** What the page tree says of itself, when that is not the number of its pages. */
  count?: number;
  /** What the page tree names, when that is not its pages. */
  kids?: string;
  /** What else the catalogue and the trailer hold. */
  catalogue?: string;
  trailer?: string;
  /** Further objects. The first one after a file of one page has the number 5. */
  objects?: (string | Buffer)[];
}

/** The whole of a page of 100 megapixels, half covered again and again: minutes in few bytes. */
export const slowPage: PdfPage = {
  box: '0 0 3600 3600',
  content: `/G gs 1 0 0 rg ${'0 0 m 3600 0 l 3600 3600 l 0 3599 l f '.repeat(5_000)}`,
  more: '/Resources<</ExtGState<</G<</ca .5>>>>>>',
};

/** One line of text, from this place on, in points from the lower left corner of the page. */
export interface TextLine {
  text: string;
  x: number;
  y: number;
  /** The size of its type in points: 12 when it is left out. */
  size?: number;
  /** Its colour as the content of a page says it, `1 g` for white: black when it is left out. */
  colour?: string;
}

/** A page of Letter size with these lines, in the order given, in a font of the standard. */
export const textPage = (lines: readonly TextLine[], own: PdfPage = {}): PdfPage => ({
  box: '0 0 612 792',
  ...own,
  content: lines
    .map(({ text, x, y, size = 12, colour = '0 g' }) => {
      const written = text.replaceAll(/[()\\]/g, '\\$&');
      return `${colour} BT /F ${String(size)} Tf ${String(x)} ${String(y)} Td (${written}) Tj ET`;
    })
    .join('\n'),
  more: `/Resources<</Font<</F<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>>>${own.more ?? ''}`,
});

/** Objects 1 and 2 are the catalogue and the page tree; then come each page and its content. */
export function pdf({
  pages,
  count,
  kids = pages.map((_, at) => `${String(3 + at * 2)} 0 R`).join(' '),
  catalogue = '',
  trailer = '',
  objects = [],
}: PdfParts): Buffer {
  return pdfOf(
    [
      `<</Type/Catalog/Pages 2 0 R${catalogue}>>`,
      `<</Type/Pages/Count ${String(count ?? pages.length)}/Kids[${kids}]>>`,
      ...pages.flatMap(({ box = '0 0 72 144', content = '', more = '' }, at) => [
        `<</Type/Page/Parent 2 0 R/MediaBox[${box}]/Contents ${String(4 + at * 2)} 0 R${more}>>`,
        stream(Buffer.from(content)),
      ]),
      ...objects,
    ],
    trailer,
  );
}

export const stream = (data: Buffer, more = ''): Buffer =>
  Buffer.concat([
    Buffer.from(`<<${more}/Length ${String(data.length)}>>stream\n`),
    data,
    Buffer.from('\nendstream'),
  ]);

/** A file of these objects, numbered from 1. */
function pdfOf(objects: (string | Buffer)[], trailer: string): Buffer {
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n')];
  const offsets: number[] = [];
  let length = parts[0]?.length ?? 0;
  const add = (part: Buffer): void => {
    parts.push(part);
    length += part.length;
  };
  objects.forEach((object, at) => {
    offsets.push(length);
    add(Buffer.from(`${String(at + 1)} 0 obj\n`));
    add(Buffer.from(object));
    add(Buffer.from('\nendobj\n'));
  });
  const table = length;
  const rows = offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`);
  const size = String(objects.length + 1);
  add(Buffer.from(`xref\n0 ${size}\n0000000000 65535 f \n${rows.join('')}`));
  add(Buffer.from(`trailer\n<</Size ${size}/Root 1 0 R${trailer}>>\n`));
  add(Buffer.from(`startxref\n${String(table)}\n%%EOF\n`));
  return Buffer.concat(parts);
}

/** A page tree in a compressed stream of objects, which names its count by an escaped word. */
export function pdfOfObjectStream(pages: number, count: number): Buffer {
  const first = 6;
  const numbers = Array.from({ length: pages }, (_, at) => first + at);
  const objects = [
    `<</Type/Pages/C#6funt ${String(count)}/Kids[${numbers.map((n) => `${String(n)} 0 R`).join(' ')}]>>`,
    ...numbers.map(() => '<</Type/Page/Parent 2 0 R/MediaBox[0 0 72 72]>>'),
  ];
  let place = 0;
  const places = objects.map((object, at) => {
    const pair = `${String(at === 0 ? 2 : first + at - 1)} ${String(place)} `;
    place += object.length + 1;
    return pair;
  });
  const head = places.join('');
  const inner = deflateSync(Buffer.from(head + objects.map((object) => `${object} `).join('')));
  const kind = `/Type/ObjStm/N ${String(objects.length)}/First ${String(head.length)}`;

  const parts = [Buffer.from('%PDF-1.5\n')];
  const offsets: number[] = [];
  const add = (number: number, body: string | Buffer): void => {
    offsets[number] = parts.reduce((sum, part) => sum + part.length, 0);
    parts.push(Buffer.from(`${String(number)} 0 obj\n`), Buffer.from(body));
    parts.push(Buffer.from('\nendobj\n'));
  };
  add(1, '<</Type/Catalog/Pages 2 0 R>>');
  add(3, stream(inner, `${kind}/Filter/FlateDecode`));
  const start = parts.reduce((sum, part) => sum + part.length, 0);
  // A row an object: its form, then its place in the file or its stream, and its place there.
  const row = (form: number, where: number, index: number): Buffer => {
    const bytes = Buffer.alloc(7);
    bytes.writeUInt8(form, 0);
    bytes.writeUInt32BE(where, 1);
    bytes.writeUInt16BE(index, 5);
    return bytes;
  };
  const table = Buffer.concat([
    row(0, 0, 0),
    row(1, offsets[1] ?? 0, 0),
    row(2, 3, 0),
    row(1, offsets[3] ?? 0, 0),
    row(1, start, 0),
    row(0, 0, 0),
    ...numbers.map((_, at) => row(2, 3, at + 1)),
  ]);
  const size = `/Size ${String(first + pages)}/W[1 4 2]/Root 1 0 R`;
  add(4, stream(deflateSync(table), `/Type/XRef${size}/Filter/FlateDecode`));
  parts.push(Buffer.from(`startxref\n${String(start)}\n%%EOF\n`));
  return Buffer.concat(parts);
}

/** The fill of a password, by the standard. */
const padding = Buffer.from(
  '28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a',
  'hex',
);

/** What the trailer of a file says that opens with a password alone: RC4 with a key of 40 bits. */
export function lockedBy(password: string): string {
  const md5 = (...parts: Buffer[]): Buffer =>
    createHash('md5').update(Buffer.concat(parts)).digest();
  const filled = Buffer.concat([Buffer.from(password, 'latin1'), padding]).subarray(0, 32);
  const id = Buffer.alloc(16, 7);
  const rights = Buffer.alloc(4);
  rights.writeInt32LE(-4);
  const owner = rc4(md5(filled).subarray(0, 5), filled);
  const user = rc4(md5(filled, owner, rights, id).subarray(0, 5), padding);
  const word = (bytes: Buffer): string => `<${bytes.toString('hex')}>`;
  const encrypt = `/Filter/Standard/V 1/R 2/P -4/O${word(owner)}/U${word(user)}`;
  return `/ID[${word(id)}${word(id)}]/Encrypt<<${encrypt}>>`;
}

function rc4(key: Buffer, data: Buffer): Buffer {
  const state = Array.from({ length: 256 }, (_, at) => at);
  const swap = (one: number, other: number): number => {
    const [a = 0, b = 0] = [state[one], state[other]];
    state[one] = b;
    state[other] = a;
    return state[(a + b) & 255] ?? 0;
  };
  let other = 0;
  for (let at = 0; at < 256; at += 1) {
    other = (other + (state[at] ?? 0) + (key[at % key.length] ?? 0)) & 255;
    swap(at, other);
  }
  let last = 0;
  return data.map((byte, at) => {
    const one = (at + 1) & 255;
    last = (last + (state[one] ?? 0)) & 255;
    return byte ^ swap(one, last);
  }) as Buffer;
}
