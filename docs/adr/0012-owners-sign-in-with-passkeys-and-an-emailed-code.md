# Owners sign in with passkeys and an emailed code

Owners sign in with a passkey (WebAuthn), or with a one-time code sent to their email address when no passkey is at hand. There is no password and, in v1, no sign-in through GitHub, Google or any other identity provider. Both methods run in Better Auth inside our Worker (ADR-0006): its email OTP plugin and its passkey plugin (`@better-auth/passkey`, built on SimpleWebAuthn).

**Sign-up** takes an emailed code. The address must be proven, because claim links, notifications and recovery all go to it. Once signed in, the Owner is offered to create a passkey on that device.

**Several devices.** An account holds several passkeys, one per device or password manager, up to a ceiling. On a new computer the Owner signs in with an emailed code, then adds a passkey there. A passkey synced by a password manager or a platform account works on every device that shares it. The signed-in Owner lists their passkeys with the name, the creation date and the last use of each, renames them, and removes one. Adding or removing a passkey sends an email to the Owner.

**Recovery** is the emailed code: losing every device never locks an Owner out. The account is therefore as safe as the mailbox, which is accepted for v1.

**Relying party.** The relying party identifier is the website's hostname in each environment (`batzar.io`, `staging.batzar.io`, `localhost`), so that a passkey made on staging is never offered on production.

**Regions.** A passkey, its public key and its counter are stored with the account, in the Owner's Home Region. A sign-in by passkey, like a sign-in by email, does not know the Region beforehand, so it looks the credential up in both regional account stores (ADR-0001). The Directory learns nothing about passkeys.

## Considered Options

- **GitHub and Google OAuth, beside the emailed code**: the first plan. Rejected for v1: two OAuth applications per provider and environment, with their secrets to create and rotate by hand, and a third party told of every sign-in, for a convenience that passkeys give as well. GitHub may come back as an option for developers.
- **Passkeys alone**: rejected, since an Owner who loses their devices would have no way back, and an email address is needed anyway.
- **A link in the email instead of a code**: rejected, since a code works when the email is read on another device than the browser that asked for it.
- **Passwords**: rejected, for the usual reasons: reuse, phishing, and a reset flow that is an emailed code anyway.

## Consequences

- No OAuth application and no client secret to manage for Owner sign-in. The human step that created them is dropped.
- Sign-in depends on email delivery (Cloudflare Email Service, ADR-0001) for every new device and every recovery.
- An Owner may later make a passkey mandatory for their account, which would turn the emailed code into a recovery step that needs a second factor; not in v1.
- The passkey plugin on Workers with D1 is unproven, like the rest of Better Auth there (ADR-0006); the first sign-in slice proves it.
