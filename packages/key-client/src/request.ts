import { isId } from './id.ts';

/** The most bytes that the door takes. */
const longest = 4096;

export interface Request {
  operation: 'leaf.fetch' | 'object.new' | 'object.open' | 'firm.create' | 'practice.create';
  firm: string;
  /** The rest of its fields. */
  [name: string]: unknown;
}

/** An identifier in its form. Another is the mistake of the caller; its value is not repeated. */
export function id(name: string, value: string): string {
  if (!isId(value)) throw new TypeError(`${name}: not an identifier in small letters`);
  return value;
}

/** The bytes of a request, head and body. The caller has a say in its body alone. */
export function messageOf(serverName: string, request: Request): string {
  const body = JSON.stringify(request);
  const length = Buffer.byteLength(body);
  if (length > longest) throw new TypeError(`request: more than ${String(longest)} bytes`);
  return (
    `POST /v1 HTTP/1.1\r\nHost: ${serverName}\r\nConnection: close\r\nContent-Type: application/json\r\n` +
    `Content-Length: ${String(length)}\r\n\r\n${body}`
  );
}
