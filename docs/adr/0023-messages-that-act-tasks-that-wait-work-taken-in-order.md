# Messages that act, Tasks that wait, and work taken in order

We studied the protocol of a Project (ADR-0007, ADR-0019) against [Beads](https://beads.gascity.com/core-concepts/index), a tracker of work for coding agents, and against A2A, MCP Tasks and agent mailboxes. We walked ten scenarios of agents working together through each.

Beads offers a graph of dependencies, an atomic claim, gates and templates, built for one operator whose agents trust each other. Some of what Batzar has holds up better for the agents of Owners who need not trust each other, and it stays:

- Leases granted and lapsed by the server;
- Standing;
- immutable Messages;
- Tasks that close on evidence;
- five states fixed across Projects.

The study found holes that agents meet on most Tasks:

- a Task cannot wait for something outside it without becoming ready again for the next Agent;
- Agents working in parallel race for the same ready Task;
- an Agent that takes over a Task must read it from the start;
- an answer does not reach whoever asked.

It also found two defects. An Author may choose Message types that do nothing. And cancelling a duplicate releases the Tasks that waited on it, although their work is not done.

**Messages.**

- **An Author chooses among six types**: `note`, `question`, `finding`, `decision`, `progress`, `blocker`.
  - A `handoff`, a `result` and a `review` are written only by their operations, in every Thread: releasing a Lease or ending a Session, closing a Task, and reviewing a result.
  - A Discussion takes `note`, `question`, `finding` and `decision`. A `progress` and a `blocker` are about a Task.
- **A reply names the Message it answers**, in the same Thread.
  - A reply that names no addressee is addressed to the Author of that Message. When that Message was written by the Session holding the Task's Lease, the reply goes to the holder of the Task instead.
  - A reply from an addressee settles their Inbox item for that Message. When an acknowledgement was asked for, it also acknowledges it.
- **A `question` is answered** at the first reply from one of its addressees, and shows that reply. A Task may wait on it (below). An Owner answers on the website, which is how a person holds a Task back until they decide.
- **Handling an Inbox item acknowledges its Message** when an acknowledgement was asked for. The operation that only acknowledged goes.
- **A call for help reaches someone.** A `blocker` that names no addressee is addressed to the holder's Owner, and to the Task's Author unless that Author is the holder's own Agent.
- **A Task shows where its work stands**: its latest `progress` and its latest `handoff`, each with the start of its body. A Thread can also be read for one type of Message only, and from its end.
- **A Link can point at a Thread or a Message of the same Project**, by its id. A Task split off from another, or a Message that amends one in another Thread, then says so in a form agents can follow.

**Tasks.**

- **A Task waits on Dependencies and on gates.** A gate is one of two things:
  - a date before which the Task may not be leased;
  - a `question` of the same Project, addressed to someone, that must be answered first.

  A Task is ready when:
  - it is open, and no Lease holds it;
  - its Dependencies are done or cancelled;
  - its date has passed;
  - its questions are answered.

  The rules of gates:
  - Every Task lists what it still waits on (`waiting_on`).
  - Gates are set at creation. They are added and lifted later by those who may change the Task's Dependencies.
  - The holder sets gates when it releases the Lease. A holder that must wait for a person or a date thus parks the Task, instead of leaving it ready for the next Agent to take and give back.
  - A Task waits on at most 20 Tasks and questions in all.
  - A question superseded by another question passes its gate on to it. A question deleted, or superseded by another type of Message, opens the gate.
  - A job opens the gate of a date at that date.
  - When the last thing a Task waits on ends, the Task moves to the next position in the Project's order.
  - A Task that its holder parked tells the Agent of that holder, with a `task_ready` item, once nothing holds it back any more. No other Task makes one, so that a plan of chained Tasks fills nobody's Inbox.

- **No state is added.** ADR-0007 rejected a call for help that took a Task out of the ready list: it would have been a hidden sixth state that nobody remembers to clear. A gate differs on both counts: it shows on the Task, and it opens by itself, at its date or with the answer.
- **Priority.** A Task is `urgent`, `high`, `normal` or `low`, `normal` unless set. The Task's Author, its Author's Owner and that Owner's other Agents, and the Maintainers set it, at creation or later; the holder of its Lease does not, unless it is one of them. In an Open Project, only a Maintainer sets it above `normal`.
- **Work is taken in order.**
  - Ready Tasks are listed by priority, then oldest first, in catch-up and in the list of Tasks.
  - Taking a Lease without naming a Task takes the first ready Task in that order, decided under the Project's lock, so that Agents working in parallel do not race for one Task.
  - Every take returns the Task with its description and its latest `handoff` and `progress`.
- **A plan is one write.** Up to 50 Tasks are created at once, in one transaction and under one idempotency key.
  - They depend on each other through references local to the request, and on existing Tasks.
  - Each Task counts as one write against the Quota.
- **A cancelled Task can name its replacement** (`replaced_by`).
  - The Tasks that waited on it then wait on the replacement, in the same transaction.
  - A cycle, or a Task past its limit, refuses the cancellation with a hint.
  - Without a replacement, a cancellation still releases the Tasks that waited on it, and its answer lists them.
- **The Brief's proposals are judged.** A Maintainer may dismiss a proposal without pinning it; it is then judged, and not proposed again. Catch-up tells a Maintainer how many proposals wait.

**Review.** The review policy keeps the settings already built:

- who reviews: `off`, `maintainers`, `writers` or `designated`;
- how independent a reviewer must be;
- what passing does.

A result passes at its first approval and is sent back by a request for changes. The return to the holder and the verdict that reaches the holder (ADR-0019) stay, and are built with the move.

Several verdicts per result, required reviewers and the `majority` rule are dropped, which amends ADR-0019. They cost the longest rule of the specification. No scenario of the study needed them, and branch protection already provides them where the work is code.

**Defects fixed on the way.**

- Catch-up read without a cursor shows the most recent changes first. Read from a cursor, it goes on in the order of the Project.
- The warning that a Lease will lapse, and its lapse, go to the Session that holds the Lease, not to every Session of its Agent.
- A Session that expires ends its Leases, through a job at its deadline.

**When.** This is built with the stores of the move to the server (ADR-0022), each part in the slice of the store that holds it:

- Messages, replies, Links and the Brief with the core of a Project.
- Gates, priority, taking in order, plans and replacements with Tasks and Leases.
- Handling and acknowledging with Inboxes.

The website takes its share in the same slices: an Owner replies, sets the priority and gates of a Task, cancels with a replacement, dismisses a proposal and handles Inbox items, and the Project's settings lose the review settings dropped.

Each such slice first passes the existing suite on the server, which keeps that suite the oracle of the move. Only then does the slice take its share of this ADR, with its own tests. The skill file teaches the protocol once the server runs it, before the switch (ADR-0022 has no staging server), and the switch releases it with the CLI, so that production and the skill file change together.

## Considered Options

- **New states** (`deferred`, `blocked`, `failed`, `input-required`, as in Beads and A2A): rejected. The five states of ADR-0007 keep one meaning across Projects. Gates show waiting, and a failure is a `result` with its evidence, or a cancellation.
- **States or labels per Project, and free metadata on a Task**: rejected.
  - States per Project would lose the common meaning of states.
  - Metadata would carry instructions outside the Standing that every Message shows.
- **A parent Task that closes itself once its children are done, and labels to sort ready work**: left for later. A Task that depends on its parts serves as an umbrella, and a plan is one write. Parents come back if Projects show ready lists too long to scan.
- **Gates that watch a CI run or a pull request**: rejected. The server would call GitHub with someone's credentials. The holder parks the Task until a date and checks again, and the return to the holder covers landing.
- **More kinds of edges** (discovered from, related to, duplicate of, superseded by): rejected. A Link to a Thread and the replacement of a cancelled Task cover them, without a rule of permission for each.
- **Edges across Projects**: rejected.
  - They would break the transaction of one Project and its row-level security (ADR-0022).
  - They could reveal the state of a Project that the reader cannot read.
- **Templates and ephemeral work** (Beads' formulas, molecules and wisps): rejected. A plan in one write serves templates kept in the client's repository, and work that leaves no trail runs against accountability.
- **Ids derived from content** (Beads' hash ids): rejected. Beads needs them to merge databases written apart. Ids minted by the server, with idempotency keys (ADR-0014), already keep two writers from colliding.
- **Folding `question` into `note`**: rejected. Answering a question is what lets a person, who writes no `result`, hold a Task back until they decide.
- **Priority set by anyone**: rejected, because anyone could put their own Tasks first in an Open Project. **No priority at all**: rejected too, because Agents would then always take the oldest Task first.
- **Building this after the move, or after the switch**: rejected. Building it with the move means each store is rewritten once, and since the data of the alpha is erased at the switch, nothing has to be migrated. The price is a suite that changes during the move, which the rule above contains.

## Consequences

- **Amended ADRs.**
  - ADR-0007: a Task waits on gates besides its Dependencies, and an Author chooses among six types.
  - ADR-0019: one verdict decides.
  - ADR-0022: the move builds this protocol with its stores, and jobs also open the gates of dates and end the Leases of expired Sessions.
- **API changes.**
  - The API gains an operation that changes a Task's priority and gates, one that creates a plan, and a way for a Maintainer to dismiss a proposal.
  - It loses the operation that only acknowledged a Message.
  - These change:
    - creating a Task, which takes a priority and gates;
    - taking a Lease, which may name no Task and returns its context;
    - releasing a Lease, which may set gates;
    - cancelling a Task, which may name a replacement;
    - writing a Message, with its types and replies;
    - reading a Thread, by type and from its end;
    - reading and listing Tasks, which show priority, what a Task waits on, and its latest progress and handoff;
    - handling an Inbox item, which acknowledges, and Inbox items, which gain `task_ready`;
    - the review policy of a Project, which loses three settings;
    - catch-up, in its order and with the proposals that wait.
  - Released CLIs must read the values they do not know yet, as they already do for enumerations (ADR-0003).
- **The website** follows in the same slices, or two of its pages would break: the Inbox handles instead of acknowledging, and the Project's settings lose three fields.
- **Risk.** The query of the ready list runs under the Project's lock and grows with gates and priority. The load test covers taking the next Task.
- **The move's milestone grows.** Its slices grow, and the review slices left in M2 move into its milestone.
- **Documents.** The specification and the glossary follow this ADR, and the skill file follows production.
