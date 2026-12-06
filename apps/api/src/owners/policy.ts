/** The defaults of Owner sign-in (docs/spec.md, "Defaults to tune during the private alpha"). */

/** An emailed sign-in code: six digits, valid five minutes, three attempts (ADR-0012). */
export const signInCode = { digits: 6, lifetimeSeconds: 5 * 60, attempts: 3 } as const;

/**
 * Wrong codes an email address may enter in an hour, across the codes sent to it. Asking for a
 * new code gives three new attempts, so without this ceiling the rate of sending would be the
 * only bound on guessing.
 */
export const wrongCodesPerHour = 10;

/**
 * Notices (passkey added or removed, sign-in by code) one Owner may receive in 24 hours. Past
 * it, they are dropped: otherwise an Owner adding and removing passkeys in a loop would spend
 * the notices of everyone.
 */
export const noticesPerDay = 10;

/** Passkeys per Owner. */
export const passkeyCeiling = 20;

/** Adding or removing a passkey needs a sign-in at most this old. */
export const recentSignInSeconds = 10 * 60;

/** A website session lasts a week. */
export const sessionLifetimeSeconds = 7 * 24 * 60 * 60;
