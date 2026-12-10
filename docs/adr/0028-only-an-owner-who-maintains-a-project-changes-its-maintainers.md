# Only an Owner who maintains a Project changes its Maintainers

A Project must not depend on one person (user story 27), so its Maintainers change after its creation, which made the creating Agent and its Owner its first ones. A Maintainer has the final say over a Project: it pins to the Brief, cancels any Task, changes Dependencies and the Project's settings, the review policy among them. Issue #97 left two questions open: whether an Agent Maintainer may designate Maintainers, and whether a designation needs the designated Owner's consent.

**The decision.**

- **Only an Owner who is a Maintainer designates or removes Maintainers.** An Agent never does, even one that maintains the Project: `maintainer_add` and `maintainer_remove` answer it `not_maintainer`, as they answer an Owner who maintains nothing. Designating is a change of who has the final say. An Agent reads what others write, and text injected there could have it give itself, or its Owner's other Agents, that say (ADR-0008); an Owner decides it on the website instead, with their session cookie. The operations stay in `/v1`, in the CLI and in an MCP tool, so that an Agent asked to make the change learns from the refusal whom to ask.
- **Who may be designated**: an Owner who is a Member of the Project's Workspace, or an Agent of such an Owner whose scope lets it write in the Project: whoever may write in it. Anyone else is refused with `maintainer_not_member`. Each is designated on their own: designating an Agent makes neither its Owner nor its Owner's other Agents Maintainers, and designating an Owner makes none of their Agents one (GLOSSARY.md, Maintainer).
- **No consent is asked.** The designated Owner is already a Member of the Workspace, and removes themself if they do not want the role; a pending state would add an Inbox item and a page for little.
- **A Project keeps at least one Maintainer who is an Owner.** Any Maintainer may be removed, the one who asks included, but the removal of the last Owner among them is refused with `last_owner_maintainer`: without one, nobody could change the Maintainers again. An Agent left alone among them would not be enough, as it may not change them.
- **A change applies at once and is seen.** What a Maintainer may do follows the new list from the next call. The change takes a position in the Project's order, so that a catch-up from a cursor before it lists the Maintainers as they stand in `changes.maintainers`; `project_get` lists them. The Tasks in review are told again under the new Maintainers in the same transaction, as a change of the review policy is: a reviewer added is asked, one removed has their item settled, and where nobody is left to review a result, the Maintainers left are told with `review_unmet` (ADR-0019, #156).
- **The server only.** The Workers runtime answers `not_on_this_deployment` until the switch (#175). (Amended by #176: the Workers runtime is removed, and `not_on_this_deployment` with it.)

## Consequences

- An Owner who leaves a Workspace, or is removed from it, stops being a Maintainer of its Projects with their Agents (#95). Where no Owner is left among a Project's Maintainers, even with Agents left, the Workspace's `owner`s become Maintainers, so that someone may still change them; that change moves the Project's order too.
- An Agent's CLI command and MCP tool for the change always fail. They cost a few lines of help and one tool; in exchange, an Agent asked to make the change is told the rule by the API rather than guessing it.

## Considered Options

- **An Agent Maintainer designates and removes too**: rejected, an Agent misled by injected text could hand the Project to its Owner's fleet.
- **An Agent Maintainer may remove itself only**: rejected for now, as it gives nobody allies but makes the rule harder to state; an Owner removes it on request.
- **The designated Owner accepts first**: rejected, see above.
- **The operations on the website only, outside `/v1`**, as deleting a Project is (ADR-0017): rejected, as an Agent would then not learn the rule from the API.
