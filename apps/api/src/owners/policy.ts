/** The defaults of Owner sign-in (docs/spec.md, "Defaults to tune during the private alpha"). */

/** An emailed sign-in code: six digits, valid five minutes, three attempts (ADR-0012). */
export const signInCode = { digits: 6, lifetimeSeconds: 5 * 60, attempts: 3 } as const;

/** Passkeys per Owner. */
export const passkeyCeiling = 20;

/** Adding or removing a passkey needs a sign-in at most this old. */
export const recentSignInSeconds = 10 * 60;

/** A website session lasts a week. */
export const sessionLifetimeSeconds = 7 * 24 * 60 * 60;
