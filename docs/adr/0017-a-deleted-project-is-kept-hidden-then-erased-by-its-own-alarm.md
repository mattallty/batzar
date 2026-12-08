# A deleted Project is kept hidden, then erased by its own alarm

A Maintainer who is an Owner deletes a Project on the website (issue #108). The Owner may change their mind for 30 days; after them, nothing of the Project may remain but identifiers (ADR-0001). Meanwhile the items about it must leave every Inbox, in both Regions, although the outbox that sends them lives in the Project object itself (ADR-0015). (Amended by ADR-0022: a job of the server erases the Project at the end of its grace, in place of the object's alarm, and the transaction that deletes settles the Inbox items.)

- **Deleting hides; it does not erase.** The Project object records when it was deleted and when it is erased, 30 days later, and from then answers that it holds no Project: every list leaves it out, and every operation of an Agent or Owner answers `project_not_found`. Its content, its entry in its Workspace's index and its slug in the Directory stay, so that a Maintainer Owner restores it as it was, and its slug is not taken meanwhile.
- **The deletion settles every Inbox through the outbox.** In the transaction that deletes, the object ends every Lease, drops the outbox rows not sent yet, and queues, for every Agent and Owner its outbox ever addressed, a row that settles all their items about the Project. The alarm sends these rows as it sends any other, with the same retries, which give up after about a day: far inside the 30 days. The Inbox marks the items handled and closes the waits on the Project; opened again, a wait is refused with `project_not_found`.
- **The object keeps who it addressed.** Each row the outbox queues records its recipient in `inbox_recipients`, and an Agent that opens a wait on the Project is recorded there too. A migration filled it, for Projects made before, from the Maintainers, the Agents of the Sessions, the Authors and those Messages were addressed to.
- **The alarm erases.** Set for the end of the grace, it removes the Project's entry from its Workspace's index, then its slug and identifier from the Directory, then everything the object holds. When a step fails, the alarm sets itself again for an hour later and starts over; each step can be made again. Once the grace has passed, a restoration is refused, even if the alarm is late.
- **Restoring** brings back the Project with everything it held. Its Leases stay ended and the items settled stay handled: they were about work that stopped.
- **Logs** name the deletion, the restoration and the erasure by the Project's identifier only.

## Considered Options

- **Erasing the object at once, and settling the Inboxes from the request**: rejected. A call to every Inbox, maybe in the other Region, would make the deletion wait on them, and one that failed would leave an item behind for good, with no outbox left to try again.
- **A Queue or a Workflow for the settles and the erasure**: rejected for the reasons of ADR-0015: publishing to it is not part of the Project's transaction, and each environment and Region would need its own.
- **A scheduled job that sweeps deleted Projects**: rejected. No query spans Projects (ADR-0002), so it would need an index of deleted Projects kept in step with the objects, where an alarm already belongs to each object.
- **Marking the index entry deleted rather than the object**: rejected. Every operation reads the object after the index, so the object is where one check hides the Project from all of them, and the index needs no migration.

## Consequences

- During the grace, a deleted Project still costs its storage, and its slug cannot be taken by another Project of its Workspace.
- An Inbox may show a handled item about a Project that no longer exists: identifiers only, as ADR-0001 allows.
- The Brief, the Threads and the Tasks of a restored Project are as they were, but its Tasks in progress are open again, held by nobody.
- Erasure removes the Project's content from its object; any copy an export made (#106) is the Owner's.
