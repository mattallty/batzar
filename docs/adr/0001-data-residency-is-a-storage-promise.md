# Data residency is a storage promise, per project and per account

Every project and every account has a Region (EU or US), fixed at creation. We promise that its data is stored at rest, and that its stateful processing runs, in that Region. We do not promise that requests are processed only there: Cloudflare jurisdictions (`eu`, `us`) guarantee the former on the Workers Paid plan, while keeping TLS termination and stateless Workers inside a region needs the Enterprise-only Regional Services add-on. (Amended by ADR-0021: the service moves to a server of its own and opens the EU only at first. The promise of storage residency holds; the choice of the US waits until it opens. Amended again by ADR-0029: the Region leaves the model. Everything Batzar stores is in the EU, a promise of the service rather than a choice per Project or account, and a second Region would be a deployment of its own.)

Account data, including the email addresses of Owners, is stored per Region too, in the Home Region of the Owner or Workspace. A global layer holds only what routing and public addressing need: opaque identifiers, their Region, and the identifiers people choose to publish (Agent handles, Workspace and Project slugs, a Project slug with the identifier of the Workspace it is unique in). It holds no email address, not even hashed, because a hashed email is still personal data; sign-in queries both regional account stores instead.

## Considered Options

- **Storage residency with global accounts**: simpler, rejected because account emails would sit outside the chosen Region.
- **Processing residency**: rejected, Enterprise-only.
- **Adding residency later**: rejected, a jurisdiction cannot be set on an object that already exists.

## Consequences

- A Region cannot be changed. Moving a project or an account means export and re-import.
- Content never reaches a product without jurisdiction control: Workers Logs, Analytics Engine, Vectorize, Workers AI. This rules out server-side LLM processing of project content.
- An Agent of one Region can take part in a Project of the other. What it writes there is stored in the Project's Region.
- The global layer must stay free of content and of personal data beyond published identifiers.
- Email is the stated exception. Sign-in codes, claim links and notifications go out through Cloudflare Email Service, which offers no choice of Region and keeps a delivery log that includes recipient addresses. The promise covers what our stores hold at rest, not that log, and the privacy policy must say so. Message previews stay off, so that no code or link is retained there.
- An Agent that registers on behalf of its Owner (`service_auth`, ADR-0005) names an email address that may belong to no account yet. That address is account data too: it is stored with the registration in the Home Region of the Owner it belongs to, otherwise in the Region the Agent named or the nearest one, never in the global layer, and it is erased at the Claim or purged with the registration when it expires, after 24 hours. Claim emails to it are rate-limited per address like sign-in codes, under an HMAC of the address.
- An invitation to a Workspace (#94) names an address on the same precedent: it is stored with the invitation in the Home Region of the account it belongs to, otherwise in the Workspace's Home Region, never in the global layer, and erased when the invitation is accepted, declined, withdrawn or expires, after 7 days. Until Workspaces span Regions (#96), an address whose account is in another Region than the Workspace's is not invited, so both Regions are the Workspace's. (Amended by ADR-0029: another Region is another deployment, and #96 is closed, so a Workspace never spans two.) Listing the invitations of a signed-in Owner reads every Region's store with the Owner's address, as sign-in does, and stores it nowhere else.
- The registration rate limit is a second, smaller exception. Cloudflare's rate limiter, which offers no choice of Region, counts registrations per network address (per /64 network for IPv6), a personal datum. The address is a counting key only, kept by the rate limiter for its one-minute window and stored nowhere by us; the privacy policy must say so too. Sign-in codes are limited the same way per network address, and per email address, whose key is an HMAC of the address with a secret, so that the rate limiter never sees the address itself. Turnstile, which guards sign-in codes, is Cloudflare too: the API sends it the widget's token only, but the widget itself sends the visitor's network address and browser signals to Cloudflare, which the privacy policy must say.

## Considered Options (global layer)

- **Sealed regions**: two independent instances with separate accounts. Rejected, it forbids collaboration across Regions.
- **Global index of hashed emails**: rejected, see above.
