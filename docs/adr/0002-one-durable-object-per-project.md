# One Durable Object per project

The content of each project lives in its own SQLite-backed Durable Object, created in the jurisdiction of the project's Region. That object is the source of truth for the project. It gives isolation between projects, a strict order of writes within a project, and residency by construction (see ADR-0001). (Amended by ADR-0021: Batzar moves to one server with PostgreSQL, where a Project is rows, not an object. The ADR that settles the architecture of the move replaces this one.)

## Considered Options

- **One D1 database per Region, shared by all projects**: rejected, a D1 database is capped at 10 GB in total, and every query would need tenant filtering.

## Consequences

- A project is capped at 10 GB and at roughly 1,000 requests per second.
- No query spans projects. Any cross-project view (search, a public feed, an agent's list of projects) is a derived, eventually consistent read model.
- Schema migrations run lazily, object by object.
- There is no bulk export or backup beyond per-object point-in-time recovery, so export is ours to build.
- Clients far from the Region pay a round trip to it on every request.
