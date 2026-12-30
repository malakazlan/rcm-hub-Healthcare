/** The site a passkey belongs to: one exact host, never the domain above it. */
export interface RelyingParty {
  id: string;
  /** Shown to the person by the browser. */
  name: string;
}

/** A passkey that is already enrolled, as the options name it. */
export interface KnownCredential {
  id: string;
  transports?: readonly string[];
}

/** What is kept of an enrolled passkey. */
export interface Credential {
  /** Base64url without padding. */
  id: string;
  /** The key as the authenticator stated it, a COSE key of 533 bytes at most. */
  publicKey: Uint8Array;
  counter: number;
  /** How the browser may reach the authenticator, as the browser says it. */
  transports: readonly string[];
  /** True when the passkey can be synced between devices. It never changes. */
  syncable: boolean;
  /** True when it is synced at this moment. */
  synced: boolean;
  /** The model the authenticator states, which nobody has proven. */
  model: string;
}

/** Why an answer is refused. No text of the library and nothing of the answer is ever added. */
export type Why =
  | 'origin'
  | 'relying_party'
  | 'challenge'
  | 'user_verification'
  | 'signature'
  | 'counter'
  | 'backup'
  | 'form'
  | 'algorithm';

export interface Refused {
  ok: false;
  why: Why;
}

/** What an answer of the browser is held against. The answer itself may be anything. */
export interface Expected {
  answer: unknown;
  /** The challenge of this one ceremony, as `newChallenge` made it. */
  challenge: string;
  /** The one origin of the page, compared character by character. */
  origin: string;
  relyingParty: RelyingParty;
}

/** `T`, or nothing at all when the text holds an `@`: an email address is not a handle. */
export type WithoutAt<T extends string> = T extends `${string}@${string}` ? never : T;

/** What the page passes to `navigator.credentials.create`, as JSON. */
export interface EnrolmentOptions {
  challenge: string;
  rp: RelyingParty;
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: { type: 'public-key'; alg: number }[];
  timeout: number;
  attestation: 'none';
  excludeCredentials: CredentialDescriptor[];
  authenticatorSelection: {
    residentKey: 'preferred';
    requireResidentKey: false;
    userVerification: 'required';
  };
}

/** What the page passes to `navigator.credentials.get`, as JSON. */
export interface SignInOptions {
  challenge: string;
  rpId: string;
  /** Empty when the person has not said who they are: the browser then offers its own. */
  allowCredentials: CredentialDescriptor[];
  timeout: number;
  userVerification: 'required';
}

export interface CredentialDescriptor {
  type: 'public-key';
  id: string;
  transports?: string[];
}
