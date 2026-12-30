/** A certificate of a maker of authenticators for a public key. Nobody signed it. */
export function certificate(spki: Buffer): Buffer {
  const ecdsaWithSha256 = sequence(der(0x06, Buffer.from('2a8648ce3d040302', 'hex')));
  const subject = name([
    ['550406', 'US'],
    ['55040a', 'Sample maker'],
    ['55040b', 'Authenticator Attestation'],
    ['550403', 'Sample attestation'],
  ]);
  const content = sequence(
    der(0xa0, der(0x02, Buffer.of(2))),
    der(0x02, Buffer.of(1)),
    ecdsaWithSha256,
    subject,
    sequence(der(0x17, Buffer.from('200101000000Z')), der(0x17, Buffer.from('491231235959Z'))),
    subject,
    spki,
    // Not an authority: the extension of basic constraints, empty.
    der(0xa3, sequence(sequence(der(0x06, Buffer.from('551d13', 'hex')), der(0x04, sequence())))),
  );
  return sequence(content, ecdsaWithSha256, der(0x03, Buffer.alloc(65)));
}

const name = (parts: [kind: string, text: string][]): Buffer =>
  sequence(
    ...parts.map(([kind, text]) =>
      der(0x31, sequence(der(0x06, Buffer.from(kind, 'hex')), der(0x13, Buffer.from(text)))),
    ),
  );

const sequence = (...parts: Buffer[]): Buffer => der(0x30, Buffer.concat(parts));

function der(kind: number, content: Buffer): Buffer {
  const size = content.length;
  const length = size < 0x80 ? [size] : [0x82, size >> 8, size & 0xff];
  return Buffer.concat([Buffer.of(kind, ...length), content]);
}
