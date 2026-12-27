import { createHash } from 'node:crypto';

export interface List {
  year: number;
  item_key: string;
  days: string[];
}
export interface File {
  manifest: Record<string, unknown>;
  content: { lists: List[] };
}

export const owner = '0193a000-0000-7000-8000-000000000001';

/**
 * The federal holidays of 2027 to 2029, each on the day it is observed: public facts. The
 * calendar year 2027 holds twelve; the twelfth, 31 December, is of the list of 2028.
 */
export const federal = (): File => ({
  manifest: {
    table: 'holiday_list',
    version: 1,
    owner,
    source: 'An invented note on the list of federal holidays, 27 December 2026',
    applies_from: '2027-01-01',
    covers_from: '2027-01-01',
    covers_to: '2029-12-31',
    sha256: '3216ca4ee605d77b38544705a28ff2bd48c9bf9296693bb3a4e59b64a1cba0d9',
  },
  content: {
    lists: [
      {
        year: 2027,
        item_key: 'federal_2027',
        days: [
          '2027-01-01',
          '2027-01-18',
          '2027-02-15',
          '2027-05-31',
          '2027-06-18',
          '2027-07-05',
          '2027-09-06',
          '2027-10-11',
          '2027-11-11',
          '2027-11-25',
          '2027-12-24',
        ],
      },
      {
        year: 2028,
        item_key: 'federal_2028',
        days: [
          '2027-12-31',
          '2028-01-17',
          '2028-02-21',
          '2028-05-29',
          '2028-06-19',
          '2028-07-04',
          '2028-09-04',
          '2028-10-09',
          '2028-11-10',
          '2028-11-23',
          '2028-12-25',
        ],
      },
      {
        year: 2029,
        item_key: 'federal_2029',
        days: [
          '2029-01-01',
          '2029-01-15',
          '2029-02-19',
          '2029-05-28',
          '2029-06-19',
          '2029-07-04',
          '2029-09-03',
          '2029-10-08',
          '2029-11-12',
          '2029-11-22',
          '2029-12-25',
        ],
      },
    ],
  },
});

export const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** The hash of a content whose lists and days stand in their order already. */
export const contentHash = (lists: List[]): string =>
  sha256(
    lists
      .map(({ year, item_key: key, days }) =>
        [`list ${String(year)} ${key}`, ...days.map((day) => `day ${day}`), ''].join('\n'),
      )
      .join(''),
  );

export const bytes = (value: unknown): Uint8Array =>
  new TextEncoder().encode(JSON.stringify(value));

/** The bundle with changes, and with the hash of the content it then has. */
export function changed(change: (file: File) => void): Uint8Array {
  const file = federal();
  change(file);
  file.manifest.sha256 = contentHash(file.content.lists);
  return bytes(file);
}
