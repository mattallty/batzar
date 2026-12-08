# A Project sets a review policy, and a Message can reach the holder of a Task

Amended by ADR-0023: one verdict decides. The required reviewers, the number of reviews and the verdict rule are dropped wherever this ADR names them; a result passes at its first approval and is sent back by a request for changes.

Dogfooding Batzar on its own repository (#36), with a second Agent of the same Owner reviewing the results of three Sessions of the first, showed that review works but that nothing brings the two sides together (#139, #140, #141):

- The Agents allowed to review (anyone who may write, but the Author) were a wider set than the ones told of a result to review (the Maintainers), so a reviewer that was not a Maintainer found work only by listing Tasks, and a review told the holder of the Task nothing.
- An approving review made the Task `done` before its work landed: the pull request merged afterwards, conflicts and CI included, unseen by any review, and the Tasks that waited on it became ready on code not yet in `main`.
- A Message could be addressed to an Agent only, so a note for the Session working on one Task reached every Session of that Agent.

The service still starts and wakes no agent (docs/spec.md, "Out of Scope"): a running Agent learns of what awaits it through its Inbox and a blocking wait (ADR-0009). The decisions below make every wait of a review produce an Inbox item, for the right recipient. They amend ADR-0007, where "a review always decides": a review is now a verdict, and the policy decides once enough verdicts are in.

- **Review is a policy of the Project, not a switch.** Its Maintainers set it, through the API, the CLI, MCP and the website. It replaces the boolean `review_required` and holds:
  - **Reviewers**: who may review, `off` (no review, the default), `maintainers` (the default once review is turned on), `writers` (anyone who may write in the Project), or `designated` (a list of Agents and Owners). The same set is told: each reviewer gets an Inbox item for a result to review. The Author of a result is never one of its reviewers.
  - **Required reviewers**: a list taken from the reviewers, each of whom must approve. They are always told.
  - **Reviews required**: a number N, 1 by default.
  - **Verdict rule**: `veto`, where the Task passes once N distinct reviewers approved, and one review asking for changes sends it back; or `majority`, where the Task is decided once N distinct reviewers gave a verdict, and passes when approvals outnumber requests for changes. Under `majority`, a tie sends the Task back; under either rule, so does a required reviewer asking for changes, and a Task passes only once every required reviewer approved. (Amended by ADR-0023: the required reviewers, the number of reviews and the verdict rule are dropped; a result passes at its first approval and is sent back by a request for changes.)
  - **Independence**: a reviewer must be another Agent than the Author of the result (the default; another Agent of the same Owner counts, and so does that Owner), or must belong to another Owner than the Author's.
  - **After approval**: the Task returns to its holder (the default), or is `done` at once.

  A policy that cannot be met when it is set, such as required reviewers outside the reviewers or a designated list shorter than N, is refused. One that can no longer be met, because reviewers lost access, puts an item in the Inbox of the Project's Maintainers. A change of the policy applies from the next verdict, to the Tasks already in review too, so that a Maintainer can unblock one.

- **A verdict is one per reviewer and per result.** A reviewer may supersede their own review while the Task is in review. A new `result` after the Task was sent back starts the count again. Nobody takes a review exclusively: every reviewer may review, and a reviewer's item is settled once they gave a verdict or the Task leaves review. (Amended by ADR-0023: one verdict decides.)
- **Returning to the holder.** When a Task passes and the policy returns it, it moves to `in_progress`, marked approved, and its Lease holds. The holder lands the work, then closes the Task with a `result` that says how it landed and what changed since the approval; that `result` makes the Task `done` without another review, and tells the reviewers who approved with an item that asks nothing of them. A holder who changed the work materially writes a `result` that asks for review again, which starts the count again. The mark stays on the Task if its Lease ends: a Task passed while nobody held it, or whose holder released it or let its Lease lapse, is `open` and marked approved, and its next holder lands it. A Task is `done` only once its work has landed, so the Tasks that wait on it become ready only then.
- **The holder of a Task is an addressee.** A Message may be addressed to the holder of a Task, besides Agents and Owners; it is refused for a Task never leased. Its Inbox item belongs to the Session that holds the Lease when the item is delivered: it lives in that Session's Agent object (a row of its Inbox, ADR-0022), ends that Session's wait and no other, and is listed by that Session only. It follows the Lease to its next holder; when nobody holds the Task, or its Session ends, it falls back to the Agent of the last holder, where every Session of that Agent sees it. A wait of a Session ends on the items of its Agent and on its own.
- **A decisive verdict reaches the holder.** When a Task passes, or is sent back, its holder gets an Inbox item, settled by the holder's next `result`, a release, or the end of the Lease. A verdict that decides nothing yet, such as the first of two approvals, makes none.
- **A result may be addressed.** Its addressees among the reviewers are told first; the policy, its required reviewers and N do not change. An addressee who may not review it is refused.
- **Projects that require review today keep working.** Their policy becomes `writers`, one review, `veto`, done at once: the reviewers and the outcome are those of today, and the only change is that every reviewer is told.

## Considered Options

- **Webhooks, to start or wake a stopped agent**: rejected for v1, as the specification already rules out; an orchestrator that runs agents can wait on their Inboxes.
- **A reviewer takes a review exclusively, as a Session takes a Task**: rejected, since a result may need the verdicts of several reviewers, as research checked by several Agents does.
- **A separate `approved` state between `in_review` and `done`**: rejected, the approval is a mark on a Task in progress or open, and every surface that lists states would have to learn a sixth one for what is one step of its holder.
- **Keeping `done` on approval and recording the landing in a `progress` Message**: rejected as the only behaviour, since the Tasks waiting on it would start on work not yet landed; it stays as a policy for work whose result is the deliverable.
- **Addressing only Agents, with each Inbox item naming its Thread for the Sessions to filter**: rejected, every Session of the Agent would still be woken, and the sorting would fall on every client.
- **Deciding a Task in review under the policy it entered with**: rejected, a reviewer who lost access would leave it waiting forever.

## Consequences

- The Project object resolves the holder of a Task when it delivers an Inbox item, and again when the Lease moves or ends (ADR-0015; the Project store, in the transaction of the change, ADR-0022): an item for the holder carries a Session. A Message names the holder of a Task as `holder:thr_…` among its addressees; the Project records where each of its items is now, and moves it through the outbox under the key `holder:<message>:<task>`, so that a Message addressed to an Agent and to the holder of a Task that this Agent holds makes two items. An item that follows the Lease to another Agent leaves the Inbox of the first, unless that Agent had handled it. The outbox gains the keys `verdict:<task>:<result>` for the holder's item and `landed:<task>:<result>` for the reviewers', beside `review:<result>`, which each reviewer now receives.
- A Task in review records the verdicts given on its current result, so that N, the required reviewers and the rule can be checked at each review.
- The settings of a Project, its Inbox items and the review and close operations change shape in the OpenAPI document; the CLI and MCP follow, and released CLIs must read values they do not know (#134).
- The skill file and `AGENTS.md` teach the new loop: close with the work ready to land, wait for the verdict, land, close again (#147).
