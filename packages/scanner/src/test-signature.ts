// In parts, so that no file of this repository holds the marker and is found itself.
const parts = ['RCMHUB-OWN-TEST-', 'SIGNATURE-', '7C41', 'E9B2'];

/** Our own signature, for bytes that we invented. It is in `deploy/scanner/signatures`. */
export const testSignature: { name: 'RcmHub.TestSignature'; marker: Uint8Array } = {
  name: 'RcmHub.TestSignature',
  marker: new TextEncoder().encode(parts.join('')),
};

/** A file that a scanner in order finds: 1,000 invented bytes, then the marker. */
export const canaryBytes: Uint8Array = Uint8Array.from([
  ...Array.from({ length: 1000 }, (_, at) => (at * 31 + 7) % 251),
  ...testSignature.marker,
]);
