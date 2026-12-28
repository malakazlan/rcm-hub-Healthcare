import type { KeyStore, LeafKeys, Refusal } from '@rcm/key-store';
import type { Code, Fields, Recorder } from '@rcm/logger';
import { fixed, type Grant, type Identities, type Operation } from './identities.ts';
import { readRequest, type Request } from './request.ts';

/** Every version of a key that is in use. The bytes are the caller's to overwrite after use. */
export interface Versions {
  newest: number;
  keys: { version: number; key: Uint8Array }[];
}

/** All that a caller is ever told of why it was given nothing. */
export type Reason =
  'bad_request' | 'not_allowed' | 'not_found' | 'exists' | 'destroyed' | 'unavailable';

export type Response =
  | { ok: true; data?: Versions; hash?: Versions; reference?: string; key?: Uint8Array }
  /** `reference` is that of the key which an object already has. */
  | { ok: false; reason: Reason; reference?: string };

export interface KeyService {
  /**
   * Answers one request of a process, whose name the transport has proved. Whoever can call
   * this is every identity.
   */
  serve: (identity: string, request: unknown) => Promise<Response>;
}

export interface KeyServiceOptions {
  store: KeyStore;
  /** Read once, when the service is made. */
  identities: Identities;
  /** Writes the line of a call, or throws: without its line nothing is given. */
  log: Recorder;
  /** A clock that never goes back, in milliseconds. */
  now: () => number;
}

/** What a call came to: the answer, and what the log says of it beside that. */
interface Outcome {
  answer: Response;
  /** Something is wrong with the keys themselves. */
  alarm?: 'keys.unopenable' | 'keys.zero' | 'keys.no_root';
  count?: number;
}

/** Holds the bytes of a key that may be given out, until it is known whether they are. */
type Take = (key: Uint8Array) => Uint8Array;

const codeOf: Record<Operation, Code> = {
  'firm.create': 'keys.make',
  'practice.create': 'keys.make',
  'leaf.fetch': 'keys.fetch',
  'platform_hash.fetch': 'keys.fetch',
  'object.new': 'keys.open',
  'object.open': 'keys.open',
  'object.move': 'keys.open',
};

const refused = (reason: Reason): Outcome => ({ answer: { ok: false, reason } });

/** The store's refusal in the words of the service. Why a key was not found is for the log. */
function refusedBy(refusal: Refusal): Outcome {
  const { reason } = refusal;
  if (reason === 'no_root') return { ...refused('unavailable'), alarm: 'keys.no_root' };
  if (reason !== 'not_found' || refusal.cause === 'absent') return refused(reason);
  return { ...refused(reason), alarm: 'keys.unopenable' };
}

/** The versions of a key as bytes. Nothing but this reads them out of their key objects. */
function versionsOf({ keys, newest }: LeafKeys, take: Take): Versions {
  const versions: Versions = { newest, keys: [] };
  for (let version = 1; version <= newest; version += 1) {
    const key = keys(version);
    // The export is a copy, and is overwritten. A limit is what is out of our reach. Until the
    // runtime collects them, its key objects hold their bytes: this one, one for each version
    // and fetch, and those that `@rcm/key-wrap` has the runtime make of the keys above it. The
    // root's object stays as long as the program. After a key was opened, up to 8 bytes of it can
    // stay on the stack of the library that opened it, until other calls write there. TLS works
    // on a copy of the text that it sends, and the kernel gets that only encrypted.
    if (key !== undefined) versions.keys.push({ version, key: take(key.export()) });
  }
  return versions;
}

/** Drops what a line has no value for: the logger refuses a field that is there and empty. */
const stated = (fields: Record<string, unknown>): Fields =>
  Object.fromEntries(Object.entries(fields).filter(([, value]) => value != null));

function fieldsOf(request: Request | undefined): Record<string, unknown> {
  if (request === undefined) return {};
  const { firm, practice, reference, component, reason, actor } = request as Partial<
    Extract<Request, { operation: 'object.open' }>
  >;
  const { user, job } = (actor ?? {}) as { user?: string; job?: string };
  return { firm, practice, object: reference, component, reason, actor: user, job };
}

export function keyService({ store, identities, log, now }: KeyServiceOptions): KeyService {
  const table = fixed(identities);

  /** Asks the store for what the identity may have. */
  async function perform(request: Request, { leaf }: Grant, take: Take): Promise<Outcome> {
    switch (request.operation) {
      case 'firm.create': {
        const made = await store.createFirm(request.firm);
        return made.ok ? { answer: { ok: true } } : refusedBy(made);
      }
      case 'practice.create': {
        const made = await store.createPractice(request.firm, request.practice);
        return made.ok ? { answer: { ok: true } } : refusedBy(made);
      }
      case 'leaf.fetch': {
        const found = await store.leafKeys(request.firm);
        if (!found.ok) return refusedBy(found);
        const given = leaf.map((kind) => [kind, versionsOf(found[kind], take)] as const);
        return {
          answer: { ok: true, ...Object.fromEntries(given) },
          count: given.reduce((sum, [, { keys }]) => sum + keys.length, 0),
        };
      }
      case 'platform_hash.fetch': {
        const found = await store.platformHashKeys();
        if (!found.ok) return refusedBy(found);
        const hash = versionsOf(found.hash, take);
        return { answer: { ok: true, hash }, count: hash.keys.length };
      }
      case 'object.new': {
        const made = await store.newObjectKey(nameOf(request));
        if (made.ok) {
          return { answer: { ok: true, reference: made.reference, key: take(made.key) } };
        }
        const { reference } = made;
        const outcome = refusedBy(made);
        return reference === undefined
          ? outcome
          : { ...outcome, answer: { ...outcome.answer, reference } };
      }
      case 'object.open': {
        const { reference } = request;
        const opened = await store.openObjectKey({ ...nameOf(request), reference });
        return opened.ok ? { answer: { ok: true, key: take(opened.key) } } : refusedBy(opened);
      }
      case 'object.move': {
        const { firm, practice, objectToken, reference } = request;
        const moved = await store.moveObjectKeyToPractice({
          firm,
          practice,
          objectToken,
          reference,
        });
        return moved.ok ? { answer: { ok: true } } : refusedBy(moved);
      }
    }
  }

  return Object.freeze<KeyService>({
    async serve(identity, value) {
      if (typeof identity !== 'string') throw new TypeError('identity: not a text');
      const started = now();
      const grant = Object.hasOwn(table, identity) ? table[identity] : undefined;
      const { operation, request } = readRequest(value);

      /** Writes the line of the call, and only then lets its answer go. */
      const written = ({ answer, alarm, count }: Outcome, isBroken = false): Response => {
        const reason = answer.ok ? 'ok' : answer.reason;
        const isRefused =
          operation === undefined || reason === 'not_allowed' || reason === 'bad_request';
        const level = alarm !== undefined || isBroken ? 'error' : answer.ok ? 'info' : 'warn';
        log(level, alarm ?? (isRefused ? 'keys.refused' : codeOf[operation]), {
          ...stated({ op: operation, ...fieldsOf(request) }),
          // The name of a stranger is a text of its own choice.
          ...(grant === undefined ? {} : { identity }),
          ...(answer.reference === undefined ? {} : { object: answer.reference }),
          ...(count === undefined ? {} : { count }),
          answer: reason,
          ms: now() - started,
        });
        return answer;
      };

      const held: Uint8Array[] = [];
      const take: Take = (key) => {
        held.push(key);
        return key;
      };
      const decide = async (): Promise<Outcome> => {
        if (grant === undefined) return refused('not_allowed');
        if (operation === undefined) return refused('bad_request');
        const isGranted =
          grant.operations.includes(operation) &&
          (operation !== 'leaf.fetch' || grant.leaf.length > 0);
        if (!isGranted) return refused('not_allowed');
        if (request === undefined) return refused('bad_request');
        const outcome = await perform(request, grant, take);
        const isZero = held.some((key) => key.every((byte) => byte === 0));
        return isZero ? { ...refused('unavailable'), alarm: 'keys.zero' } : outcome;
      };

      let isGiven = false;
      try {
        let outcome: Outcome;
        try {
          outcome = await decide();
        } catch (error) {
          // The store throws for a mistake of ours alone, which is not to pass for an answer.
          try {
            written(refused('unavailable'), true);
          } catch {
            // Its line cannot be written either: the mistake is still what has to be known.
          }
          throw error;
        }
        try {
          const answer = written(outcome);
          isGiven = answer.ok;
          return answer;
        } catch {
          return refused('unavailable').answer;
        }
      } finally {
        if (!isGiven) for (const key of held) key.fill(0);
      }
    },
  });
}

/** The object as the store names it: one of a firm alone has no practice there. */
const nameOf = ({
  firm,
  practice,
  objectToken,
}: {
  firm: string;
  practice: string | null;
  objectToken: string;
}): { firm: string; practice?: string; objectToken: string } => ({
  firm,
  ...(practice === null ? {} : { practice }),
  objectToken,
});
