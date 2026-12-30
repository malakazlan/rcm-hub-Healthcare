import { defineAction, type Action } from '@rcm/catalogue';

/** The actions of the audit trail that the operations of files write. */
export const fileActions: readonly Action[] = [
  defineAction({
    code: 'file.upload.begun',
    class: 'change',
    detailKeys: ['declared_size', 'outcome', 'replay'],
  }),
  defineAction({ code: 'file.upload.viewed', class: 'view', detailKeys: [] }),
  defineAction({
    code: 'file.received',
    class: 'change',
    detailKeys: ['size', 'outcome', 'hash_key_version', 'replay'],
  }),
  defineAction({ code: 'file.upload.cancelled', class: 'change', detailKeys: ['replay'] }),
  defineAction({ code: 'file.checked', class: 'change', detailKeys: ['kind', 'parts', 'pages'] }),
  // How else a check ends. Each goes with the function of the database that ends it so.
  defineAction({
    code: 'file.refused',
    class: 'change',
    detailKeys: ['reason', 'size', 'cause', 'page'],
    writtenBy: 'function',
  }),
  defineAction({
    code: 'file.check_failed',
    class: 'other',
    detailKeys: ['reason', 'attempt'],
    writtenBy: 'function',
  }),
  defineAction({
    code: 'file.check_waiting',
    class: 'other',
    detailKeys: ['reason'],
    writtenBy: 'function',
  }),
  defineAction({
    code: 'file.read',
    class: 'change',
    detailKeys: [
      ...['pages', 'words', 'proposals', 'turned', 'held', 'masks_moved'],
      // How many pages have a flag, and how many the words of the file.
      ...['flags', 'layered'],
    ],
  }),
  // How else a reading ends, and that a document which a card held is read again (FR-P4-145).
  defineAction({
    code: 'file.read_failed',
    class: 'other',
    detailKeys: ['reason', 'attempt'],
    writtenBy: 'function',
  }),
  defineAction({
    code: 'file.read_released',
    class: 'change',
    detailKeys: [],
    writtenBy: 'function',
  }),
  // The documents (SR-P4-043). `part` names a document of the firm, whose event has no record.
  defineAction({
    code: 'document.opened',
    class: 'view',
    detailKeys: ['part', 'kind', 'restricted_kind'],
  }),
  defineAction({ code: 'document.listed', class: 'list', detailKeys: ['parts', 'count'] }),
  // The picture of a page, and the masked one that is kept of it (FR-P4-021, FR-P4-144).
  defineAction({
    code: 'page.viewed',
    class: 'view',
    detailKeys: ['page', 'masked', 'from', 'restricted_kind'],
  }),
  defineAction({ code: 'page.image_kept', class: 'change', detailKeys: ['page', 'replay'] }),
  defineAction({
    code: 'document.kind.decided',
    class: 'change',
    detailKeys: ['part', 'kind', 'state', 'was', 'restricted', 'replay'],
  }),
  defineAction({
    code: 'flag.resolved',
    class: 'change',
    detailKeys: ['flag', 'decision', 'replay'],
  }),
  // How long documents are kept and what is held back (SR-P4-043). No event tells the reason
  // of a hold.
  defineAction({
    code: 'retention.changed',
    class: 'change',
    detailKeys: ['kind', 'years', 'was', 'lengthened', 'replay'],
  }),
  defineAction({
    code: 'hold.set',
    class: 'change',
    detailKeys: ['scope', 'practice', 'part', 'replay'],
  }),
  defineAction({ code: 'hold.listed', class: 'list', detailKeys: ['practice', 'parts'] }),
  // A document that leaves (FR-P3-150): its ticket, the use of it, and the file on its way.
  defineAction({
    code: 'ticket.issued',
    class: 'change',
    detailKeys: ['part', 'outcome', 'cause', 'hash_short', 'replay'],
  }),
  defineAction({
    code: 'ticket.used',
    class: 'change',
    detailKeys: ['part', 'outcome', 'cause', 'hash_short', 'replay'],
  }),
  defineAction({
    code: 'file.downloaded',
    class: 'export',
    detailKeys: ['part', 'hash_short', 'reference', 'size'],
  }),
  defineAction({
    code: 'integrity_failure',
    class: 'change',
    detailKeys: ['part', 'outcome', 'replay'],
  }),
  // What is covered of a page (SR-P4-043). No event tells where on the page.
  // `page` names one of a document of the firm, whose event has no record.
  ...['mask.marked', 'mask.confirmed', 'mask.corrected', 'mask.enlarged'].map((code) =>
    defineAction({
      code,
      class: 'change',
      detailKeys: ['page', 'reason', 'whole_page', 'replaces', 'replay'],
    }),
  ),
  defineAction({ code: 'page.masks_viewed', class: 'view', detailKeys: ['page'] }),
  // What is taken out of use, and what comes back (SR-P4-043).
  defineAction({
    code: 'part.removed',
    class: 'change',
    detailKeys: ['part', 'reason', 'state_before', 'file_unlive', 'replay'],
  }),
  defineAction({
    code: 'part.restored',
    class: 'change',
    detailKeys: ['part', 'state', 'replay'],
  }),
  defineAction({ code: 'removal.listed', class: 'list', detailKeys: ['parts'] }),
  defineAction({
    code: 'file.given_up',
    class: 'change',
    detailKeys: ['received_file', 'practice', 'reason', 'replay'],
  }),
];
