import { randomBytes } from 'node:crypto';
import {
  answerIdentity,
  newChallenge,
  verifiedEnrolment,
  verifiedSignIn,
  type RelyingParty,
  type Why,
} from '@rcm/passkey';
import { softwareAuthenticator, type Authenticator, type Make } from '@rcm/passkey-test';
import type { Server } from '@rcm/test-db';

/** Where the invented pages of sign-in stand. */
const origin = 'https://staff.invalid';
const relyingParty: RelyingParty = { id: 'staff.invalid', name: 'RCM Hub' };
/** An address of the range for documentation. */
const from = '203.0.113.7';

export interface EnrolledPasskey {
  /** The key of its row. */
  id: string;
  authenticator: Authenticator;
}

/**
 * A passkey of a person, by an authenticator made of software. The superuser writes its row: no
 * function enrols one yet.
 */
export async function enrolledPasskey(
  server: Server,
  database: string,
  { firm, account }: { firm: string; account: string },
  make: Make = {},
): Promise<EnrolledPasskey> {
  const authenticator = softwareAuthenticator(make);
  const challenge = newChallenge();
  const answer = authenticator.enrol({ challenge, origin, relyingParty: relyingParty.id });
  const enrolment = await verifiedEnrolment({ answer, challenge, origin, relyingParty });
  if (!enrolment.ok) throw new Error(`the authenticator of the test is refused: ${enrolment.why}`);
  const { id, publicKey, counter, transports, syncable, synced, model } = enrolment.credential;
  const row = server.sql(
    database,
    `INSERT INTO identity.passkey (firm_id, account_id, credential_identifier, public_key,
       authenticator_model, signature_count, transports, backup_eligible, backup_state)
     VALUES ('${firm}', '${account}', '${id}', '\\x${Buffer.from(publicKey).toString('hex')}',
       '${model}', ${String(counter)}, '{${transports.join(',')}}', ${String(syncable)}, ${String(synced)})
     RETURNING id`,
  );
  return { id: row, authenticator };
}

/** One statement on the one connection of the sign-in login, and its rows. */
export type Ask = <Row>(text: string, values?: readonly unknown[]) => Promise<Row[]>;

/** What the page of a sign-in was given, with the value of its cookie. */
export interface Ceremony {
  challenge: string;
  origin: string;
  relyingParty: string;
  preSession: string;
}

/** The first request of a sign-in: a challenge for the page. */
export async function keptChallenge(ask: Ask): Promise<Ceremony> {
  const [challenge, preSession] = [newChallenge(), randomBytes(32).toString('base64url')];
  await ask('SELECT platform.challenge_keep($1, $2, $3)', [
    'passkey_sign_in',
    challenge,
    preSession,
  ]);
  return { challenge, origin, relyingParty: relyingParty.id, preSession };
}

export type SignedIn =
  | { session: string; token: string }
  /** `null`: nothing was begun, because the passkey is unknown or its challenge is gone. */
  | { session: null; why: Why | 'refused' | null };

/**
 * The second request of a sign-in, as the program will do it: one transaction that begins, holds
 * the answer against the passkey, and ends with a session or with a failure. It is committed
 * either way.
 */
export async function signedIn(
  ask: Ask,
  answer: unknown,
  { challenge, preSession }: Ceremony,
  { oldToken = null, source = from }: { oldToken?: string | null; source?: string } = {},
): Promise<SignedIn> {
  const credential = answerIdentity(answer)?.id ?? null;
  if (credential === null) return { session: null, why: 'form' };
  await ask('BEGIN');
  try {
    const [begun] = await ask<{
      public_key: Uint8Array;
      signature_count: string;
      backup_eligible: boolean;
    }>('SELECT * FROM platform.sign_in_begin($1, $2, $3)', [credential, challenge, preSession]);
    let end: SignedIn = { session: null, why: null };
    if (begun !== undefined) {
      const verified = await verifiedSignIn({
        ...{ answer, challenge, origin, relyingParty },
        credential: {
          id: credential,
          publicKey: begun.public_key,
          counter: Number(begun.signature_count),
          syncable: begun.backup_eligible,
        },
      });
      if (verified.ok) {
        const token = randomBytes(32).toString('base64url');
        const [opened] = await ask<{ id: string | null }>(
          'SELECT platform.session_open($1, $2, $3, $4, $5, $6, $7) AS id',
          [credential, verified.counter, verified.synced, token, oldToken, source, 'desktop'],
        );
        const session = opened?.id ?? null;
        end = session === null ? { session, why: 'refused' } : { session, token };
      } else {
        await ask('SELECT platform.sign_in_failed($1, $2, $3)', [credential, verified.why, source]);
        end = { session: null, why: verified.why };
      }
    }
    await ask('COMMIT');
    return end;
  } catch (error) {
    await ask('ROLLBACK');
    throw error;
  }
}
