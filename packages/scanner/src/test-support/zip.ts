import { crc32, deflateRawSync } from 'node:zlib';

/**
 * An archive of small entries of invented text, compressed, the last one with these words at its
 * end. An encrypted one says so of each entry, and has the 12 bytes in front of the content that
 * the method asks for.
 */
export function zip(entries: number, { isEncrypted = false, lastWords = '' } = {}): Uint8Array {
  const locals: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (let at = 0; at < entries; at += 1) {
    const name = Buffer.from(`entry-${String(at)}.txt`);
    const text = Buffer.from(
      `invented text number ${String(at)}\n${at === entries - 1 ? lastWords : ''}`,
    );
    const packed = deflateRawSync(text);
    const content = isEncrypted ? Buffer.concat([Buffer.alloc(12, 0x5a), packed]) : packed;
    // From the version to the length of the extra field: the same in both headers.
    const common = Buffer.alloc(26);
    common.writeUInt16LE(20, 0);
    common.writeUInt16LE(isEncrypted ? 1 : 0, 2);
    common.writeUInt16LE(8, 4);
    common.writeUInt32LE(crc32(text), 10);
    common.writeUInt32LE(content.length, 14);
    common.writeUInt32LE(text.length, 18);
    common.writeUInt16LE(name.length, 22);
    const local = Buffer.concat([Buffer.from('PK\x03\x04'), common, name, content]);
    const rest = Buffer.alloc(14);
    rest.writeUInt32LE(offset, 10);
    directory.push(Buffer.concat([Buffer.from('PK\x01\x02\x14\x00'), common, rest, name]));
    locals.push(local);
    offset += local.length;
  }
  const listed = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 0, 'latin1');
  end.writeUInt16LE(entries, 8);
  end.writeUInt16LE(entries, 10);
  end.writeUInt32LE(listed.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, listed, end]);
}
