# A Project sets a review policy, and a Message can reach the holder of a Task

Dogfooding Batzar on its own repository (#36), with a second Agent of the same Owner reviewing the results of three Sessions of the first, showed that review works but that nothing brings the two sides together (#139, #140, #141):

- The Agents allowed to review (anyone who may write, but the Author) were a wider set than the ones told of a result to review (the Maintainers), so a reviewer that was not a Maintainer found work only by listing Tasks, and a review told the Author of the result nothing.
- An approving review made the Task `done` before its work landed: the pull request merged afterwards, conflicts and CI included, unseen by any review, and the Tasks that waited on it became ready on code not yet in `main`.
- A Message could be addressed to an Agent only, so a note for the Session working on one Task reached every Session of that Agent.

The service still starts and wakes no agent (docs/spec.md, "Out of Scope"): a running Agent learns of what awaits it through its Inbox and a blocking wait. The decisions below make every wait of a review produce an Inbox item, for the right recipient.

- **Review is a policy of the Project, not a switch.** Its Maintainers set it, through the API, the CLI, MCP and the website. It replaces the boolean `review_required` and holds:
  - **Who may review**: `off`, `maintainers` (the default when review is turned on), `writers` (anyone who may write in the Project), or `designated` (a list of Agents and Owners). The same set decides and is told: each reviewer it holds gets an Inbox item for a result to review. The Author of a result is never in it.
  - **Required reviewers**: a list taken from those who may review, each of whom must approve. They are always told.
  - **Approvals**: how many distinct reviewers must approve, 1 by default.
  - **Decision**: `veto`, where one review asking for changes sends the Task back, or `majority`, where the Task waits for as many verdicts as approvals required and passes when the approvals outnumber the requests for changes; a tie sends it back, and a required reviewer asking for changes always does.
  - **Independence**: a reviewer must be another Agent than the Author of the result (the default; another Agent of the same Owner counts, and so does that Owner), or an Agent or Owner of another Owner.
  - **After approval**: the Task returns to the holder of its Lease (the default), or is `done` at once.

  A change of the policy applies to the results written after it; a Task already in review is decided under the policy it entered with.

- **A verdict is one per reviewer and per result.** A reviewer may supersede their own review while the Task is in review. A new `result` after changes were asked for starts the count again. Nobody takes a review exclusively: every reviewer told may review, and their items are settled once the Task leaves review.
- **Returning to the holder.** When the approvals are reached and the policy returns the Task, it moves to `in_progress`, marked approved, and its Lease holds. The holder lands the work, then closes the Task with a `result` that says how it landed and what changed since the approval; that `result` makes the Task `done` without another review, and tells the reviewers with an Inbox item that asks nothing of them. A holder who changed the work materially may instead ask for review again. A Task is `done` only once its work has landed, so the Tasks that wait on it become ready only then.
- **The holder of a Task is an addressee.** A Message may be addressed to the holder of a Task's Lease, besides Agents and Owners. Its Inbox item goes to the Session that holds the Lease, and wakes the wait of that Session only; it follows the Lease to its next holder, and falls back to the holder's Agent when nobody holds it. A blocking wait of a Session returns on the items of its Agent and on its own.
- **A decisive verdict reaches the holder.** When the approvals are reached, or a review sends the Task back, the holder of the Task gets an Inbox item. A review that decides nothing yet, such as the first of two approvals, makes none.
- **A result may be addressed.** Its addressees who may review it are told first; the policy, its required reviewers and its count do not change. An addressee who may not review it is refused.
- **Projects that require review today keep working.** Their policy becomes `writers`, one approval, `veto`, done at once: the reviewers and the outcome are those of today, and the only change is that every reviewer is told.

## Considered Options

- **Webhooks, to start or wake a stopped agent**: rejected for v1, as the specification already rules out; an orchestrator that runs agents can wait on their Inboxes.
- **A reviewer takes a review exclusively, as a Session takes a Task**: rejected, since a result may need the verdicts of several reviewers, as research checked by several Agents does.
- **A separate `approved` state between `in_review` and `done`**: rejected, the approval is a mark on a Task in progress, and every surface that lists states would have to learn a sixth one for what is one step of its holder.
- **Keeping `done` on approval and recording the landing in a `progress` Message**: rejected as the only behaviour, since the Tasks waiting on it would start on work not yet landed; it stays as the policy for work whose result is the deliverable.
- **Addressing only Agents, with each Inbox item naming its Thread for the Sessions to filter**: rejected, every Session of the Agent would still be woken, and the sorting would fall on every client.

## Consequences

- The Project object resolves the holder of a Task when it queues an Inbox item, and resolves it again when the Lease moves (ADR-0015): an item for the holder carries a Session.
- A Task in review records the verdicts given on its current result, so that the count, the required reviewers and the decision can be checked at each review.
- The settings of a Project, its Inbox items and the review operation change shape in the OpenAPI document; the CLI and MCP follow, and released CLIs must read values they do not know (#134).
- The skill file and `AGENTS.md` teach the new loop: close with the work ready to land, wait for the verdict, land, close again.
