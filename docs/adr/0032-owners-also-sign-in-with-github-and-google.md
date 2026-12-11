# Owners also sign in with GitHub and Google

This ADR amends ADR-0012. ADR-0012 left OAuth sign-in out of v1 for two reasons: the applications it needs and their secrets, and a third party told of every sign-in. Since then, staging has been removed (#176), so each provider needs only one application. The Website milestone also aims for a sign-in that a developer gets through in one click. The owner decided to add GitHub and Google.

**The decision.** An Owner signs in with GitHub or Google, in addition to a passkey and an emailed code.

- **Where it runs.** In Better Auth's social providers, inside our API, like the other methods (ADR-0006, ADR-0022). The provider calls back through the website's relay of `/auth/*`, so the session cookie stays on `batzar.io`. There is one OAuth application per provider, for production. A person creates and rotates its client identifier and secret, which are secrets of the `server` environment.
- **What it asks for.** The Owner's email address and name, nothing more: `read:user` and `user:email` on GitHub, `openid email profile` on Google. A sign-in that yields no verified address is refused, since claim links, notices and recovery all go to that address (ADR-0012).
- **Linking.** When a provider's verified address matches an existing account, the sign-in reaches that account, and the account remembers the provider. Both providers say whether an address is verified, and an address they do not vouch for is never linked: no provider is trusted by default. On the account page, an Owner sees their providers and unlinks one; the emailed code always remains.
- **New addresses.** When a provider's address has no account, the sign-in follows the Waitlist (ADR-0033): an admitted address, or one holding a pending Invitation, creates its account; any other address joins the Waitlist.
- **Order on the page.** GitHub and Google come first, then a passkey, then the emailed code as the way back. After a first sign-in by provider or code, the Owner is offered a passkey on that device, as today.
- **What the provider learns.** That the Owner signs in to Batzar, whenever they use it; the privacy policy of M3 says so. The provider's account identifier is stored with the account, in the deployment's Region (ADR-0029), and erased with it (ADR-0027).

## Considered Options

- **GitHub alone**: rejected. It suits developers, but the use cases on the home page include researchers and teams who may have no GitHub account.
- **A provider as the only way in**: rejected. An Owner who has no provider account, or loses it, still needs the emailed code, and a passkey stays the fastest sign-in on a device that holds one.
- **Ask before linking an address**: rejected. Only an address the provider marks verified is linked, and the emailed code already proves the same mailbox, so asking would add a step that protects nothing.

## Consequences

- ADR-0012's "no OAuth application and no client secret to manage" no longer holds. There are two applications and four secrets, kept as `server` secrets and never in the repository.
- An account is as safe as its mailbox and the provider accounts it links, which is accepted, as it was for the mailbox.
- Sign-in depends less on email delivery: an Owner with a provider spends no code.
