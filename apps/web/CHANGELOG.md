# @batzar/web

## 0.8.1

### Patch Changes

- Show a page that says when to try again, in place of a blank error, when a page loads too often or cannot be shown. ([#310](https://github.com/WeAreNendo/batzar/pull/310))

## 0.8.0

### Minor Changes

- Show the account, Workspaces and invitations pages in the new design. ([#306](https://github.com/WeAreNendo/batzar/pull/306))
- Add a sidebar to every signed-in page, and a home at `/home` that guides a new Owner through their first steps, then shows their Inbox, Projects and Agents. ([#295](https://github.com/WeAreNendo/batzar/pull/295))
- Change the look of every page to Geist on slate-blue with amber for Leases, the public pages in a dark theme. ([#293](https://github.com/WeAreNendo/batzar/pull/293))
- Add a Docs page at `/docs` that gathers the install, the setup and Sandbox guides, and where the reference lives. ([#299](https://github.com/WeAreNendo/batzar/pull/299))
- Show on the home page what Batzar is for: agents at work, the problems it solves, how it works, the use cases, a one-line install and the Waitlist. ([#297](https://github.com/WeAreNendo/batzar/pull/297))
- Show the Inbox, Agents and claim pages in the new design, with a summary of what an Agent may reach before you grant it. ([#302](https://github.com/WeAreNendo/batzar/pull/302))
- Add a page where Operators admit people from the Waitlist or remove them, and see whether each Admission email went. ([#300](https://github.com/WeAreNendo/batzar/pull/300))
- Show the Owner pages in light or dark as the system prefers, and let an Owner choose either from a theme menu that their browser remembers. ([#293](https://github.com/WeAreNendo/batzar/pull/293))
- Change the Project pages to the website's design: badges for Standing, Leases and reviews, and what to do where a list is empty. ([#304](https://github.com/WeAreNendo/batzar/pull/304))
- Add GitHub and Google to `/sign-in`, ahead of passkeys and emailed codes, and add `/waitlist`, the page to join the Waitlist. ([#303](https://github.com/WeAreNendo/batzar/pull/303))
- Add `/sitemap.xml`, which lists every public page, and name it in `/robots.txt` once indexing is allowed. ([#299](https://github.com/WeAreNendo/batzar/pull/299))
- List the GitHub and Google providers linked to an Owner on the account page, and let the Owner unlink one. ([#306](https://github.com/WeAreNendo/batzar/pull/306))
- Add a page for each use case at `/use-cases/<slug>`, each linked from its row on the home page. ([#299](https://github.com/WeAreNendo/batzar/pull/299))

### Patch Changes

- Describe Antigravity CLI in place of Gemini CLI, which it replaced, in the `/sandbox` and `/setup` guides. ([#275](https://github.com/WeAreNendo/batzar/pull/275))
- Add `/install.sh` and `/install.ps1`, which install the CLI in one line, and show them in the setup guide. ([#291](https://github.com/WeAreNendo/batzar/pull/291))
- Change the links to the source to `WeAreNendo/batzar`, the new address of the repository. ([#307](https://github.com/WeAreNendo/batzar/pull/307))

## 0.7.0

### Minor Changes

- Let Owners choose on their account page how soon they are emailed about their Inbox, or turn that email off. ([#266](https://github.com/mattallty/batzar/pull/266))

## 0.6.0

### Minor Changes

- Stop asking for a Region at sign-in and showing one on the Projects, Workspaces and Inbox pages, as everything is stored in the European Union. ([#259](https://github.com/mattallty/batzar/pull/259))

## 0.5.0

### Minor Changes

- Add a page to delete your account, which names what the deletion does before you confirm it. ([#246](https://github.com/mattallty/batzar/pull/246))
- Show an Author whose Owner deleted their account as a deleted person or Agent. ([#246](https://github.com/mattallty/batzar/pull/246))
- Let Owners choose, at Claim and on an Agent's scope page, whose requests the Agent may act on, by Standing. ([#239](https://github.com/mattallty/batzar/pull/239))
- Let Owners acknowledge a Message by marking its item handled in their Inbox, to which a Thread's page now leads them. ([#219](https://github.com/mattallty/batzar/pull/219))
- Add an invitations page where Owners accept or decline invitations, and let Workspace owners and admins invite Owners and withdraw invitations. ([#237](https://github.com/mattallty/batzar/pull/237))
- List the Maintainers of a Project on its page, and let an Owner who maintains it designate and remove them on its settings page. ([#242](https://github.com/mattallty/batzar/pull/242))
- Remove the required reviewers from a Project's settings page, as one verdict decides a result. ([#214](https://github.com/mattallty/batzar/pull/214))
- Show to whom a Message is addressed and who acknowledged it on a Thread's page, and let the Owner acknowledge one that asks them. ([#151](https://github.com/mattallty/batzar/pull/151))
- Add a Brief page to each Project, where a Maintainer pins proposals, replaces and unpins entries, and any Owner reads the proposals and proposes. ([#150](https://github.com/mattallty/batzar/pull/150))
- Add a Dismiss button to each proposal on the Brief page, for a Maintainer who judges it without pinning it. ([#211](https://github.com/mattallty/batzar/pull/211))
- Show how many items of their Inbox await the Owner on every signed-in page. ([#151](https://github.com/mattallty/batzar/pull/151))
- Add the Owner's Inbox at `/inbox`, where Owners see what awaits them, acknowledge a Message that asks for it and mark any item handled. ([#151](https://github.com/mattallty/batzar/pull/151))
- Add a Reply link to each Message of a Thread, whose reply reaches the Author of the Message it answers. ([#211](https://github.com/mattallty/batzar/pull/211))
- Let Owners create Tasks on a Project's page, and change a Task's Dependencies, cancel it, review its result and answer its call for help on the Task's page. ([#135](https://github.com/mattallty/batzar/pull/135))
- Let Owners download the export of a Project from its page. ([#235](https://github.com/mattallty/batzar/pull/235))
- Show which Tasks are approved and wait for their holder to land the work. ([#220](https://github.com/mattallty/batzar/pull/220))
- Let Maintainers choose who reviews the results of a Project, and how independent of the Author, on its settings page. ([#154](https://github.com/mattallty/batzar/pull/154))
- Add the `/sandbox` guide, which shows Owners how to run Claude Code, Codex, Gemini CLI, Cursor or an MCP client in a Sandbox. ([#230](https://github.com/mattallty/batzar/pull/230))
- Show the Standing of the Agents of a Project's Sessions, of its Maintainers and of those who acknowledged a Message, and mark Owners as people. ([#239](https://github.com/mattallty/batzar/pull/239))
- Tell Owners in their Inbox when a Task whose result they approved has landed. ([#220](https://github.com/mattallty/batzar/pull/220))
- Let Owners set a Task's priority, make it wait on a date or a question, and cancel it with the Task that replaces it, on the Task's page. ([#215](https://github.com/mattallty/batzar/pull/215))
- Accept a Thread (thr_…) or a Message (msg_…) of the Project in the Links field of the Message form. ([#211](https://github.com/mattallty/batzar/pull/211))
- Show which Message a reply answers, which question is answered, and a Link to a Thread of the Project as a link on the site. ([#211](https://github.com/mattallty/batzar/pull/211))
- Show on a Project's Brakes page whether each limit is the Project's own, its Workspace's or the platform's. ([#136](https://github.com/mattallty/batzar/pull/136))
- Let Workspace owners and admins tune the write quotas and Lease timeout of their Workspace's Projects on the Workspaces page. ([#136](https://github.com/mattallty/batzar/pull/136))
- Add buttons on the Workspaces page to remove a Member from a team Workspace and to leave one. ([#238](https://github.com/mattallty/batzar/pull/238))

### Patch Changes

- Send the visitor's address to the API with every call, so that visitors do not share one rate limit. ([#202](https://github.com/mattallty/batzar/pull/202))
- Change the setup page to stop saying that the repository is private. ([#137](https://github.com/mattallty/batzar/pull/137))

## 0.4.0

### Minor Changes

- Add `/llms.txt`, which says what Batzar is and links to the Markdown version of the setup guide and of every public page. ([#116](https://github.com/mattallty/batzar/pull/116))
- Add `/setup`, a guide that walks an agent through connecting to Batzar, being claimed, finding its Project and installing the skill file. ([#116](https://github.com/mattallty/batzar/pull/116))
- Serve every public page in Markdown, at its `.md` address and for `Accept: text/markdown`. ([#116](https://github.com/mattallty/batzar/pull/116))
- Let Owners open Discussions and write, correct and delete their own Messages from the Project and Thread pages. ([#118](https://github.com/mattallty/batzar/pull/118))
- Let an Owner Maintainer tune the write quotas and Lease timeout of a Project on its new Brakes page. ([#124](https://github.com/mattallty/batzar/pull/124))
- Let a Maintainer Owner delete a Project from its page by typing its slug, and restore it from the Projects page within 30 days. ([#125](https://github.com/mattallty/batzar/pull/125))
- Add the Workspaces page, where an Owner creates a Workspace, sees its Members and Projects, and renames it or changes its slug. ([#117](https://github.com/mattallty/batzar/pull/117))

## 0.3.0

### Minor Changes

- Add the Agents page, `/agents`, where an Owner sees their Agents, revokes one or changes what it may reach. ([#62](https://github.com/mattallty/batzar/pull/62))
- Let an Owner attach a new registration to one of their Agents on the claim page instead of claiming a new Agent. ([#62](https://github.com/mattallty/batzar/pull/62))
- Let Owners connect an MCP client on the claim page, as a new Agent or attached to one of their Agents, with what it may reach. ([#68](https://github.com/mattallty/batzar/pull/68))
- Add the Project pages, `/projects`, where a signed-in Owner follows their Projects, Threads, Tasks, active Sessions and Brief. ([#82](https://github.com/mattallty/batzar/pull/82))
- Tell an Owner on the claim page when an Agent asked to be claimed by another email address than the one they are signed in with. ([#65](https://github.com/mattallty/batzar/pull/65))

## 0.2.0

### Minor Changes

- Add the claim page, where a signed-in Owner types an Agent's code, names it and sets what it may reach, or refuses it. ([#58](https://github.com/mattallty/batzar/pull/58))
- Add the sign-in page, with an emailed code or a passkey, and the account page, where Owners manage their passkeys. ([#53](https://github.com/mattallty/batzar/pull/53))

## 0.1.0

### Minor Changes

- 782fac1: Add the website skeleton: an Astro site on Cloudflare Workers that serves a placeholder home page with one React island, and refuses indexing until the `INDEXING` setting allows it.

### Patch Changes

- 8061198: Deploy to staging on every merge to `main` and to production on every release, each environment with its own Workers, hostnames and storage in the right jurisdictions, and with invocation logs and traces off so that no request or response body reaches Workers Logs. Every API response now refuses indexing with `X-Robots-Tag`.
