import { randomBytes, type KeyObject } from 'node:crypto';
import type { Logger } from '@rcm/logger';
import {
  readLeafKeys,
  readMade,
  readNewKey,
  readOpenedKey,
  type LeafKeys,
  type Made,
  type NewKey,
  type OpenedKey,
  type Refusal,
  type Versions,
} from './answer.ts';
import { connectionsTo, type Try } from './connections.ts';
import { heldKeys } from './leaf-keys.ts';
import { NoAnswer } from './no-answer.ts';
import { id, messageOf, type Request } from './request.ts';

export type { Made, NewKey, OpenedKey, Refusal } from './answer.ts';

export interface KeyClientOptions {
  /** Where the door listens: a name and a port, as `keys:4200`. */
  address: string;
  /** The name in the certificate of the door. */
  serverName: string;
  /** The paths of three files in PEM. They are read again for every new connection. */
  certificate: string;
  key: string;
  /** Who signs the certificate of the door. No other authority is believed. */
  authority: string;
  /** A clock that never goes back, in milliseconds. */
  clock: () => number;
  /** Writes a line of the log, and never throws. */
  told: Logger['warn'];
}

/** The versions of one key of a firm that were held when they were asked for. */
export interface KeyVersions {
  newest: number;
  /** For an unknown version `undefined`; it is then looked for, for the next who asks. */
  keyOf: (version: number) => KeyObject | undefined;
}

/** Whose key it is. */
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

type Half = ({ ok: true } & KeyVersions) | Refusal;

export interface KeyClient {
  /** Both keys of a firm. */
  leafKeys: (firm: string) => Promise<{ ok: true; data: KeyVersions; hash: KeyVersions } | Refusal>;
  /** One of the two. For a version that is not held it asks the service first. */
  dataKeys: (firm: string, version?: number) => Promise<Half>;
  hashKeys: (firm: string, version?: number) => Promise<Half>;
  newKey: (named: KeyName & Why) => Promise<NewKey>;
  openKey: (named: KeyName & Why & { reference: string }) => Promise<OpenedKey>;
  createFirm: (firm: string) => Promise<Made>;
  createPractice: (firm: string, practice: string) => Promise<Made>;
  /** Drops every key and every connection. A call after it is answered `unavailable`. */
  close: () => void;
}

/** Each could have the runtime believe an authority that is not ours. */
const refusedVariables = ['NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_EXTRA_CA_CERTS'];
/** The least time between two lines of a service that is not there, in milliseconds. */
const lineEvery = 60_000;
/** What has no effect at the service, so that it may be asked twice. */
const repeatable: Request['operation'][] = ['leaf.fetch', 'object.open'];

const nameForm = /^[A-Za-z0-9.-]+$/;
function placeOf(address: string): { host: string; port: number } {
  const [, host = '', port = ''] = /^([^:]*):([1-9]\d{0,4})$/.exec(address) ?? [];
  if (!nameForm.test(host) || Number(port) > 65_535) {
    throw new TypeError('address: not a name and a port, as keys:4200');
  }
  return { host, port: Number(port) };
}

/** The component is always the same one: no caller can name another. */
const fieldsOf = ({ firm, practice, objectToken, actor, reason }: KeyName & Why) => ({
  firm: id('firm', firm),
  practice: practice === null ? null : id('practice', practice),
  objectToken: id('objectToken', objectToken),
  component: 'file_service',
  actor: 'user' in actor ? { user: id('user', actor.user) } : { job: id('job', actor.job) },
  reason,
});

/**
 * The way of a process to the door of the key service. It opens also when the service or the
 * files are not there: its calls are answered `unavailable` then.
 */
export function openKeyClient(options: KeyClientOptions): KeyClient {
  for (const name of refusedVariables) {
    if (process.env[name] !== undefined) throw new Error(`take ${name} away`);
  }
  const { address, serverName, certificate, key, authority, clock, told } = options;
  if (!nameForm.test(serverName)) throw new TypeError('serverName: not a name');
  const connections = connectionsTo({
    ...{ ...placeOf(address), serverName },
    ...{ certificate, key, authority },
  });
  let isClosed = false;
  let toldAt = -Infinity;

  /** Says why there is no answer: a silence now and then, a mistake each time. */
  function tell({ operation, firm }: Request, { code, fields }: NoAnswer): void {
    if (isClosed) return;
    if (code === 'key_client.silent') {
      const now = clock();
      if (now - toldAt < lineEvery) return;
      toldAt = now;
    }
    told(code, { op: operation, firm, ...fields });
  }

  async function ask<Answer>(
    request: Request,
    read: (body: Buffer, name: string) => Answer,
  ): Promise<Answer | Refusal> {
    if (isClosed) return { ok: false, reason: 'unavailable' };
    /** Each try has a name of its own, so that no late answer to the first passes for its own. */
    const next = (): Try<Answer> => {
      const name = randomBytes(16).toString('base64url');
      return {
        request: messageOf(serverName, { ...request, id: name }),
        read: (body) => read(body, name),
      };
    };
    try {
      return await connections.call(next, repeatable.includes(request.operation));
    } catch (error) {
      if (!(error instanceof NoAnswer)) throw error;
      tell(request, error);
      return { ok: false, reason: 'unavailable' };
    }
  }

  const held = heldKeys((firm) => ask({ operation: 'leaf.fetch', firm }, readLeafKeys), clock);
  const versionsOf = (firm: string, { newest, keys }: Versions): KeyVersions => ({
    newest,
    keyOf(version) {
      const found = keys.get(version);
      if (found === undefined) held.look(firm);
      return found;
    },
  });
  async function half(kind: 'data' | 'hash', firm: string, version?: number): Promise<Half> {
    const wanted = version === undefined ? undefined : { kind, version };
    const found: LeafKeys = await held.ask(id('firm', firm), wanted);
    return found.ok ? { ok: true, ...versionsOf(firm, found[kind]) } : found;
  }

  return {
    async leafKeys(firm) {
      const found = await held.ask(id('firm', firm));
      if (!found.ok) return found;
      return { ok: true, data: versionsOf(firm, found.data), hash: versionsOf(firm, found.hash) };
    },
    dataKeys: (firm, version) => half('data', firm, version),
    hashKeys: (firm, version) => half('hash', firm, version),
    newKey: async (named) => ask({ operation: 'object.new', ...fieldsOf(named) }, readNewKey),
    openKey: async (named) => {
      const reference = id('reference', named.reference);
      return ask({ operation: 'object.open', ...fieldsOf(named), reference }, readOpenedKey);
    },
    createFirm: async (firm) => ask({ operation: 'firm.create', firm: id('firm', firm) }, readMade),
    createPractice: async (firm, practice) =>
      ask(
        {
          operation: 'practice.create',
          ...{ firm: id('firm', firm), practice: id('practice', practice) },
        },
        readMade,
      ),
    close() {
      isClosed = true;
      held.drop();
      connections.close();
    },
  };
}
