import { deflateSync } from 'node:zlib';

/** A PDF of this many pages, each with a compressed stream of its own that holds the text. */
export function pdf(pages: number, textOf: (page: number) => string): Uint8Array {
  const first = 3;
  const objects = [
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
    Buffer.from(
      `<< /Type /Pages /Count ${String(pages)} /Kids [${Array.from(
        { length: pages },
        (_, page) => `${String(first + 2 * page)} 0 R`,
      ).join(' ')}] >>`,
    ),
  ];
  for (let page = 0; page < pages; page += 1) {
    const content = deflateSync(Buffer.from(`BT (${textOf(page)}) Tj ET\n`));
    objects.push(
      Buffer.from(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${String(first + 2 * page + 1)} 0 R >>`,
      ),
      Buffer.concat([
        Buffer.from(`<< /Length ${String(content.length)} /Filter /FlateDecode >>\nstream\n`),
        content,
        Buffer.from('\nendstream'),
      ]),
    );
  }
  const parts = [Buffer.from('%PDF-1.7\n')];
  const places: number[] = [];
  let length = parts[0]?.length ?? 0;
  objects.forEach((object, at) => {
    const part = Buffer.concat([
      Buffer.from(`${String(at + 1)} 0 obj\n`),
      object,
      Buffer.from('\nendobj\n'),
    ]);
    places.push(length);
    length += part.length;
    parts.push(part);
  });
  const size = String(objects.length + 1);
  const listed = places.map((place) => `${String(place).padStart(10, '0')} 00000 n \n`).join('');
  parts.push(
    Buffer.from(
      `xref\n0 ${size}\n0000000000 65535 f \n${listed}trailer\n<< /Size ${size} /Root 1 0 R >>\nstartxref\n${String(length)}\n%%EOF\n`,
    ),
  );
  return Buffer.concat(parts);
}
