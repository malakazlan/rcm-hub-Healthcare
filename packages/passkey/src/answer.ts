import { canonicalId } from './identifiers.ts';

/** An answer may be this long, as the JSON text of the fields that are read. */
const longest = 64 * 1024;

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

/**
 * The fields of an answer that are used, copied one by one into an object of our own. What
 * else the browser or a stranger sent stays behind. Throws when the answer has another form.
 */
export const enrolmentAnswer = (sent: unknown): EnrolmentAnswer =>
  answer(sent, (response) => ({
    clientDataJSON: encoded(response.clientDataJSON),
    attestationObject: encoded(response.attestationObject),
    transports: transports(response.transports),
  }));

export const signInAnswer = (sent: unknown): SignInAnswer =>
  answer(sent, (response) => ({
    clientDataJSON: encoded(response.clientDataJSON),
    authenticatorData: encoded(response.authenticatorData),
    signature: encoded(response.signature),
  }));

function answer<Response>(
  sent: unknown,
  read: (response: Record<string, unknown>) => Response,
): Answer<Response> {
  const { id, rawId, type, response } = record(sent);
  if (type !== 'public-key') throw wrongForm();
  const copy: Omit<Answer<Response>, 'clientExtensionResults'> = {
    id: credentialId(id),
    rawId: credentialId(rawId),
    type,
    response: read(record(response)),
  };
  if (JSON.stringify(copy).length > longest) throw wrongForm();
  return { ...copy, clientExtensionResults: {} };
}

const wrongForm = (): TypeError => new TypeError('not an answer of an authenticator');

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null) throw wrongForm();
  return value as Record<string, unknown>;
}

function encoded(value: unknown): string {
  if (typeof value !== 'string' || value.length > longest) throw wrongForm();
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw wrongForm();
  return value;
}

function credentialId(value: unknown): string {
  const text = encoded(value);
  if (canonicalId(text) !== text) throw wrongForm();
  return text;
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
