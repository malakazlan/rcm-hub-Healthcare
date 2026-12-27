import { defineAction } from '@rcm/catalogue';

/**
 * The actions of the audit trail. Each module adds those of its operations. An action that
 * is no longer used stays here with `retired: true`: old events carry it.
 */
export const actions: readonly unknown[] = [
  defineAction({
    code: 'setting.change',
    class: 'change',
    detailKeys: ['key', 'version', 'replaced_version', 'weakens'],
    // No operation changes a setting yet: the function of the settings store writes it.
    writtenBy: 'function',
  }),
];
