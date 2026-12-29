import { defineAction, type Action } from '@rcm/catalogue';

/** The actions of the audit trail that the operations of an upload write. */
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
];
