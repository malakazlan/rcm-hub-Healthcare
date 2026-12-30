import { noticeCatalogue } from './catalogue.ts';
import { noticeKinds } from './kinds.ts';

export {
  noticeCatalogue,
  NoticeKindsRefused,
  readersOf,
  recipientRules,
  type NoticeCatalogue,
  type Problem,
  type ToldRow,
} from './catalogue.ts';
export type { NoticeKind, Recipient, RecipientRule, Wording } from './kinds.ts';
export type { Case, Chain, Channel, Moment, NoticeClass, Reader, RecipientCode } from './lists.ts';
export {
  listedWords,
  noticeRenderer,
  type Blocked,
  type EmailWords,
  type InAppWords,
  type ListedWords,
  type NoticeRenderer,
  type NotReady,
  type Values,
} from './render.ts';
export type { ScanRule } from './scan.ts';
export {
  emailTemplate,
  inAppTemplate,
  TemplateRefused,
  type EmailTemplate,
  type InAppTemplate,
  type TemplateWord,
} from './template.ts';

/** Every kind of notice of the product. A kind that is wrong stops the program's start. */
export const notices = noticeCatalogue(noticeKinds);
