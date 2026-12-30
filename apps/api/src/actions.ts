import { defineAction } from '@rcm/catalogue';
import { fileActions } from '@rcm/file-service';
import { accessActions } from './access-operations.ts';
import { sessionActions } from './session-operations.ts';

/** The actions of a server: those of the files only beside their operations. */
export const actionsWith = (hasFiles: boolean): readonly unknown[] => [
  defineAction({
    code: 'setting.change',
    class: 'change',
    detailKeys: ['key', 'version', 'replaced_version', 'weakens'],
    // No operation changes a setting yet: the function of the settings store writes it.
    writtenBy: 'function',
  }),
  defineAction({
    code: 'session.ended_at_limit',
    class: 'other',
    detailKeys: ['cause'],
    // The function that finds a session by its token writes it, and nobody acts.
    writtenBy: 'function',
  }),
  // Those of a sign-in: the functions that the sign-in program calls write them.
  defineAction({
    code: 'session.signed_in',
    class: 'other',
    // The session of the same account that it took the place of, where there was one.
    detailKeys: ['ended_session'],
    writtenBy: 'function',
  }),
  defineAction({
    code: 'session.sign_in_failed',
    class: 'other',
    detailKeys: [],
    writtenBy: 'function',
  }),
  ...sessionActions,
  ...accessActions,
  ...(hasFiles ? fileActions : []),
];

/**
 * All the actions of the audit trail, for the release. Each module adds those of its
 * operations. An action that is no longer used stays here with `retired: true`: old events
 * carry it.
 */
export const actions = actionsWith(true);
