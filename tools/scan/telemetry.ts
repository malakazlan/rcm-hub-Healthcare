import { findSecrets } from '../check/secrets.ts';

/** Where something was found and what it is. Never the text itself. */
export interface TelemetryFinding {
  line: number;
  kind: string;
}

/** The numbers of @rcm/synthetic, which a tool may not import. The run test of the server ties the two. */
const memberNumber = /zzsyn[0-9]{9}/;

/** Finds invented people, the listed values and secrets in what a program wrote. */
export function scanTelemetry(text: string, seeded: string[]): TelemetryFinding[] {
  return text.split('\n').flatMap((content, index) => {
    const line = index + 1;
    const forms = `${content}\n${decoded(content)}`.toLowerCase();
    return [
      ...(memberNumber.test(forms) ? [{ line, kind: 'member number' }] : []),
      ...seeded.flatMap((value, position) =>
        forms.includes(value.toLowerCase())
          ? [{ line, kind: `seeded value ${String(position + 1)}` }]
          : [],
      ),
      ...findSecrets('', content).map(({ shape }) => ({ line, kind: shape })),
    ];
  });
}

/** As it was before it was written into an address. */
const decoded = (text: string): string =>
  text
    .replaceAll('+', ' ')
    .replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
