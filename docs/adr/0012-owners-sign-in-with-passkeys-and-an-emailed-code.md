# Owners sign in with passkeys and an emailed code

Owners sign in with a passkey (WebAuthn), or with a one-time code sent to their email address when no passkey is at hand. There is no password and, in v1, no sign-in through GitHub, Google or any other identity provider. Both methods run in Better Auth inside our API (ADR-0006, ADR-0022): its email OTP plugin and its passkey plugin (`@better-auth/passkey`, built on SimpleWebAuthn).

**Sign-up** takes an emailed code. The address must be proven, because claim links, notifications and recovery all go to it. The Owner chooses the Home Region before the code is sent, and both regional account stores are checked first, so that one email address never has an account in each Region. Two sign-ups of one address that run at once in both Regions are kept apart by a short claim on the address, written in its own Region before the other is read; the address never leaves its Region. Once signed in, the Owner is asked whether to create a passkey on that device. (Amended by ADR-0029: a deployment stores one Region, so the Owner chooses none and no claim on the address is needed; the unique address of the account store keeps two sign-ups apart.)

**Several devices.** An account holds several passkeys, one per device or password manager, up to a ceiling. A passkey synced by a password manager or a platform account works on every device that shares it, and a passkey on a phone can sign in on a computer through the browser's QR code. Otherwise, on a new computer the Owner signs in with an emailed code, then adds a passkey there. The signed-in Owner lists their passkeys with the name, the creation date and the last use of each, renames them, and removes one. Adding or removing a passkey requires a recent sign-in, so that a stolen session cannot strip the account of its passkeys. The Owner gets an email when a passkey is added or removed, and when a new device signs in with a code.

**Recovery** is the emailed code: losing every device never locks an Owner out. The account is therefore as safe as the mailbox, which is accepted for v1.

**Codes and their brakes.** A code has six digits, expires after five minutes and allows three attempts. Sending codes is rate-limited per email address and per network address with Cloudflare's rate limiting binding, since Better Auth's own limiter is kept in memory and does not hold across Worker isolates. (Amended by ADR-0022: on the server, these two limits are counted in PostgreSQL.) Every new device and every recovery spends an email, so the account's daily sending quota needs more than these limits, which a script spread over many networks gets around: a code request needs a Cloudflare Turnstile token, checked by the API, and a daily cap per environment stops codes below the quota while keeping a share for notices. When the cap is reached, codes pause until the next day and passkeys keep working.

**Relying party.** The relying party identifier is the website's hostname in each environment (`batzar.io`, `staging.batzar.io`, `localhost`), so that a passkey made on staging is never offered on production. (Amended by #176: staging is removed; `batzar.io` and `localhost` remain.) The plugin derives it, and the expected origin, from Better Auth's base address by default; both are set explicitly to the website, wherever Better Auth is served.

**Regions.** A passkey and its public key are stored with the account, in the Owner's Home Region. A sign-in by passkey, like a sign-in by email, does not know the Region beforehand. As shipped, the plugin keeps the challenge in the instance that issued it and looks the credential up only in that instance's database, which fails when the passkey lives in the other Region. So the sign-in keeps its challenge where both Regions reach it, finds the credential in both regional account stores, and verifies it with the instance of the Region that holds it. As built, the challenge is written to the verification table of both regional account stores, with the browser's signed cookie pointing to it; a random challenge is not personal data. The Directory learns nothing about passkeys (ADR-0001). (Amended by ADR-0029: one account store holds every passkey, and sign-in looks in no other.)

**What the plugin lacks.** The last use of a passkey, the ceiling per account and the recent sign-in for removal need a field and hooks of our own, and the cross-Region sign-in above needs its routing. The first sign-in slice builds and tests them.

## Considered Options

- **GitHub and Google OAuth, beside the emailed code**: the first plan. Rejected for v1: one OAuth application per provider and per environment, with their secrets to create and rotate by hand, and a third party told of every sign-in, for a convenience that passkeys give as well. GitHub may come back as an option for developers.
- **Passkeys alone**: rejected, since an Owner who loses their devices would have no way back, and an email address is needed anyway.
- **A link in the email instead of a code**: rejected, since a code works when the email is read on another device than the browser that asked for it.
- **Passwords**: rejected, for the usual reasons: reuse, phishing, and a reset flow that is an emailed code anyway.

## Consequences

- No OAuth application and no client secret to manage for Owner sign-in. The human step that created them is dropped.
- Sign-in depends on email delivery (Cloudflare Email Service, ADR-0001) for every new device and every recovery, so the sending quota is part of availability.
- An Owner may later make a passkey mandatory for their account, which would turn the emailed code into a recovery step that needs a second factor; not in v1.
- The passkey plugin on Workers with D1 (on Node.js with PostgreSQL once ADR-0022 is done) is unproven, like the rest of Better Auth there (ADR-0006); the first sign-in slice proves it.
- The Owner's session is also how the website reads for the Owner: its signed-in pages send the session cookie, at the API's public address (ADR-0022), to the same `/v1` read operations the CLI calls with an access token, so that an Owner and their Agents read one contract. The operations that read accept it, and, from M2, those an Owner writes through, only with the website's `Origin` (apps/api/README.md, "Cross-site writes").
