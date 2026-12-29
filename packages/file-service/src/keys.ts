import type { KeyObject } from 'node:crypto';

/** Whose key it is: the key service refuses a request that does not fit the key's own row. */
export interface KeyName {
  firm: string;
  /** Null for an object that belongs to no single practice. */
  practice: string | null;
  objectToken: string;
}

/** For whom and for what a key is asked. */
export interface Why {
  actor: { user: string } | { job: string };
  reason: 'read' | 'write';
}

export interface KeyRefusal {
  ok: false;
  reason: 'bad_request' | 'not_allowed' | 'not_found' | 'exists' | 'destroyed' | 'unavailable';
  /** With `exists`: the key that is there. */
  reference?: string;
}

/**
 * What the file service asks of the key service (record 021). It says no component: that is
 * for whoever connects the two, so that no caller can name another. A key that is answered as
 * bytes is the caller's, who overwrites them.
 */
export interface ObjectKeys {
  newKey: (
    named: KeyName & Why,
  ) => Promise<{ ok: true; reference: string; key: Uint8Array | KeyObject } | KeyRefusal>;
  openKey: (
    named: KeyName & Why & { reference: string },
  ) => Promise<{ ok: true; key: Uint8Array | KeyObject } | KeyRefusal>;
}
