import { MARKER } from './marker.ts';

export interface Person {
  givenName: string;
  familyName: string;
  /** As YYYY-MM-DD. */
  birthDate: string;
  memberNumber: string;
}

// Made-up words that read as names. Five letters or more, so that a scan for one of them
// in a log does not find it inside another word.
const givenNames = [
  'Adelka',
  'Brivan',
  'Corlie',
  'Davrin',
  'Elowan',
  'Farien',
  'Gestra',
  'Halvek',
  'Ilsabe',
  'Jorvin',
  'Kelda',
  'Lorvan',
  'Mirelk',
  'Nerisa',
  'Ostrin',
  'Perrel',
];
const familyNames = [
  'Ashgrove',
  'Birchlow',
  'Coldmere',
  'Dunwarrel',
  'Eskerby',
  'Fennimar',
  'Gorsefield',
  'Hollowick',
  'Ingleforth',
  'Kestrelby',
  'Larkenholt',
  'Mossgate',
  'Netherwick',
  'Oxenbury',
  'Pinderlow',
  'Quarrowby',
];

const memberNumbers = 10 ** 9;

/** Invented people. The same seed gives the same list, and a longer list starts with a shorter. */
export function people(seed: number, count: number): Person[] {
  const below = generator(seed);
  const pick = (names: string[]): string => names[below(names.length)] ?? '';
  const firstNumber = below(memberNumbers);

  return Array.from({ length: count }, (_, index) => ({
    givenName: pick(givenNames),
    familyName: pick(familyNames),
    // No later than the 28th, which every month has.
    birthDate: [1930 + below(90), twoDigits(1 + below(12)), twoDigits(1 + below(28))].join('-'),
    // Counted on from the first, so that no two people of a list share a number.
    memberNumber: MARKER + String((firstNumber + index) % memberNumbers).padStart(9, '0'),
  }));
}

const twoDigits = (value: number): string => String(value).padStart(2, '0');

/**
 * Gives whole numbers from 0 to below the limit, in an order set by the seed alone. This is
 * the "mulberry32" generator: 32-bit whole-number steps, which every machine computes alike.
 */
function generator(seed: number): (limit: number) => number {
  let state = seed | 0;
  return (limit) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32) * limit);
  };
}
