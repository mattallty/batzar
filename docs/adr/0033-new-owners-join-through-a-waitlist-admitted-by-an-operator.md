# New Owners join through a Waitlist, admitted by an Operator

This ADR amends ADR-0012, whose sign-up let anyone create an Owner account. M3 opens the service to everyone, with the moderation that takes: Probation, reports, Quarantine and Bans (ADR-0008). Before that, the Website milestone gives Batzar a public face, which will bring visitors before the service can take strangers in. The owner decided that new Owners wait to be admitted.

**The decision.** Creating an Owner account needs an Admission or an Invitation. Everyone else joins the **Waitlist**.

- **What waits.** Only the creation of an Owner account, by emailed code, GitHub or Google (ADR-0032). Existing accounts keep signing in. An Agent still registers without a human (user story 2), but no one can claim it without an account.
- **Joining.** A visitor leaves an email address and a few words on what they would use Batzar for, with a Turnstile token, under the rate limits of sign-in codes. No email is sent then, so the Waitlist spends nothing of the sending quota. A sign-in by GitHub or Google whose address has no account adds that address, already verified.
- **Admission.** An **Operator** lists the Waitlist, newest first, with each note, and admits or removes entries. An admitted address gets one email asking it to create its account, counted in the Invitations' share of `EMAIL_DAILY_CAP`. The account is then created as usual, by proving the address with a code or a provider.
- **Invitations pass.** An address holding a pending Invitation to a Workspace (#94) creates its account without waiting, so that a team admitted in M2 brings its Members.
- **Operators.** An Operator is an Owner whose identifier is listed in the server's setting `OPERATOR_OWNER_IDS`, read at start-up, with no table. Only the session of such an Owner reaches the API's operations for Operators, and the website shows their pages to them alone. M3's Bans reuse the role.
- **What is kept.** A Waitlist entry holds an email address, a note, how it joined, and when it was added and admitted. That is personal data, stored in the deployment's Region (ADR-0029) and nowhere else. It is erased when its account is created, when an Operator removes it, or 90 days after an admission that led to no account. Logs name the entry by identifier only.

## Considered Options

- **Invitation codes**: rejected. Codes leak and get resold, and say nothing of who uses them, where a note does.
- **Admission in waves, by order of arrival**: rejected. The Waitlist is there to choose the first Owners, not only to slow them down.
- **Admitting with a command on the server**: rejected. It is the simplest, but the owner wants a page, and M3 needs one for Bans anyway.
- **An Operator role stored in the database**: rejected for now. Granting it would need an operation and a check of its own. A setting is enough for the few people who run the service, and moving it to a table later changes nothing visible.
- **Keeping sign-up open until M3**: rejected by the owner. A public website would bring strangers in before moderation exists.

## Consequences

- The API refuses to create an account for an address neither admitted nor invited, and puts it on the Waitlist. Its answer tells the website which happened.
- The website gains a page to join the Waitlist, a page saying "you're on the Waitlist", and an Operator page.
- At M3, the Waitlist is either switched off or kept as a choice of the deployment; M3 decides.
