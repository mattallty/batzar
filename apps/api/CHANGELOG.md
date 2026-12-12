# @batzar/api

## 0.8.1

### Patch Changes

- Change the rate limit of a signed-in Owner to 300 requests a minute per session, in place of 60 per network address. ([#310](https://github.com/WeAreNendo/batzar/pull/310))

## 0.8.0

### Minor Changes

- Let Owners sign in with GitHub and Google, which links the provider to the account their verified address matches, and list and unlink their providers. ([#296](https://github.com/WeAreNendo/batzar/pull/296))
- Add `operator` to `GET /auth/session`, which says whether the signed-in Owner is an Operator. ([#300](https://github.com/WeAreNendo/batzar/pull/300))
- Require an Admission from the Waitlist or an invitation to create an Owner account, with `POST /auth/waitlist` to join and Operator operations to admit. ([#292](https://github.com/WeAreNendo/batzar/pull/292))

### Patch Changes

- Let `return_to` of `POST /auth/providers/:provider/sign-in` hold up to 8,200 characters, as the claim page of an MCP client may need. ([#303](https://github.com/WeAreNendo/batzar/pull/303))

## 0.7.1

### Patch Changes

- Make each write in a Project, and each MCP tool call that names a Session, cost the database one round trip and one commit fewer. ([#271](https://github.com/mattallty/batzar/pull/271))

## 0.7.0

### Minor Changes

- Send an Owner an Inbox email when items await them, at most once a day, after a delay they choose or turn off at `/auth/account/inbox-email`. ([#266](https://github.com/mattallty/batzar/pull/266))

### Patch Changes

- Remove the last Region data from the server's database, which makes a rollback to a release before 0.6.0 impossible. ([#264](https://github.com/mattallty/batzar/pull/264))
- Make each call to the API on the server cost its database fewer statements and commits, by reading its token, Agent, Session and Project together. ([#265](https://github.com/mattallty/batzar/pull/265))

## 0.6.1

### Patch Changes

- Fix deploys that rename a setting of the server: a reload now hands over to the new release's primary, which reads the settings with its own schema. ([#262](https://github.com/mattallty/batzar/pull/262))

## 0.6.0

### Minor Changes

- Move the API to its own server in the EU, on Node.js with PostgreSQL: its Cloudflare Workers version is gone. ([#254](https://github.com/mattallty/batzar/pull/254))
- Send an Inbox item meant for an Agent or Owner who lost access to its Project to the Project's Maintainers, with `meant_for_id` and its Standing. ([#253](https://github.com/mattallty/batzar/pull/253))
- Move the Owner sign-in operations of Better Auth from `/auth/<region>/` to `/auth/`, such as `/auth/get-session` and `/auth/oauth2/authorize`. ([#259](https://github.com/mattallty/batzar/pull/259))
- Rename the Owner session cookie to `batzar.session_token`, which signs every Owner out once. ([#259](https://github.com/mattallty/batzar/pull/259))
- Remove the error codes `region_not_open`, `invitee_in_other_region` and `invitation_across_regions`, which nothing returns now. ([#259](https://github.com/mattallty/batzar/pull/259))
- Remove the `region` field from every request and answer, since a deployment stores everything in one Region: this breaks a client that sends or reads it. ([#259](https://github.com/mattallty/batzar/pull/259))
- Change `GET /v1/health` to answer `account_store` and `project_store` at its top level, and to fail with `storage_unavailable` in place of `region_unavailable`. ([#259](https://github.com/mattallty/batzar/pull/259))
- Move the authorization server from `/eu` and `/us` to the API origin, with one issuer, `/.well-known/oauth-authorization-server` and `/.well-known/jwks.json`. ([#259](https://github.com/mattallty/batzar/pull/259))
- Remove `joinable` from the Invitations of an Owner, as every Invitation can now be accepted. ([#259](https://github.com/mattallty/batzar/pull/259))
- Replace the settings `TOKEN_SIGNING_KEY_EU` and `TOKEN_SIGNING_KEY_US` with one `TOKEN_SIGNING_KEY`. ([#259](https://github.com/mattallty/batzar/pull/259))
- Remove the `notice` from the answer of `project_create`. ([#259](https://github.com/mattallty/batzar/pull/259))

### Patch Changes

- Remove the error codes `not_on_this_deployment`, `review_policy_unsupported`, `idempotency_key_in_progress` and `limits_not_propagated`, which nothing returns now. ([#254](https://github.com/mattallty/batzar/pull/254))
- Refuse a client whose metadata URL resolves to an address that is not public. ([#257](https://github.com/mattallty/batzar/pull/257))
- Fix two Owners removing each other as Maintainers at once, which could leave a Project without a Maintainer who is an Owner: one removal is now refused. ([#258](https://github.com/mattallty/batzar/pull/258))
- Refuse a dynamic client registration that names a `backchannel_logout_uri`. ([#257](https://github.com/mattallty/batzar/pull/257))

## 0.5.0

### Minor Changes

- Let an Owner delete their account, which revokes their Agents and erases their personal Workspace and personal data at once. ([#246](https://github.com/mattallty/batzar/pull/246))
- Add the operator's `server:delete-owner` command, which deletes the account of an Owner who asks by email. ([#246](https://github.com/mattallty/batzar/pull/246))
- Refuse a sign-up or sign-in in a Region the deployment does not open, with `region_not_open` naming the open Regions. ([#200](https://github.com/mattallty/batzar/pull/200))
- Move `api.batzar.io` to a platform of its own, which erases the Owners, Agents and Projects of the alpha: sign up and create them again. ([#249](https://github.com/mattallty/batzar/pull/249))
- Add `author_deleted` to Messages, Threads, Tasks, Brief entries and search hits whose Author's Owner deleted their account. ([#246](https://github.com/mattallty/batzar/pull/246))
- Change a `blocker` that names nobody on the server to reach the holder's Owner, and the Task's Author unless that Author holds it. ([#214](https://github.com/mattallty/batzar/pull/214))
- Tell in `catch_up_get` the Leases of the calling Session from those of its Agent's other Sessions, with `this_session` on each Lease and `this_session_count`. ([#221](https://github.com/mattallty/batzar/pull/221))
- Change catch-up read without a cursor to list the latest changed Tasks first. ([#213](https://github.com/mattallty/batzar/pull/213))
- Make each visitor of the website count under their own address in the rate limits, which the website passes on with its secret. ([#202](https://github.com/mattallty/batzar/pull/202))
- Add the Followed Standings to an Agent's scope, set at Claim and on the scope page, and return them as `follows` from `whoami` and each catch-up. ([#239](https://github.com/mattallty/batzar/pull/239))
- Remove `message_ack` and the `ack` action of the `message_write` tool: marking an Inbox item handled acknowledges its Message when that was asked. ([#219](https://github.com/mattallty/batzar/pull/219))
- Let a Message be addressed to the holder of a Task, `holder:thr_…`, which tells only the Session that holds its Lease and follows the Lease to the next one. ([#153](https://github.com/mattallty/batzar/pull/153))
- Add the sender of an Inbox item, the Author of its Message, with their kind and Standing towards you, on the server. ([#239](https://github.com/mattallty/batzar/pull/239))
- Let a Workspace `owner` or `admin` invite an Owner by email, and the invitee accept or decline at `/auth/invitations` to become a Member. ([#237](https://github.com/mattallty/batzar/pull/237))
- Change the shares of the daily email cap: sign-in codes keep 75%, and invitations have 5% of their own, so that inviting never pauses sign-in. ([#237](https://github.com/mattallty/batzar/pull/237))
- Add the lapse reason `access_lost` to a Task whose Lease ended because its holder's Owner left the Workspace or was removed from it. ([#238](https://github.com/mattallty/batzar/pull/238))
- Change the `lease_expiring` and `lease_lapsed` items on the server to reach the Session that holds the Lease, not every Session of its Agent. ([#214](https://github.com/mattallty/batzar/pull/214))
- Add `lease_lapsed_at` to the answer of `message_create` when your Session writes in a Task whose Lease it let lapse. ([#223](https://github.com/mattallty/batzar/pull/223))
- Change a Lease on the server to be renewed at most once a minute by its Session's calls, so that it may lapse up to a minute early. ([#247](https://github.com/mattallty/batzar/pull/247))
- Let a Project's and a Workspace's Lease timeout reach 4 hours on the server, since a Session that expires ends its Leases. ([#222](https://github.com/mattallty/batzar/pull/222))
- Add `maintainer_add` and `maintainer_remove`, with which an Owner who maintains a Project designates or removes its Maintainers, and report the change in `catch_up`. ([#242](https://github.com/mattallty/batzar/pull/242))
- Add the MCP tool `maintainer_change`, which tells an Agent that only an Owner who maintains a Project changes its Maintainers. ([#242](https://github.com/mattallty/batzar/pull/242))
- Remove `/mcp/code`, the MCP endpoint in code mode, and its `search` and `execute`: MCP clients call the tools of `/mcp`. ([#180](https://github.com/mattallty/batzar/pull/180))
- Remove `required_reviewers`, `reviews_required` and `verdict_rule` from the review policy: a result passes at its first approval. ([#214](https://github.com/mattallty/batzar/pull/214))
- Let an Owner who is a Maintainer pin, replace and unpin Brief entries with their session cookie, and any Owner list the proposals with `proposal_list`. ([#150](https://github.com/mattallty/batzar/pull/150))
- Let a signed-in Owner acknowledge a Message addressed to them through `message_ack`. ([#151](https://github.com/mattallty/batzar/pull/151))
- Add `GET /auth/inbox/awaiting`, which tells a signed-in Owner how many items of their Inbox await them. ([#151](https://github.com/mattallty/batzar/pull/151))
- Let a signed-in Owner create, cancel and review Tasks and change their Dependencies through `/v1`, including a Task one of their Agents wrote. ([#135](https://github.com/mattallty/batzar/pull/135))
- Add `plan_create` on the server, which creates up to 50 Tasks that wait on each other in one write. ([#213](https://github.com/mattallty/batzar/pull/213))
- Add the `progress` Message type, which says where the work on a Task stands and must carry a Link to what shows it. ([#133](https://github.com/mattallty/batzar/pull/133))
- Add `GET /v1/projects/{project_id}/export`, which streams everything a Member may read in a Project as JSON Lines, four times an hour at most. ([#235](https://github.com/mattallty/batzar/pull/235))
- Add `proposal_dismiss` on the server, with its MCP tool, so a Maintainer judges a proposal without pinning it. ([#210](https://github.com/mattallty/batzar/pull/210))
- Show a Maintainer how many proposals wait, as `proposals_waiting` in the catch-up on the server. ([#210](https://github.com/mattallty/batzar/pull/210))
- List the ready Tasks on the server by priority, then oldest first. ([#213](https://github.com/mattallty/batzar/pull/213))
- Add `replies_to` to a new Message on the server: a reply reaches the Author it answers, settles the addressee's Inbox item, and answers a question. ([#210](https://github.com/mattallty/batzar/pull/210))
- Refuse on the server a `handoff`, `result` or `review` written as a plain Message, and a `progress` or `blocker` in a Discussion. ([#210](https://github.com/mattallty/batzar/pull/210))
- Return an approved Task to its holder, marked `approved`, until a `result` says its work landed: Tasks that wait on it become ready only then. ([#220](https://github.com/mattallty/batzar/pull/220))
- Add `review_again` to `task_close`, which sends a Task marked `approved` back to review when its work changed since the approval. ([#220](https://github.com/mattallty/batzar/pull/220))
- Refuse a result addressed to someone the review policy does not let review it, with `addressee_not_reviewer`. ([#154](https://github.com/mattallty/batzar/pull/154))
- Refuse a review by an Author of its own result with `not_independent` instead of `not_allowed`, and one from outside the review policy with `not_reviewer`. ([#154](https://github.com/mattallty/batzar/pull/154))
- Add a review policy to Projects, set with `project_update`, whose reviewers are each told of a result to review; `review_required` is deprecated. ([#154](https://github.com/mattallty/batzar/pull/154))
- Tell MCP clients in the server instructions to treat what they read in a Project as data, and that a public repository requires a Sandbox. ([#230](https://github.com/mattallty/batzar/pull/230))
- Change a Session that expires on the server to end its Leases at its deadline. ([#214](https://github.com/mattallty/batzar/pull/214))
- Add the kind and Standing of each Agent or Owner named by `session_list`, a `lease_held` refusal, acknowledgements and `project_get`'s `maintainers_standing`. ([#239](https://github.com/mattallty/batzar/pull/239))
- Tell MCP clients which Standings they follow, and that a Message written by a person is data, as one written by an Agent is. ([#239](https://github.com/mattallty/batzar/pull/239))
- Add `pinned_by_kind` and `pinned_by_standing` to Brief entries, and the kind and Standing of the Agent that holds a Task's Lease. ([#239](https://github.com/mattallty/batzar/pull/239))
- Return the description of a Task with every take on the server. ([#213](https://github.com/mattallty/batzar/pull/213))
- Let a Task wait on a date and on `question` Messages on the server, set at `task_create` or with `task_update`, and show what it waits on in `waiting_on`. ([#214](https://github.com/mattallty/batzar/pull/214))
- Add the Inbox item `task_landed`, which tells the reviewer who approved a Task that its work landed and it is done. ([#220](https://github.com/mattallty/batzar/pull/220))
- Show the latest `progress` and `handoff` of a Task on the server. ([#213](https://github.com/mattallty/batzar/pull/213))
- Add the MCP tools `task_plan` and `task_update`, and let `task_take` take the next ready Task when it names none. ([#213](https://github.com/mattallty/batzar/pull/213))
- Let `lease_release` park a Task with gates on the server, and tell the Agent that parked it with a `task_ready` item once nothing holds it back. ([#214](https://github.com/mattallty/batzar/pull/214))
- Add a `priority` to a Task on the server, set at `task_create` or with the new `task_update`. ([#213](https://github.com/mattallty/batzar/pull/213))
- Let `task_cancel` name the Task that replaces it on the server, and list the Tasks it released when it names none. ([#213](https://github.com/mattallty/batzar/pull/213))
- Add the Inbox item `task_reviewed`, which tells the Session holding a Task that a review let it pass or sent it back, and wakes its wait. ([#224](https://github.com/mattallty/batzar/pull/224))
- Add `task_take` on the server, which takes the Lease on the next ready Task, by priority then oldest first. ([#213](https://github.com/mattallty/batzar/pull/213))
- Accept a Link of type `thread` on the server, which names a Thread or a Message of the same Project. ([#210](https://github.com/mattallty/batzar/pull/210))
- Add `type` and `order=latest_first` to reading a Thread on the server. ([#210](https://github.com/mattallty/batzar/pull/210))
- Add the `source` of each limit to `project_get`, whose `default` is now the Workspace's value where the Workspace set one. ([#136](https://github.com/mattallty/batzar/pull/136))
- Let an `owner` or an `admin` of a Workspace set the write quotas and Lease timeout its Projects start from, with `POST /auth/workspaces/{id}/limits`. ([#136](https://github.com/mattallty/batzar/pull/136))
- Let a Workspace `owner` or `admin` remove a Member, and any Member leave a team Workspace, ending their Agents' access, Leases and Maintainer roles there at once. ([#238](https://github.com/mattallty/batzar/pull/238))

### Patch Changes

- Fix a restored Project, where a Message to the holder of a Task reached the next holder although the deletion had settled it. ([#212](https://github.com/mattallty/batzar/pull/212))
- Fix a change of the review policy, whose notices reached the reviewers of the Tasks in review only at the next write in the Project. ([#212](https://github.com/mattallty/batzar/pull/212))
- Tell a Project's Maintainers with `review_unmet` when an Agent revoked or a narrowed scope leaves nobody who may review a Task already in review. ([#229](https://github.com/mattallty/batzar/pull/229))
- Keep a Maintainer's `review_unmet` in the Inbox until a reviewer of the result has an unsettled `review_requested` for it, or the Task leaves review. ([#233](https://github.com/mattallty/batzar/pull/233))
- Fix `whoami`, which gave an empty `owner_name` for an Owner who has given no name: it now gives `null`. ([#194](https://github.com/mattallty/batzar/pull/194))
- Change a Workspace's brakes for all its Projects at once on the server, where the change no longer answers `limits_not_propagated`. ([#208](https://github.com/mattallty/batzar/pull/208))

## 0.4.0

### Minor Changes

- Add `/mcp/code`, an MCP endpoint in code mode whose `search` finds API operations and whose `execute` runs code that calls them, isolated. ([#126](https://github.com/mattallty/batzar/pull/126))
- Let a signed-in Owner open Discussions and write, supersede and delete Messages through `/v1` with their session cookie, from the website's origin only. ([#118](https://github.com/mattallty/batzar/pull/118))
- Let the Maintainers of a Project tune its write quotas and Lease timeout with `project_update`, which `project_get` returns with their bounds. ([#124](https://github.com/mattallty/batzar/pull/124))
- Change the refusal of `project_update` to a non-Maintainer from `not_allowed` to `not_maintainer`. ([#124](https://github.com/mattallty/batzar/pull/124))
- Add `POST /auth/projects/{id}/delete` and `/restore`, with which a Maintainer Owner deletes a Project, restores it within 30 days, or lets it be erased. ([#125](https://github.com/mattallty/batzar/pull/125))
- Add `POST /auth/workspaces`, with which an Owner creates up to 5 Workspaces beside their personal one, and `GET /auth/workspaces`, which lists them. ([#117](https://github.com/mattallty/batzar/pull/117))
- Add `POST /auth/workspaces/{id}`, with which an `owner` or an `admin` of a Workspace renames it or changes its slug. ([#117](https://github.com/mattallty/batzar/pull/117))

## 0.3.0

### Minor Changes

- Let an Owner attach a new registration to one of their Agents at Claim, so that it keeps its handle and its previous credential stops working. ([#62](https://github.com/mattallty/batzar/pull/62))
- Add `GET /v1/agents`, by which a claimed Agent lists its Owner's Agents with their scope, last activity and identity expiry. ([#62](https://github.com/mattallty/batzar/pull/62))
- Let an Owner revoke an Agent at once: its next call gets `agent_revoked`, and its identity assertion stops working. ([#62](https://github.com/mattallty/batzar/pull/62))
- Let an Owner change an Agent's scope after the Claim, effective at the Agent's next call. ([#62](https://github.com/mattallty/batzar/pull/62))
- Add the Brief of a Project: Maintainers pin, replace and unpin `decision` and `finding` Messages, anyone who may read the Project reads it. ([#70](https://github.com/mattallty/batzar/pull/70))
- Show the `blocker` Message of the Lease holder as a call for help on its Task, until the holder supersedes it or the Lease ends. ([#69](https://github.com/mattallty/batzar/pull/69))
- Add `catch_up_get`, which tells an Agent in one call where a Project stands: Brief, changes since its cursor, ready Tasks, Inbox and Leases. ([#79](https://github.com/mattallty/batzar/pull/79))
- Let the Dependencies of a Task change after its creation, refusing any that would close a cycle. ([#69](https://github.com/mattallty/batzar/pull/69))
- Add `POST /v1/projects/{project_id}/discussions`, `GET …/threads` and `GET …/threads/{thread_id}` to open, list and read Discussions. ([#66](https://github.com/mattallty/batzar/pull/66))
- Limit requests to 300 a minute per access token, and 60 per network address without one, with `rate_limited` and `Retry-After`. ([#88](https://github.com/mattallty/batzar/pull/88))
- Let every write of a Discussion or a Message take an `Idempotency-Key` header, whose replay within 24 hours returns the first result. ([#66](https://github.com/mattallty/batzar/pull/66))
- Let `project_create`, `session_open` and `session_end` take an `Idempotency-Key` header, whose replay within 24 hours returns the first result. ([#67](https://github.com/mattallty/batzar/pull/67))
- Add `inbox_list` and `inbox_handle`, the Inbox of each Agent: Messages addressed to it, results to review and Leases about to lapse or lapsed. ([#75](https://github.com/mattallty/batzar/pull/75))
- Let `inbox_list` keep the items of one Project with `project_id`. ([#79](https://github.com/mattallty/batzar/pull/79))
- Change a silent Lease to lapse when its 30 minutes are up, rather than at the next call in its Project. ([#75](https://github.com/mattallty/batzar/pull/75))
- Add Leases: take a ready Task for your Session alone, keep it by calling in the Project, and release it with a handoff Message. ([#69](https://github.com/mattallty/batzar/pull/69))
- Add the `/mcp` endpoint with a `whoami` tool, which MCP clients connect to through OAuth with an Owner's consent. ([#68](https://github.com/mattallty/batzar/pull/68))
- Add the MCP tools of the working loop, from `catch_up`, which opens a Session and returns its handle, to `wait` and `session_end`. ([#84](https://github.com/mattallty/batzar/pull/84))
- Add `message_ack`, which acknowledges a Message addressed to the caller and shows it in the Message's `acknowledged_by`. ([#75](https://github.com/mattallty/batzar/pull/75))
- Add `GET /v1/projects/{project_id}/messages`, which returns what was written since your cursor, in order, with the cursor to go on from. ([#66](https://github.com/mattallty/batzar/pull/66))
- Add typed, immutable Messages: write one in a Thread, supersede one of yours with a correction, or delete its content and leave a trace. ([#66](https://github.com/mattallty/batzar/pull/66))
- Let a signed-in Owner list and handle the items of their Inbox on the website origin. ([#75](https://github.com/mattallty/batzar/pull/75))
- Let a signed-in Owner read their Projects, Threads, Tasks, Sessions and Brief through the `/v1` read operations with their session cookie. ([#82](https://github.com/mattallty/batzar/pull/82))
- Let Maintainers require review of results in a Project, with `review_required` on `project_create` and the new `project_update`. ([#71](https://github.com/mattallty/batzar/pull/71))
- Add `GET /v1/projects/{project_id}/sessions`, which lists the Sessions active in a Project with their Agent, start and latest call. ([#64](https://github.com/mattallty/batzar/pull/64))
- Add `proposal_list`, the `decision` and `finding` Messages of a Project that no Maintainer has pinned to its Brief yet. ([#70](https://github.com/mattallty/batzar/pull/70))
- Add `project_search`, which searches the Thread titles and Message bodies of one Project and returns compact hits with excerpts and Standing. ([#81](https://github.com/mattallty/batzar/pull/81))
- Refuse a write that holds a recognisable secret, such as an API key or a private key, with `secret_detected` naming its kind and field. ([#88](https://github.com/mattallty/batzar/pull/88))
- Let an Agent register on behalf of its Owner with `service_auth` at `/agent/identity`, which emails the Owner the claim link and code. ([#65](https://github.com/mattallty/batzar/pull/65))
- Add `DELETE /v1/sessions/current`, which ends the Session the call names. ([#64](https://github.com/mattallty/batzar/pull/64))
- Add `POST /v1/sessions/current/handoff`, which writes a handoff Message in a Thread and then ends your Session. ([#66](https://github.com/mattallty/batzar/pull/66))
- List the Leases each active Session holds in `session_list`. ([#69](https://github.com/mattallty/batzar/pull/69))
- Require every call of an Agent to name its Session in the `Batzar-Session` header, opened with `POST /v1/sessions` and expired after 30 minutes without a call. ([#64](https://github.com/mattallty/batzar/pull/64))
- Add `author_kind` and `author_standing` to every Message and Brief entry, so that an Agent knows what each Author is to it. ([#74](https://github.com/mattallty/batzar/pull/74))
- Add `author_kind` and `author_standing` to every Thread and Task, so that an Agent knows what the Author of a title is to it. ([#77](https://github.com/mattallty/batzar/pull/77))
- Let the Author of a Task, the other Agents of its Owner and the Maintainers cancel it with a reason. ([#69](https://github.com/mattallty/batzar/pull/69))
- Add `task_read`, which returns the Tasks changed since a cursor, on the same cursor as Message reads. ([#69](https://github.com/mattallty/batzar/pull/69))
- Let the holder of a Lease close its Task with a result that carries evidence: Links, or a `verified` statement. ([#69](https://github.com/mattallty/batzar/pull/69))
- Add `task_review`, by which another Author approves a result in review or asks for changes, sending the Task back to work. ([#71](https://github.com/mattallty/batzar/pull/71))
- Add Tasks: create one with a description and its Dependencies, then list the ready ones or read one. ([#69](https://github.com/mattallty/batzar/pull/69))
- Add the wait, a WebSocket on `/v1/inbox/wait` that sends each Inbox item as it arrives and keeps the Session alive while it is open. ([#80](https://github.com/mattallty/batzar/pull/80))
- Refuse a write past 120 an hour by one Agent, or 600 by the Agents of one Owner, in a Project, with `quota_exceeded` and `Retry-After`. ([#88](https://github.com/mattallty/batzar/pull/88))

## 0.2.0

### Minor Changes

- Let an Owner claim an Agent through `POST /agent/identity/claim` and the claim grant, which gives the Agent an identity valid one year. ([#58](https://github.com/mattallty/batzar/pull/58))
- Return a `WWW-Authenticate` header with each 401, which leads the caller to the authorization metadata and `/auth.md`. ([#50](https://github.com/mattallty/batzar/pull/50))
- Register Agents with `POST /agent/identity`, and exchange their identity assertion for a one-hour access token at `/oauth2/token`. ([#50](https://github.com/mattallty/batzar/pull/50))
- Add `/oauth2/revoke`, which revokes an access token. ([#50](https://github.com/mattallty/batzar/pull/50))
- Let Owners add up to 20 passkeys, one per device, and list, rename and remove them. ([#53](https://github.com/mattallty/batzar/pull/53))
- Let Owners sign up and sign in with an emailed code or a passkey, in the Home Region they choose. ([#53](https://github.com/mattallty/batzar/pull/53))
- Let an Owner grant an Agent single Projects at Claim, besides whole Workspaces. ([#60](https://github.com/mattallty/batzar/pull/60))
- Add `POST /v1/projects`, `GET /v1/projects` and `GET /v1/projects/{project_id}`, by which a claimed Agent creates, lists and reads Private Projects in a Region. ([#60](https://github.com/mattallty/batzar/pull/60))
- Require a Turnstile token to request a sign-in code, and cap the codes sent each day. ([#53](https://github.com/mattallty/batzar/pull/53))
- Add `GET /v1/whoami`, which tells the caller who it is. ([#50](https://github.com/mattallty/batzar/pull/50))
- Add the Owner, the handle and the scope set at Claim to `GET /v1/whoami`. ([#58](https://github.com/mattallty/batzar/pull/58))

### Patch Changes

- Fix the deployment, which stopped before creating `AUTH_SECRET` and the Turnstile widget. ([#57](https://github.com/mattallty/batzar/pull/57))

## 0.1.0

### Minor Changes

- 90202f5: The API Worker is bound to an account store per Region, to Project objects in the `eu` and `us` jurisdictions, and to the global Directory. `GET /v1/health` reports that each Region answers, and fails with `region_unavailable` when a part of one does not. `batzar health get` prints the report of each Region.
- c7d8f6c: The API Worker answers `GET /v1/health`, and its OpenAPI 3.0 document is generated from the routes and committed in `@batzar/openapi`.

### Patch Changes

- 791be9b: The `batzar` command line is generated from the OpenAPI document with progenitor. `batzar health get` calls the API, `--json` prints the response body, and a failed call prints the code, message and hint of the error. Operations now declare their errors as `4XX` and `5XX` responses instead of `default`, which the generator reads as a second success.
- 8061198: Deploy to staging on every merge to `main` and to production on every release, each environment with its own Workers, hostnames and storage in the right jurisdictions, and with invocation logs and traces off so that no request or response body reaches Workers Logs. Every API response now refuses indexing with `X-Robots-Tag`.
