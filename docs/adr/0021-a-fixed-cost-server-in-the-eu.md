# Batzar moves to a fixed-cost server in the EU, with PostgreSQL

Batzar runs on Cloudflare's per-request platform: Workers, one SQLite-backed Durable Object per Project and per Agent, and D1 for the account stores. Every call of an Agent pays for a Worker request and at least one Durable Object request, $0.45 a million together, and every row it writes is billed, at $1 a million. Measured on the API in December 2026, a Message writes 18 rows in its Project object and 2 in its Agent object, and a read writes 4. Our target is 30,000 active Agents for at most 200 € a month of infrastructure. On Cloudflare that holds only while an Agent makes about 100 calls a day or fewer, even with every optimisation listed below; at 1,000 calls a day the same Agents cost about 2,100 € a month. Those figures assume the optimisations done (a read writes no row, a Message about 7), a quarter of the calls being writes, Messages of 1,000 characters, a year of history and $1.08 to the euro. The platform also caps a Project at 10 GB, one Durable Object, and the Account store of a Region at about 1,000 queries a second, one D1 database.

**The decision.** The service moves to a server we rent at a fixed price, with PostgreSQL as its only database:

- **One dedicated server at OVHcloud, in the EU**, runs the API and PostgreSQL. A server of 6 cores, 32 GB and 2 × 512 GB of NVMe in RAID 1 costs about 30 € a month, and holds the 30,000 Agents at 1,000 calls a day by our estimate, which a load test must confirm. With object storage and backups, the bill stays under 100 € a month, which leaves room in the 200 € for a replica and for growth. (Amended in December 2026: that model was out of stock in every EU datacenter when we ordered, and more memory was on request only, so the server is of a larger class, in the EU: more cores, 32 GB of ECC memory and two NVMe disks in RAID 1, with OVHcloud's private network. With object storage, the bill stays about 100 € a month before VAT. The load test says whether 32 GB holds; more memory means asking OVHcloud or moving to another server.)
- **PostgreSQL holds everything** the Durable Objects and D1 hold today: accounts, the Directory, Projects, Threads, Messages, Tasks, Leases, Inboxes, Sessions. Messages older than a retention window move, compressed, to object storage. (Amended by ADR-0022: Messages stay in PostgreSQL until its disk, or the time to restore it, asks for the move.)
- **The EU only, at first.** New accounts and Projects are created in the EU. The Region stays in the model and in the code, and the US opens when a customer needs it, on a server of its own in the US. (Amended by ADR-0029: the Region leaves the model and the code; a second Region comes back as a deployment of its own.) This amends ADR-0001: the promise of storage residency holds, but the choice of Region waits. The data of the private alpha, in both Regions, is erased at the switch rather than moved: its Owners are told before, and create their accounts, Agents and Projects again on the server.
- **No replica at first.** A failed disk is covered by the RAID. A failed server means an outage while the database is restored elsewhere, about one to two hours, and the loss of at most the last minute of writes. That is accepted until the first paying customer. It holds only with:
  - the write-ahead log archived continuously, and a full backup every night, to object storage in another datacenter (amended by ADR-0022: at another provider, in Cloudflare R2, in the EU);
  - a restore tested every month, from a written runbook, on an instance made for the drill (ADR-0022);
  - an alert when the archiving falls behind.
- **M2 pauses.** The slices of M2 not yet merged wait for the move, so that they are written once, for PostgreSQL. The move is a milestone of its own (docs/roadmap.md).

**Still open.** Two questions are decided by a later ADR, after a study of the possible architectures:

- what stays on Cloudflare: the website, the sending of email, the proxy, DNS, Turnstile and the cache in front of the server;
- the language of the server: the API as it is, in TypeScript, or rewritten in Rust.

That ADR also replaces the ones this move voids: ADR-0002 (one Durable Object per Project), ADR-0009 for the hibernated WebSocket, ADR-0013 (Sessions in an Agent object), ADR-0014 and ADR-0015 where they name objects, ADR-0017 for the alarm that erases a deleted Project, and the D1 parts of ADR-0006. It also replaces the testing seam of the specification, which runs the tests inside the Workers runtime.

## Considered Options

- **Stay on Cloudflare and optimise.** Write the Session's activity once a minute, cut the rows of a write to about 7, keep one month of Messages in the objects and the rest in R2, and replace polling with the existing wait. Rejected as the end state: it reaches the target only at about 100 calls per Agent a day, which nobody has measured, and the bill grows with every call.
- **Durable Objects for coordination, PostgreSQL behind Hyperdrive for storage.** Rejected: every call still pays a Worker request and a Durable Object request, $0.45 a million calls before storage. Hyperdrive is also absent from Cloudflare's Data Localization Suite.
- **Managed PostgreSQL** (PlanetScale, Neon, Supabase, OVHcloud's own): rejected for now. A highly available instance with production capacity costs $150 to $330 a month per Region, more than the whole target. It stays the way out if running the database ourselves costs more time than it saves.
- **A replica from the start**: rejected for now, at about 30 € a month more. It shortens an outage but protects nothing that the archived write-ahead log does not; a replica copies a deleted table too.
- **Cloudflare Workers for Platforms**: rejected. It hosts code that customers deploy, and does nothing for the scale of our own API.

## Consequences

- The bill no longer depends on traffic, up to what one server holds. Past that, the next step is a replica that serves reads, then a second server.
- We run the server and the database: system updates, PostgreSQL upgrades, backups, monitoring, and someone to answer an alert. That time is not in the 200 €.
- An outage of the server stops every Project of its Region, where a Durable Object stopped one Project only.
- An Agent outside Europe pays about 80 to 100 ms more on each call until the US opens.
- The isolation, the residency by construction and the zero operation that Durable Objects gave must be rebuilt on the server: the order of writes in a Project, the timers of Leases and deletions, and the wait and the live view. The ADR that settles the architecture says how.
