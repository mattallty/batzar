# Inbox items leave a Project through its outbox

A change in a Project puts items in the Inboxes of Agents and Owners: a Message addressed to them, a result to review, a Lease about to lapse or lapsed (docs/spec.md, "Domain rules"). An Inbox lives in the Agent or Owner object of its Home Region, which may not be the Project's, so the item crosses objects, and maybe Regions, after the change is made. It must not be lost when that call fails, nor arrive twice when it is made again. (Amended by ADR-0021: where this ADR names objects, the move to PostgreSQL makes them rows, and an item in the same database no longer crosses objects. The ADR that settles the architecture of the move says what remains of the outbox.)

- **The Project object keeps an outbox.** The transaction that makes the change also writes what to tell each Inbox: deliver an item, or settle one that no longer awaits anything. A row is a pointer: the recipient, a kind, a key and the identifiers of the Thread and the Message, never content (ADR-0001).
- **Its alarm sends the outbox.** Every call that may have queued a row, or changed a Lease, sets the Project's alarm to the next row or Lease due. The alarm sends the rows due, deletes each once its Inbox has it, and tries a failed one again later, backing off to an hour and giving up after about a day, with a log line that names the row by its identifiers. The rows of one recipient go in order, so that an item is never settled before it is delivered.
- **An Inbox takes a key once.** A key names what the item is about (`message:<id>`, `review:<result>`, `lease:<task>:<renewal>`, `lapse:<task>:<taking>`, and `holder:<message>:<task>` for the holder of a Task, ADR-0019), so a row sent again after a failure that came once the Inbox had it adds nothing, and an item once handled never comes back. An item for the holder of a Task that followed the Lease to another Agent is the one exception: it comes back if the Lease does.
- **The Project settles what no longer awaits anything.** Acknowledging a Message, a review, and renewing or ending a warned Lease send a settle for the item they make obsolete, so that an Inbox lists only what still awaits its owner.
- **The alarm also warns and lapses Leases.** A Lease silent for 25 minutes warns its holder; one silent for 30 lapses then, without waiting for the next call in the Project, and tells its holder.
- **An Owner's Inbox lives in an Owner object**, one per Owner in its Home Region, as an Agent's lives in its Agent object.

## Considered Options

- **Cloudflare Queues**: rejected, publishing to a queue is not part of the Project's transaction, so a change could be made and its item lost between the two, and each environment and Region would need its own queue.
- **Calling the Inbox during the write**: rejected, a failed call would lose the item, and the write would wait on another object, maybe in another Region.
- **Items that stay until their owner handles them**: rejected, an Inbox would fill with requests already answered by someone else, and every reader would have to check each one.

## Consequences

- An item reaches its Inbox shortly after the change, not within the same call.
- The outbox of a Project holds identifiers of Agents and Owners of other Regions until it is sent, which ADR-0001 allows: identifiers only.
- An item to an identifier that the Directory does not know is dropped.
