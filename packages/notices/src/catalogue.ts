import type { NoticeKind, Wording } from './kinds.ts';
import {
  cases,
  chains,
  channels,
  classes,
  moments,
  recipients,
  type Case,
  type Chain,
  type Reader,
  type RecipientCode,
} from './lists.ts';
import { emailPiecesOf, inAppPiecesOf, type EmailTemplate } from './template.ts';

/** The kinds whose email may carry a single-use link. */
export const singleUseLinkKinds: readonly string[] = Object.freeze(['NT-01']);

export interface NoticeCatalogue {
  readonly kinds: readonly NoticeKind[];
  /** The wording of a kind. One without wording can be neither rendered nor raised. */
  readonly wordingOf: (code: string) => Wording | 'not_ready';
}

export interface Problem {
  /** The code of the kind, or its place in the list when it has none. */
  readonly kind: string;
  readonly word: string;
}

/** The catalogue is not made. Every problem is one line: `<kind>: <what is wrong>`. */
export class NoticeKindsRefused extends Error {
  readonly problems: readonly Problem[];

  constructor(problems: readonly Problem[]) {
    super(
      ['kinds of notice refused:', ...problems.map(({ kind, word }) => `${kind}: ${word}`)].join(
        '\n  ',
      ),
    );
    this.problems = problems;
  }
}

/** For whom an email of the kind is worded. */
export const readersOf = (kind: NoticeKind): ReadonlySet<Reader> =>
  new Set(kind.rules.flatMap(({ to }) => to.map(({ who }) => recipients[who])));

/** That a kind tells a recipient, and what its rule asks beside that. */
export interface ToldRow {
  readonly kind: string;
  /** The place of the rule in its kind, from 1. */
  readonly rule: number;
  readonly recipient: RecipientCode;
  readonly chain: Chain | null;
  readonly only: Case | null;
}

/** Whom the ready kinds tell. One that is not ready tells nobody, for nothing can raise it. */
export const recipientRules = ({ kinds, wordingOf }: NoticeCatalogue): ToldRow[] =>
  kinds
    .filter(({ code }) => wordingOf(code) !== 'not_ready')
    .flatMap(({ code, rules }) =>
      rules.flatMap(({ to, chain }, at) =>
        to.map(({ who, only = null }) => ({
          ...{ kind: code, rule: at + 1, recipient: who, chain, only },
        })),
      ),
    );

type Fields = Readonly<Record<string, unknown>>;
const isObject = (value: unknown): value is Fields => typeof value === 'object' && value !== null;
const isOf = (list: readonly string[], value: unknown): boolean =>
  typeof value === 'string' && list.includes(value);
const isFilled = (value: unknown, check: (item: unknown) => boolean): boolean =>
  Array.isArray(value) && value.length > 0 && value.every(check);
const isSetOf = (list: readonly string[], value: unknown): boolean =>
  isFilled(value, (item) => isOf(list, item)) &&
  new Set(value as unknown[]).size === (value as unknown[]).length;

const codePattern = /^NT-[0-9]{2,3}$/;

/** One check for each attribute of a kind: an attribute without one does not compile. */
const attributes: Readonly<
  Record<Exclude<keyof NoticeKind, 'wording'>, (held: unknown) => boolean>
> = {
  code: (held) => typeof held === 'string' && codePattern.test(held),
  name: (held) => typeof held === 'string' && held.length > 0 && held.length <= 120,
  milestone: (held) => Number.isInteger(held) && Number(held) >= 1 && Number(held) <= 6,
  rules: (held) =>
    isFilled(
      held,
      (rule) =>
        isObject(rule) &&
        (rule.chain === null || isOf(chains, rule.chain)) &&
        isFilled(
          rule.to,
          (told) =>
            isObject(told) &&
            isOf(Object.keys(recipients), told.who) &&
            (told.only === undefined || isOf(cases, told.only)),
        ),
    ),
  channels: (held) => isSetOf(channels, held),
  sent: (held) => isSetOf(moments, held),
  class: (held) => isOf(classes, held),
  mayTurnOff: (held) => typeof held === 'boolean',
};

/** What does not go together, each attribute being right by itself. */
const together = (kind: NoticeKind): string[] => [
  ...(kind.mayTurnOff && kind.class !== 'ordinary' ? ['may_not_be_turned_off'] : []),
  ...(kind.class === 'security' && !kind.channels.includes('email')
    ? ['security_without_email']
    : []),
  ...(readersOf(kind).has('outsider') && !kind.channels.includes('email')
    ? ['outsider_without_email']
    : []),
];

/** Wording for each channel and each sort of reader that the kind has, and for no other. */
function wordingProblems(kind: NoticeKind): string[] {
  const held: unknown = kind.wording;
  if (held === undefined) return [];
  if (!isObject(held)) return ['wording_wrong'];
  const { inApp, email, emailToOutsider, ...others } = held;
  if (Object.keys(others).length > 0) return ['wording_wrong'];

  const readers = readersOf(kind);
  const byEmail = kind.channels.includes('email');
  const isFor = (template: unknown, reader: Reader): boolean =>
    isObject(template) && emailPiecesOf(template) !== undefined && template.reader === reader;
  const slots = [
    {
      template: inApp,
      hasChannel: kind.channels.includes('in_app'),
      hasReader: true,
      isRight: isObject(inApp) && inAppPiecesOf(inApp) !== undefined,
    },
    {
      template: email,
      hasChannel: byEmail,
      hasReader: readers.has('user'),
      isRight: isFor(email, 'user'),
    },
    {
      template: emailToOutsider,
      hasChannel: byEmail,
      hasReader: readers.has('outsider'),
      isRight: isFor(emailToOutsider, 'outsider'),
    },
  ];
  return slots.flatMap(({ template, hasChannel, hasReader, isRight }) => {
    if (template === undefined) return hasChannel && hasReader ? ['wording_missing'] : [];
    if (!hasChannel) return ['wording_without_channel'];
    if (!hasReader) return ['wording_without_reader'];
    if (!isRight) return ['wording_wrong'];
    return (template as Partial<EmailTemplate>).singleUseLink === true &&
      !singleUseLinkKinds.includes(kind.code)
      ? ['single_use_link_not_allowed']
      : [];
  });
}

function problemsOf(entry: unknown): string[] {
  const held: Fields = isObject(entry) ? entry : {};
  if (!attributes.code(held.code)) return ['code_wrong'];
  const wrong = Object.entries(attributes).flatMap(([name, isRight]) =>
    isRight(held[name]) ? [] : [`${name}_wrong`],
  );
  for (const name of Object.keys(held)) {
    if (name !== 'wording' && !Object.hasOwn(attributes, name)) wrong.push('extra_attribute');
  }
  if (wrong.length > 0) return wrong;
  // Each attribute was checked above.
  const kind = entry as NoticeKind;
  return [...together(kind), ...wordingProblems(kind)];
}

/** A copy that nobody can change. The templates stay the ones that were made. */
function kept({ wording, ...kind }: NoticeKind): NoticeKind {
  const copy = frozen(structuredClone(kind));
  return Object.freeze(
    wording === undefined ? { ...copy } : { ...copy, wording: Object.freeze({ ...wording }) },
  );
}

function frozen<T extends object>(value: T): T {
  for (const inner of Object.values(value) as unknown[]) if (isObject(inner)) frozen(inner);
  return Object.freeze(value);
}

/** Checks every kind and gives the catalogue, or throws `NoticeKindsRefused` with every problem. */
export function noticeCatalogue(entries: readonly unknown[]): NoticeCatalogue {
  const codes = entries.map((entry) => (isObject(entry) ? entry.code : undefined));
  const problems = entries.flatMap((entry, index) => {
    const found = problemsOf(entry);
    const code = codes[index];
    const named = attributes.code(code);
    if (named && codes.indexOf(code) !== index) found.push('code_twice');
    const kind = named ? String(code) : `kind ${String(index + 1)}`;
    return found.map((word) => ({ kind, word }));
  });
  if (problems.length > 0) throw new NoticeKindsRefused(problems);

  const kinds = Object.freeze((entries as readonly NoticeKind[]).map(kept));
  const byCode = new Map(kinds.map((kind) => [kind.code, kind]));
  return Object.freeze({
    kinds,
    wordingOf(code: string) {
      const kind = byCode.get(code);
      if (kind === undefined) throw new TypeError('no kind of notice has this code');
      return kind.wording ?? 'not_ready';
    },
  });
}
