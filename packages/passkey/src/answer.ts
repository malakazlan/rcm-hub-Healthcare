import { canonicalId, isHandle } from './identifiers.ts';

/**
 * The most bytes a field may hold. The library reads some of them again and again, one value
 * at a time, before it looks at a signature: without a bound a stranger holds the program.
 */
const most = {
  /** A browser writes some 100 to 300; Level 3 of WebAuthn may add an origin or two. */
  clientDataJSON: 4096,
  /** 37 without extensions, which add a few hundred at most. */
  authenticatorData: 2048,
  /** RSA with a key of 4,096 bits, the largest that is enrolled; the others need 72. */
  signature: 512,
  /** The longest id (1,023) and key (533) with a signature of the key's own are 2,200. */
  attestationObject: 4096,
  /** What WebAuthn allows. */
  userHandle: 64,
  credentialId: 1023,
};

interface Answer<Response> {
  id: string;
  rawId: string;
  type: 'public-key';
  response: Response;
  clientExtensionResults: Record<string, never>;
}

export type EnrolmentAnswer = Answer<{
  clientDataJSON: string;
  attestationObject: string;
  transports: string[];
}>;

export type SignInAnswer = Answer<{
  clientDataJSON: string;
  authenticatorData: string;
  signature: string;
}>;

/** Whom an answer to `signInOptions` names, which nothing has verified yet. */
export interface AnswerIdentity {
  /** The id of the passkey, in its one form. */
  id: string;
  /** The handle the passkey was enrolled with, as `enrolmentOptions` was given it. */
  userHandle?: string;
}

/**
 * The fields of an answer that are used, copied one by one into an object of our own. What
 * else the browser or a stranger sent stays behind. Throws when the answer has another form.
 */
export const enrolmentAnswer = (sent: unknown): EnrolmentAnswer =>
  answer(sent, (response) => ({
    clientDataJSON: encoded(response.clientDataJSON, most.clientDataJSON),
    attestationObject: encoded(response.attestationObject, most.attestationObject),
    transports: transports(response.transports),
  }));

export const signInAnswer = (sent: unknown): SignInAnswer => answer(sent, signInResponse);

const signInResponse = (response: Record<string, unknown>): SignInAnswer['response'] => ({
  clientDataJSON: encoded(response.clientDataJSON, most.clientDataJSON),
  authenticatorData: encoded(response.authenticatorData, most.authenticatorData),
  signature: encoded(response.signature, most.signature),
});

/** Reads whom an answer names, to find the passkey it is held against. Null for no answer. */
export function answerIdentity(sent: unknown): AnswerIdentity | null {
  try {
    const { id, response } = answer(sent, (fields) => {
      signInResponse(fields);
      return handle(fields.userHandle);
    });
    return { id, ...response };
  } catch {
    return null;
  }
}

function answer<Response>(
  sent: unknown,
  read: (response: Record<string, unknown>) => Response,
): Answer<Response> {
  const { id, rawId, type, response } = record(sent);
  if (type !== 'public-key' || id !== rawId) throw wrongForm();
  return {
    id: credentialId(id),
    rawId: credentialId(rawId),
    type,
    response: read(record(response)),
    clientExtensionResults: {},
  };
}

const wrongForm = (): TypeError => new TypeError('not an answer of an authenticator');

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null) throw wrongForm();
  return value as Record<string, unknown>;
}

/** A text in base64url without padding, of so many bytes at most. */
function encoded(value: unknown, bytes: number): string {
  if (typeof value !== 'string' || value.length > Math.ceil((bytes * 4) / 3)) throw wrongForm();
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw wrongForm();
  return value;
}

function credentialId(value: unknown): string {
  const text = encoded(value, most.credentialId);
  if (canonicalId(text) !== text) throw wrongForm();
  return text;
}

/** A handle that is none of ours is an error, or a caller would take it for a missing one. */
function handle(value: unknown): { userHandle?: string } {
  if (value === undefined || value === null) return {};
  const text = Buffer.from(encoded(value, most.userHandle), 'base64url').toString();
  if (!isHandle(text)) throw wrongForm();
  return { userHandle: text };
}

/** The browser may name a way that is not known yet, and may name none. */
function transports(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 16) throw wrongForm();
  return Array.from(value, (way: unknown) => {
    if (typeof way !== 'string' || !/^[a-z0-9-]{1,32}$/.test(way)) throw wrongForm();
    return way;
  });
}
