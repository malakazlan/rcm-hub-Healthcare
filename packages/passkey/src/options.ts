import { canonicalId, isChallenge } from './identifiers.ts';
import type {
  CredentialDescriptor,
  EnrolmentOptions,
  KnownCredential,
  RelyingParty,
  SignInOptions,
  WithoutAt,
} from './types.ts';
import { algorithms } from './verify.ts';

/** How long the browser waits for the person. */
const fiveMinutes = 300_000;

export interface EnrolmentAsk<Handle extends string> {
  relyingParty: RelyingParty;
  user: {
    /** Our own opaque value for the person, which the authenticator keeps; never an address. */
    handle: Handle & WithoutAt<Handle>;
    name: string;
    displayName: string;
  };
  /** The passkeys the person has: an authenticator that holds one of them makes no second. */
  exclude: readonly KnownCredential[];
  challenge: string;
}

export interface SignInAsk {
  relyingParty: RelyingParty;
  allow: readonly KnownCredential[];
  challenge: string;
}

export function enrolmentOptions<const Handle extends string>({
  relyingParty,
  user,
  exclude,
  challenge,
}: EnrolmentAsk<Handle>): EnrolmentOptions {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(user.handle)) throw new TypeError('not an opaque handle');
  return {
    challenge: checkedChallenge(challenge),
    rp: { id: relyingParty.id, name: relyingParty.name },
    user: {
      id: Buffer.from(user.handle).toString('base64url'),
      name: user.name,
      displayName: user.displayName,
    },
    pubKeyCredParams: algorithms.map((alg) => ({ type: 'public-key', alg })),
    timeout: fiveMinutes,
    attestation: 'none',
    excludeCredentials: exclude.map(described),
    authenticatorSelection: {
      residentKey: 'preferred',
      requireResidentKey: false,
      userVerification: 'required',
    },
  };
}

export const signInOptions = ({ relyingParty, allow, challenge }: SignInAsk): SignInOptions => ({
  challenge: checkedChallenge(challenge),
  rpId: relyingParty.id,
  allowCredentials: allow.map(described),
  timeout: fiveMinutes,
  userVerification: 'required',
});

function checkedChallenge(challenge: string): string {
  if (!isChallenge(challenge)) throw new TypeError('not a challenge');
  return challenge;
}

function described({ id: text, transports }: KnownCredential): CredentialDescriptor {
  const id = canonicalId(text);
  if (id === null) throw new TypeError('not a credential id');
  return {
    type: 'public-key',
    id,
    ...(transports === undefined ? {} : { transports: [...transports] }),
  };
}
