# @rcm/passkey

Enrols a passkey and verifies a sign-in with it. It is the only package that imports the
WebAuthn library; `tools/lint/import-boundaries.ts` holds that.

## What the caller does

1. Makes a challenge with `newChallenge`, keeps it, and spends it once, whatever the answer.
2. Reads whom an answer names with `answerIdentity`, never from the answer itself.
3. Finds the stored credential by that `id`, and passes `verifiedSignIn` its `id`, `publicKey`,
   `counter` and `syncable` as they were stored. A credential that was stored wrongly throws.
4. Stores the new `counter` and `synced` of a sign-in that was accepted.

**With an empty `allow` the caller compares the handle.** `signInOptions` with no passkey
named lets the browser offer any passkey of the host, so the answer alone says who it is.
`userHandle` must then be there and be the handle of the account that the `id` belongs to;
missing or different, the sign-in is refused. No signature covers the handle: what proves the
person is the passkey, and the handle only shows a mix-up.

An enrolled `id` is compared with those of all accounts: one that is known already is refused.
