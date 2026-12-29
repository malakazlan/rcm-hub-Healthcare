import { crc32, deflateRawSync } from 'node:zlib';

// Every file of the tests is made here from its bytes, and says nothing of anybody.

/** A PDF of blank pages that holds these words. */
export function pdfOf(pages: number, words = ''): Buffer {
  const numbers = Array.from({ length: pages }, (_, at) => at + 10);
  const kids = numbers.map((number) => `${String(number)} 0 R`).join(' ');
  const body = [
    '%PDF-1.7\n',
    `% ${words}\n`,
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    `2 0 obj\n<< /Type /Pages /Kids [${kids}] /Count ${String(pages)} >>\nendobj\n`,
    ...numbers.map(
      (number) =>
        `${String(number)} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 72 72] >>\nendobj\n`,
    ),
  ].join('');
  const trailer = `xref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size ${String(pages + 10)} /Root 1 0 R >>\n`;
  return Buffer.from(
    `${body}${trailer}startxref\n${String(Buffer.byteLength(body))}\n%%EOF\n`,
    'latin1',
  );
}

const chunk = (type: string, data: Buffer): Buffer => {
  const named = Buffer.concat([Buffer.from(type), data]);
  const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
  length.writeUInt32BE(data.length);
  sum.writeUInt32BE(crc32(named));
  return Buffer.concat([length, named, sum]);
};
/** A PNG that states its size and holds no pixel. */
export function pngOf(width: number, height: number): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    ...[chunk('IHDR', header), chunk('IDAT', Buffer.alloc(0)), chunk('IEND', Buffer.alloc(0))],
  ]);
}

export interface Packed {
  name: string;
  data: Buffer;
  deflate?: boolean;
}
/** An archive of these files. */
export function zipOf(files: Packed[]): Buffer {
  const locals: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const { name, data, deflate = false } of files) {
    const packed = deflate ? deflateRawSync(data) : data;
    // From the version to the length of the extra field: the same in both headers.
    const shared = Buffer.alloc(26);
    shared.writeUInt16LE(20, 0);
    shared.writeUInt16LE(deflate ? 8 : 0, 4);
    shared.writeUInt32LE(crc32(data), 10);
    shared.writeUInt32LE(packed.length, 14);
    shared.writeUInt32LE(data.length, 18);
    shared.writeUInt16LE(Buffer.byteLength(name), 22);
    const rest = Buffer.alloc(14);
    rest.writeUInt32LE(offset, 10);
    const local = Buffer.concat([
      ...[Buffer.from('PK\u0003\u0004'), shared, Buffer.from(name), packed],
    ]);
    directory.push(Buffer.from('PK\u0001\u0002\u0014\u0000'), shared, rest, Buffer.from(name));
    locals.push(local);
    offset += local.length;
  }
  const listed = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.write('PK\u0005\u0006', 'latin1');
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(listed.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, listed, end]);
}
