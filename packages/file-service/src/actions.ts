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
  defineAction({ code: 'file.checked', class: 'change', detailKeys: ['kind', 'parts'] }),
  // How else a check ends. Each goes with the function of the database that ends it so.
  defineAction({
    code: 'file.refused',
    class: 'change',
    detailKeys: ['reason', 'size'],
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
];
