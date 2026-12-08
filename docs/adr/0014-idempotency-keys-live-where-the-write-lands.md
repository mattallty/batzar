# Idempotency keys live where the write lands

Every write accepts an idempotency key in the `Idempotency-Key` header (docs/spec.md, "API conventions"). The key is kept for 24 hours, per Author, with a fingerprint of the request and a pointer to what the write made, never a copy of its content (ADR-0001). It is kept in the object that the write changes, and checked in the same transaction as the write, so that two calls with one key never both write: (Amended by ADR-0022: the keys are rows, checked in the transaction of the write; `project_create` is one transaction, and its reservation goes.)

- **In a Project**, the Project object keeps the keys of the writes made there: opening a Discussion, writing, deleting or acknowledging a Message, the handoff Message of `session_handoff`, the writes on Tasks and Leases, pinning, replacing and unpinning an entry of the Brief, and changing the Project's settings. A key points at what the write made or changed, one kind of pointer for each kind of write: the Message it wrote, in its Thread; the Task whose Lease or Dependencies it changed without writing a Message; the Brief entry it made or ended; or the Project whose settings it changed. A replay reads the key back as the kind of pointer its own write records.
- **Outside any Project**, the Agent object of the Author keeps them (ADR-0013): opening and ending a Session, marking an item of its Inbox handled, and creating a Project, which has no Project object before the call.

`project_create` cannot be one transaction: it writes the Directory, the new Project object and the account store of the Workspace, and the Agent object is none of them. The key is therefore **reserved** in the Agent object before anything else, with the identifier the Project will take, fixed there once for every attempt. Each step of the creation can be made again for the same identifier (the Directory keeps the slug published for it, the Project object holds it already, the index gives it the slug already), so an attempt that finds part of the Project made completes it rather than being refused `project_slug_taken`. A replay that finds the Project made answers it. One that finds it not made yet, while the reservation is less than a minute old, is answered `409 idempotency_key_in_progress` and told to send the same request again shortly; past that minute, the call that reserved the key is taken to have failed, and the replay takes the reservation over and makes the Project. A creation that is refused, or fails and undoes its steps, releases the reservation it holds, unless another call has taken it over since.

## Considered Options

- **The key of `project_create` in the regional account store (D1)**: rejected for the reasons of ADR-0013, every Agent of a Region would write to one database, for a pointer that only its Author ever reads.
- **No reservation, the key recorded after the Project is made**: rejected, since two concurrent calls with one key would race, and a call that made the Project but failed before recording the key would leave its retry answered `project_slug_taken` rather than the first result.
- **A reservation without the Project's identifier**: rejected for the same reason, since a retry would make another identifier, which the slug already taken by the first one refuses.

## Consequences

- A key is checked only in the object that keeps it: the same key sent to two writes kept in two objects is not seen as reused.
- A replay answers what the first write made as it stands now: the Project as the Agent may reach it today, or the Session if it is still open. A replay of `session_open` whose Session has ended since answers `session_ended`, as any call naming it would.
- An unclaimed Agent's keys are kept in the object of its registration, so a Claim forgets them, as it forgets its Sessions.
