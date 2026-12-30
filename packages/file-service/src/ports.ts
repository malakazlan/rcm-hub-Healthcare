import type { KeyObject } from 'node:crypto';
import type { Logger } from '@rcm/logger';
import type { DiscardPorts } from './discard-object.ts';
import type { Child, Sandbox } from '@rcm/sandbox';
import type { FileServicePorts } from './file-service.ts';
import type { PageCache } from './page-cache.ts';

/** The hash keys of a firm, for the hash by which the firm knows bytes it holds already. */
export interface FirmHashKeys {
  hashKeys: (firm: string) => Promise<
    | {
        ok: true;
        newest: number;
        /** The key of a version, 32 bytes, or `undefined` when there is none. */
        keyOf: (version: number) => Uint8Array | KeyObject | undefined;
      }
    | { ok: false; reason: 'not_found' | 'unavailable' }
  >;
}

/** Where the bytes of an upload stand until it is complete. Nothing serves what is in it. */
export interface Quarantine {
  /** The absolute path of a directory of its own, apart from that of the store. */
  directory: string;
  /** How large its disk is and how much of that is free, in bytes. */
  space: () => Promise<{ free: number; size: number }>;
}

/** Where a call comes from, as far as it is known. */
export type Place = 'us' | 'abroad' | 'unknown';

/**
 * Nothing says yet where a call comes from: the answer of a server until something does. An
 * unknown place counts as outside the United States, so nothing is downloaded (SR-P2-041).
 */
export const placeNotKnown = (): Place => 'unknown';

/** What the pictures of pages are drawn with, and where they stand. */
export interface PagePorts {
  cache: PageCache;
  /** The directory of the runner, under which the clear bytes of a drawing stand too. */
  sandboxRoot: string;
  /** The program of the child that draws pages, and the sandbox of a child in Python. */
  child: Child;
  sandbox: Sandbox;
}

/** What the operations of files work with. */
export interface UploadPorts extends FileServicePorts {
  /** Without `release` the bytes of an object go and its key stays, which is logged. */
  keys: FileServicePorts['keys'] & Partial<DiscardPorts['keys']>;
  hashKeys: FirmHashKeys;
  quarantine: Quarantine;
  /**
   * The files that may be received, by the SHA-256 of their bytes in small hexadecimal
   * letters: every other one is refused. Null receives whatever comes.
   */
  acceptedHashes: ReadonlySet<string> | null;
  /** Where the call comes from that runs: a document leaves for the United States alone. */
  whereFrom: () => Place;
  /** Without them no page is shown. */
  pages?: PagePorts | null;
  logger: Logger;
}
