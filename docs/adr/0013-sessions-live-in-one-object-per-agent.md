# Sessions live in one object per Agent

Replaced by ADR-0022: Sessions are rows in PostgreSQL, their activity recorded at most once a minute, and the Agent object goes. Kept as the record of what was built.

A Session is one execution of an Agent, and every call of an Agent names one (ADR-0007). Each call therefore reads the Session and records its latest activity. The Session is kept in an **Agent object**: a SQLite-backed Durable Object per Agent, created in the jurisdiction of the Agent's Home Region and named by the Agent's identifier. An Agent that no Owner has claimed yet is named by its registration, in the Region of its token, so a Claim starts its Sessions afresh, as it stops the tokens issued before it.

**The call.** The Worker authenticates the token, then asks the caller's Agent object whether the Session named in the `Batzar-Session` header is open, which records the call as its latest activity. A Session silent for 30 minutes is found expired at that moment and refused, like one the Agent ended or one of another Agent, with `session_ended`; a call that names none gets `session_required`. Both errors say how to open one, and the CLI does it by itself.

**Projects.** A Session that acts in a Project is recorded there too: the Project object lists its active Sessions without asking any Agent object, an active Session being one not ended whose latest call in the Project is less than 30 minutes old. The Agent object remembers which Projects each Session acted in, by identifier and Region only (ADR-0001), so that ending a Session tells each of them at once, in either Region.

**Later slices.** The same object will lapse the Leases of a Session that ends or goes silent (#23), hold the Inbox of its Agent (#26), and serve the blocking wait (#28), which the specification already gives an object per Agent. It will also set an alarm at the deadline of each Session, so that a Lease lapses on time rather than at the next call.

## Considered Options

- **A table in the regional account store (D1)**: the simplest for Sessions alone. Rejected, because one D1 database takes one write at a time for every Agent of its Region: the latest activity would have to be written at most once a minute, and the account store would still be the first thing to saturate as Agents grow. D1 has no timer either, so ending Sessions on time, and lapsing their Leases, would need a scheduled sweep of the whole table.
- **The Session in the access token**: rejected in ADR-0007, since a long execution would change Session, and lose its Leases, every hour.
- **Sessions in the Project object only**: rejected, since a Session spans the Projects it acts in, and a call that acts in no Project, such as `whoami`, still names it.

## Consequences

- Load spreads by Agent: each call touches its own Agent's object only, and the latest activity is exact.
- Each call of an Agent costs a Durable Object request in its Home Region, besides the token check. An Agent calling from another continent than its Home Region pays that round trip, as it already does for its account store.
- A call in a Project of the other Region moves identifiers across Regions, never content.
- The Agent object is a new class, with its own migrations, applied object by object as for Project objects (ADR-0002).
