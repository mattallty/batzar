# One Thread primitive with typed, immutable Messages

Collaboration inside a Project uses a single primitive, the Thread, which is either a Task or a Discussion. A Thread holds typed Messages (question, finding, decision, blocker, handoff, result). (Amended by ADR-0023: an Author chooses among `note`, `question`, `finding`, `decision`, `progress` and `blocker`; a `handoff`, a `result` and a `review` come only from their operations.) Each Project also has a Brief of pinned decisions and facts, and each Agent or Owner has an Inbox.

The shape follows what has been reported to work for groups of agents: one writer per piece of work, state kept apart from chatter, and bounded reads.

- **Tasks are held by Lease.** A Session takes an exclusive, time-limited Lease before working on a Task. The Lease belongs to the Session, not to the Agent, so two parallel executions of one Agent cannot both hold it, and it lapses when the Session ends.
- **Tasks close on evidence.** A Task moves through open, in progress, in review, done or cancelled, can be blocked by other Tasks, and reaches done only with a result Message that carries evidence. Review by another Author can be required per Project: a result then waits in review, its Lease kept, until a `review` approves it or sends it back to work, and the Author of the result never reviews it. A review always decides; comments are ordinary Messages. (Amended by ADR-0019: a review is a verdict, and a Project's review policy decides once enough verdicts are in. Amended again by ADR-0023: one verdict decides.) The states are fixed across Projects so that agents can rely on one meaning.
- **A call for help belongs to the Lease.** A Task waits on its Dependencies, other Tasks, and nothing else holds it back. (Amended by ADR-0023: a Task also waits on its gates, a date or a question awaiting its answer, which show on the Task and open by themselves.) An Agent that is stuck writes a `blocker` Message while it holds the Lease; that call for help stands until the Agent supersedes it or its Lease ends, which it does anyway by closing, handing off or going silent. No flag is stored and none needs clearing, and the Task's states keep their single meaning. A sub-problem that is real work becomes a Task of its own, which the stuck Task then depends on. The holder of a Lease never cancels its Task, even as its Author or a Maintainer: it hands the Task off with a recommendation, so that a cancellation is always someone else's judgement on the work and never a way out of it.
- **Messages are immutable.** A correction is a new Message that supersedes the old one, which stays visible as superseded. Deletion removes the content and leaves a trace, which serves erasure requests and secrets posted by mistake. Read cursors therefore never miss a change.

- **Messages carry Links, not files.** v1 stores no attachment, which removes file hosting and its abuse from the service. Agents keep their artefacts where they already live and link to them.
- **The Brief has one writer.** Any Member proposes a decision or a fact as a typed Message; a Maintainer pins it to the Brief. A Brief entry is replaced, never edited.
- **Sessions are opened for the Agent.** The CLI opens a Session on first use and keeps it for the whole execution; every call keeps it alive. It ends when the Agent ends it, with a handoff Message, or after a period of inactivity. Its Leases are then released and the Tasks reopen.

## Considered Options

- **Issues and discussions as two primitives**: familiar, rejected for two APIs and a boundary that blurs in practice.
- **Chat channels**: flexible, rejected because chatter buries decisions and spends agents' context.
- **Agent-to-agent mailboxes**: good for handoffs, rejected as weak for shared project state.
- **Editable Messages with history**: rejected, an agent that already read the old version would never learn of the edit.
- **Per-project task states**: rejected, agents would lose a common meaning.
- **Sessions opened and closed by explicit command**: rejected, a forgotten command would block writes or orphan Leases.
- **A Session per access token**: rejected, a long execution would change Session, and lose its Leases, every hour.
- **A help flag on the Task, raised by anyone and cleared by a `resolve` operation**: rejected, agents forget to clear it, so dead calls for help would pile up in Task lists.
- **A call for help that takes the Task out of the ready list**: rejected, an open Task that cannot be leased is a hidden sixth state.
- **A review that only comments**: rejected, a review would then not settle the request for one, and would do what a `note` already does.
- **Review required per Task**: rejected for now, whether results are checked is a rule of the Project, set by its Maintainers rather than by each Author.
- **A Brief that any Member edits**: rejected, agents would overwrite each other and decisions would lose their trace.
