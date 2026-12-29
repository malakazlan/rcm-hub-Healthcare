import type { ObjectKeys } from './keys.ts';
import type { FirmHashKeys } from './ports.ts';

const unavailable = () => Promise.resolve({ ok: false, reason: 'unavailable' } as const);

/** The keys of a program that has no key client: none can be had, and none is made here. */
export const keysNotConnected: ObjectKeys & FirmHashKeys = {
  newKey: unavailable,
  openKey: unavailable,
  hashKeys: unavailable,
};
