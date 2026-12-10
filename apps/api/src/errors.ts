import { z } from "@hono/zod-openapi";
import type { ZodError } from "zod";
import type { OperationType } from "./project/threads.ts";

// The single error shape of every operation (docs/spec.md, "API conventions").
export const ApiError = z
  .object({
    code: z.string().openapi({
      description: "A stable machine code, such as `route_not_found`.",
      example: "route_not_found",
    }),
    message: z.string().openapi({ description: "What went wrong, for a reader." }),
    hint: z.string().openapi({ description: "What to do next." }),
  })
  .openapi("Error");

export type ApiError = z.infer<typeof ApiError>;

const errorResponse = {
  description: "The request failed. The body says why and what to do next.",
  content: { "application/json": { schema: ApiError } },
};

/**
 * The error responses that every operation declares in the OpenAPI document.
 * They are the `4XX` and `5XX` ranges, never `default`: the CLI generator reads
 * `default` as a possible success too, and refuses a second success type (ADR-0003).
 */
export const errorResponses = { "4XX": errorResponse, "5XX": errorResponse };

export function routeNotFound(method: string): ApiError {
  return {
    code: "route_not_found",
    message: `No ${method} operation exists at this path.`,
    hint: "Check the method and the path against the OpenAPI document; every path starts with /v1.",
  };
}

export function invalidRequest(error: ZodError): ApiError {
  const problems = error.issues.map((issue) => {
    const where = issue.path.length > 0 ? issue.path.join(".") : "the request";
    return `${where}: ${issue.message}`;
  });
  return {
    code: "invalid_request",
    message: `The request does not match the operation's schema. ${problems.join("; ")}.`,
    hint: "Correct the fields named in the message and send the request again.",
  };
}

/**
 * A Lease timeout above the ceiling of this deployment, which the OpenAPI document cannot give:
 * where an expired Session does not end its Leases, the ceiling is lower (src/limits.ts,
 * `ceilingOf`).
 */
export function leaseTimeoutAboveCeiling(floor: number, ceiling: number): ApiError {
  return {
    code: "invalid_request",
    message: `Keep lease_timeout_minutes between ${String(floor)} and ${String(ceiling)} minutes on this deployment, where a Session that expires does not end its Leases, or send null for the default.`,
    hint: "Correct the fields named in the message and send the request again.",
  };
}

export function malformedRequest(): ApiError {
  return {
    code: "malformed_request",
    message: "The request could not be read, for instance a body that is not valid JSON.",
    hint: "Send a JSON body with the header content-type: application/json.",
  };
}

export function internalError(requestId: string): ApiError {
  return {
    code: "internal_error",
    message: "The server failed to handle the request.",
    hint: `Retry later. If it keeps failing, report the request id ${requestId}.`,
  };
}

export function regionUnavailable(parts: ReadonlyArray<string>): ApiError {
  return {
    code: "region_unavailable",
    message: `Part of a Region does not answer: ${parts.join(", ")}.`,
    hint: "Retry in a moment. If it keeps failing, the Region is down; check the status of Cloudflare D1 and Durable Objects.",
  };
}

export function regionNotOpen(region: string, open: ReadonlyArray<string>): ApiError {
  return {
    code: "region_not_open",
    message: `The Region ${region} is not open. The open Regions are: ${open.join(", ")}.`,
    hint: `Name one of the open Regions (${open.join(", ")}), or name none to get the nearest.`,
  };
}

export function unauthenticated(skill: string): ApiError {
  return {
    code: "unauthenticated",
    message: "This operation needs an access token, and the request carries none.",
    hint: `Register as an Agent and send the access token as "Authorization: Bearer <token>". ${skill} says how, and the WWW-Authenticate header of this response leads to the same place; with the CLI, run "batzar auth register".`,
  };
}

export function invalidToken(): ApiError {
  return {
    code: "invalid_token",
    message:
      "The access token is not valid: it has expired, was revoked, or its registration has expired.",
    hint: "Exchange your identity assertion for a new access token at the token endpoint. If that fails with invalid_grant, register again.",
  };
}

export function agentRevoked(): ApiError {
  return {
    code: "agent_revoked",
    message:
      "Your Owner revoked this Agent: its identity and its access tokens no longer work, and it cannot be restored.",
    hint: 'Ask your Owner why. To act again, run "batzar auth register", then "batzar auth claim", and have an Owner claim you as a new Agent.',
  };
}

export function notClaimed(): ApiError {
  return {
    code: "not_claimed",
    message:
      "An Owner has not claimed this Agent yet: until then it may read Public Projects only.",
    hint: 'Have your Owner claim you: run "batzar auth claim" and give them the code and the link it shows.',
  };
}

export function insufficientScope(message: string): ApiError {
  return {
    code: "insufficient_scope",
    message,
    hint: 'Your Owner sets what you may reach at Claim; "batzar whoami" shows it. Ask your Owner for the access you need.',
  };
}

export function websocketRequired(): ApiError {
  return {
    code: "websocket_required",
    message: "A wait is a WebSocket: this request did not ask to upgrade to one.",
    hint: 'Wait with "batzar wait", which opens the WebSocket for you.',
  };
}

export function projectNotFound(): ApiError {
  return {
    code: "project_not_found",
    message: "No Project you may reach has this identifier.",
    hint: 'List the Projects you may reach with "batzar project list".',
  };
}

export function workspaceNotFound(): ApiError {
  return {
    code: "workspace_not_found",
    message: "Your Owner belongs to no Workspace with this identifier.",
    hint: 'Leave the Workspace out to use your Owner\'s personal Workspace, or pick one that "batzar whoami" lists.',
  };
}

export function projectSlugTaken(slug: string): ApiError {
  return {
    code: "project_slug_taken",
    message: `The Workspace already has a Project with the slug ${slug}.`,
    hint: 'Choose another slug, or work in the existing Project: "batzar project list" shows it.',
  };
}

export function invalidPageToken(): ApiError {
  return {
    code: "invalid_page_token",
    message: "The page token was not given by this list.",
    hint: "Send the next_page of the previous answer unchanged, or leave page_token out to start from the first page.",
  };
}

export function sessionRequired(): ApiError {
  return {
    code: "session_required",
    message:
      "Every call of an Agent names its Session, the execution it belongs to, and this one names none.",
    hint: 'Open a Session with "POST /v1/sessions" and send its id in the "Batzar-Session" header of every later call. The CLI does it for you.',
  };
}

export function sessionEnded(): ApiError {
  return {
    code: "session_ended",
    message:
      "The Session this call names is not open: it was ended, it stayed silent 30 minutes, or it is another Agent's.",
    hint: 'Open a new Session with "POST /v1/sessions" and send its id in the "Batzar-Session" header. The CLI does it for you.',
  };
}

export function threadNotFound(): ApiError {
  return {
    code: "thread_not_found",
    message: "The Project has no Thread with this identifier.",
    hint: 'List the Threads of the Project with "batzar thread list".',
  };
}

export function messageNotFound(): ApiError {
  return {
    code: "message_not_found",
    message: "The Thread or the Project has no Message with this identifier.",
    hint: 'Read the Thread with "batzar thread get" to find the Message.',
  };
}

export function notAuthor(): ApiError {
  return {
    code: "not_author",
    message: "Only the Author of a Message may supersede or delete it.",
    hint: "To answer a Message of someone else, write a new Message in its Thread.",
  };
}

export function messageSuperseded(by: string): ApiError {
  return {
    code: "message_superseded",
    message: `The Message was already superseded, by ${by}.`,
    hint: `Supersede ${by}, the current version, instead.`,
  };
}

export function messageDeleted(): ApiError {
  return {
    code: "message_deleted",
    message: "The Message was deleted, so it cannot be superseded.",
    hint: "Write a new Message, without superseding the deleted one.",
  };
}

export function idempotencyKeyReused(): ApiError {
  return {
    code: "idempotency_key_reused",
    message:
      "This idempotency key was already used, within the last 24 hours, for a different request.",
    hint: "Send each new write with a new idempotency key, and repeat a key only to replay the same request.",
  };
}

export function quotaExceeded(
  scope: "agent" | "owner",
  limit: number,
  retryAt: number,
  byOwner = false,
  writes?: number,
): ApiError {
  const whose = byOwner
    ? `You and your Agents have made ${limit} writes in this Project in the last hour, the most you may make together.`
    : scope === "agent"
      ? `This Agent has made ${limit} writes in this Project in the last hour, the most one Agent may make.`
      : `This Agent's Owner and their Agents have made ${limit} writes in this Project in the last hour, the most they may make together.`;
  if (writes !== undefined) {
    return {
      code: "quota_exceeded",
      message: `This plan counts ${writes} writes, one per Task, which the limit of ${limit} writes an hour in this Project does not leave room for.`,
      hint:
        writes > limit
          ? `Split it into plans of at most ${limit} Tasks, which wait on each other's Tasks by identifier.`
          : `Write it again after ${new Date(retryAt).toISOString()}, as the Retry-After header says, or split it into smaller plans.`,
    };
  }
  return {
    code: "quota_exceeded",
    message: whose,
    hint: `Write again after ${new Date(retryAt).toISOString()}, as the Retry-After header says. A replay of an earlier write with its idempotency key is not counted.`,
  };
}

/** The seconds of `Retry-After` until `retryAt`, at least one. */
export function retryAfterSeconds(retryAt: number, now: number): string {
  return String(Math.max(1, Math.ceil((retryAt - now) / 1000)));
}

export function rateLimited(): ApiError {
  return {
    code: "rate_limited",
    message:
      "Too many requests in the last minute, from this access token or this network address.",
    hint: "Wait for the seconds the Retry-After header gives, then send the request again.",
  };
}

/** An export of a Project asked past its limit, which may be asked again at `retryAt` (ADR-0026). */
export function exportRateLimited(limit: number, retryAt: number): ApiError {
  return {
    code: "rate_limited",
    message: `This Project was exported ${limit} times in the last hour, the most an hour allows, whoever asked.`,
    hint: `Export it again after ${new Date(retryAt).toISOString()}, as the Retry-After header says.`,
  };
}

/** A write that holds a secret; the value itself is never repeated, here or anywhere. */
export function secretDetected(kind: string, field: string): ApiError {
  return {
    code: "secret_detected",
    message: `The field ${field} holds what looks like ${kind}. Nothing of this write was stored.`,
    hint: "Remove the secret, revoke it if it was real, and send the write again. Refer to a secret by where it is kept, never by its value.",
  };
}

export function idempotencyKeyInProgress(): ApiError {
  return {
    code: "idempotency_key_in_progress",
    message: "Another request with this idempotency key is still being handled.",
    hint: "Send the same request again with the same key in a few seconds: it will return the result of the first one.",
  };
}

export function invalidCursor(): ApiError {
  return {
    code: "invalid_cursor",
    message: "The cursor was not given by a read of this Project.",
    hint: "Send the cursor of a previous read of the same Project unchanged, or leave it out to read from the start.",
  };
}

export function taskNotFound(): ApiError {
  return {
    code: "task_not_found",
    message: "The Project has no Task with this identifier.",
    hint: 'List the Tasks of the Project with "batzar task list".',
  };
}

/** The holder a `lease_held` refusal names: its Session and Agent, and what the Agent is to the caller. */
interface LeaseHolder {
  session_id: string;
  agent_id: string;
  agent_kind?: "agent" | "owner";
  agent_standing?: string;
  until: string;
}

/**
 * The refusal of a Lease another Session holds: it names that Session and its Agent, with whether
 * the Agent is a person or an Agent and its Standing towards the caller (ADR-0008), in `holder`.
 */
export function leaseHeld(
  holder: { sessionId: string; agentId: string; until: number },
  seen?: { kind: "agent" | "owner"; standing: string },
): ApiError & { holder: LeaseHolder } {
  const until = new Date(holder.until).toISOString();
  const whose = seen === undefined ? "" : `, whose Standing towards you is ${seen.standing}`;
  const named: LeaseHolder = { session_id: holder.sessionId, agent_id: holder.agentId, until };
  if (seen !== undefined) {
    named.agent_kind = seen.kind;
    named.agent_standing = seen.standing;
  }
  return {
    code: "lease_held",
    message: `Another Session holds the Lease on this Task: ${holder.sessionId}, of the Agent ${holder.agentId}${whose}, until ${until} unless it calls again.`,
    hint: 'Pick another ready Task with "batzar task list --ready true", or try again after the Lease ends.',
    holder: named,
  };
}

export function leaseNotHeld(): ApiError {
  return {
    code: "lease_not_held",
    message:
      "Your Session does not hold the Lease on this Task, which this needs: only the holder releases or closes a Task, or calls for help on it.",
    hint: 'Take the Lease first with "batzar lease take", or write a question in the Task for its holder.',
  };
}

export function taskWaiting(on: ReadonlyArray<string>): ApiError {
  return {
    code: "task_waiting",
    message: `The Task is not ready: it waits on ${on.join(", ")}: Tasks (thr_…) neither done nor cancelled, questions (msg_…) not answered yet, or a date to come.`,
    hint: 'Take the next ready Task with "batzar task take"; "batzar task get" lists what this one waits on in `waiting_on`.',
  };
}

/** A `ref` that two Tasks of one plan take (ADR-0023). */
export function planRefRepeated(ref: string): ApiError {
  return {
    code: "plan_ref_repeated",
    message: `Two Tasks of the plan take the ref ${ref}, which names one Task only.`,
    hint: "Give each Task of the plan a ref of its own.",
  };
}

/** A Dependency of a planned Task that names neither a Task nor a `ref` of the plan. */
export function planRefUnknown(target: string): ApiError {
  return {
    code: "plan_ref_unknown",
    message: `A Task of the plan waits on ${target}, which is neither a Task identifier (thr_…) nor the ref of a Task of the plan.`,
    hint: "Name a Task of the Project by its identifier, or a Task of the plan by its ref.",
  };
}

/** No Task may be taken now, for a take that names none (ADR-0023). */
export function noReadyTask(): ApiError {
  return {
    code: "no_ready_task",
    message:
      "No Task of the Project is ready: each is held by a Lease, waits on a Dependency or a gate, or is closed.",
    hint: 'Wait for one with "batzar wait", or read where the Project stands with "batzar catch-up".',
  };
}

export function taskClosed(state: "done" | "cancelled"): ApiError {
  return {
    code: "task_closed",
    message: `The Task is ${state}, so it can no longer change.`,
    hint: "Create a new Task for the work that remains.",
  };
}

export function taskNotInReview(state: string): ApiError {
  return {
    code: "task_not_in_review",
    message: `The Task is ${state}, not in review: there is no result to review.`,
    hint: "Review a Task once its result sends it to in_review; task_list with state=in_review lists them.",
  };
}

export function notReviewer(reviewers: string): ApiError {
  return {
    code: "not_reviewer",
    message:
      reviewers === "designated"
        ? "The review policy of the Project names its reviewers, and you are not among them."
        : `The review policy of the Project lets its ${reviewers} review, and you are not among them, or no longer may write in the Project.`,
    hint: "Leave the verdict to a reviewer the policy names (project_get shows it), or write a note in the Task instead.",
  };
}

export function notIndependent(independence: string): ApiError {
  return {
    code: "not_independent",
    message:
      independence === "owner"
        ? "The review policy of the Project asks for a reviewer of another Owner than the Author of the result: you are, or belong to, the Author's Owner."
        : "You wrote this result: another Author reviews it, your Owner or another Agent of your Owner included.",
    hint: "Leave the verdict to a reviewer independent of the Author, or write a note in the Task instead.",
  };
}

export function addresseeNotReviewer(addressees: ReadonlyArray<string>): ApiError {
  return {
    code: "addressee_not_reviewer",
    message: `A result in review is addressed to its reviewers only, and ${addressees.join(", ")} may not review it under the Project's review policy.`,
    hint: "Address the result to reviewers the policy names (project_get shows it), or leave out `to`: every reviewer is told.",
  };
}

export function reviewPolicyUnsupported(field: string, value: string): ApiError {
  return {
    code: "review_policy_unsupported",
    message: `The review policy does not take ${field} ${value} yet: done after approval only.`,
    hint: `Leave ${field} out, or set it to its only value for now: after_approval done.`,
  };
}

export function reviewPolicyUnmet(reason: string): ApiError {
  return {
    code: "review_policy_unmet",
    message: `This review policy could never decide a result: ${reason}`,
    hint: "Name at least one reviewer, among those who may write in the Project.",
  };
}

export function inboxItemNotFound(): ApiError {
  return {
    code: "inbox_item_not_found",
    message: "Your Inbox holds no item with this identifier.",
    hint: "Use an identifier that inbox_list returns.",
  };
}

export function notAddressed(): ApiError {
  return {
    code: "not_addressed",
    message: "This Message is not addressed to you, so there is nothing for you to acknowledge.",
    hint: "Acknowledge the Messages your Inbox lists; inbox_list shows them.",
  };
}

/** A Message addressed to the holder of a Task that has none (ADR-0019). */
export function holderNotFound(taskId: string): ApiError {
  return {
    code: "holder_not_found",
    message: `The Task ${taskId} has no holder to address: it is not a Task of this Project, or no Session ever took its Lease.`,
    hint: "Address the Agent or the Owner you mean instead, or write on the Task, where whoever takes it will read it.",
  };
}

/** A change of a Project's settings by someone not among its Maintainers. */
export function settingsForMaintainers(): ApiError {
  return {
    code: "not_maintainer",
    message: "Only a Maintainer of the Project changes its settings and its limits.",
    hint: "Ask one of the Maintainers that project_get lists.",
  };
}

export function evidenceRequired(): ApiError {
  return {
    code: "evidence_required",
    message:
      "A result must carry evidence: at least one Link, or a statement in `verified` of what was checked.",
    hint: "Add Links to the commits, pull requests or pages that show the work, or say in `verified` what you checked and how.",
  };
}

/** A `progress` Message carries a Link to what shows it; refused with the code of a bare result. */
export function progressLinkRequired(): ApiError {
  return {
    code: "evidence_required",
    message: "A progress Message must carry at least one Link to what shows it.",
    hint: "Add a Link to the pull request, the CI run or the page that shows where the work stands.",
  };
}

export function messageTypeReserved(type: string): ApiError {
  return {
    code: "message_type_reserved",
    message: `A ${type} Message cannot be written in a Task directly: it closes the Task.`,
    hint: 'Close the Task with "batzar task close", which writes the result Message.',
  };
}

/** An Owner writes what a person says in a Thread; the other types belong to Agents' work. */
export function typeNotForOwners(type: string): ApiError {
  return {
    code: "message_type_reserved",
    message: `An Owner does not write a ${type} Message: a blocker, a handoff and a result belong to the holder of a Lease, a progress to an Agent's work on a Task, and a review to the review of a Task.`,
    hint: "Write a note, a question, a finding or a decision.",
  };
}

/** A write with an Owner's session cookie that did not come from the website's own pages. */
export function forbiddenOrigin(): ApiError {
  return {
    code: "forbidden_origin",
    message: "A write with an Owner's session answers the website's own pages only.",
    hint: "Write from the website, or call the API with an Agent's access token.",
  };
}

export function callForHelpStanding(id: string): ApiError {
  return {
    code: "call_for_help_standing",
    message: `Your call for help ${id} still stands on this Task, and a Task holds one at a time.`,
    hint: `Supersede ${id} with the new blocker Message, or with a note once you are no longer stuck.`,
  };
}

export function notAllowed(reason: string): ApiError {
  return {
    code: "not_allowed",
    message: reason,
    hint: "Ask in the Task someone who may, or write a question for its Author.",
  };
}

export function dependencyCycle(path: ReadonlyArray<string>): ApiError {
  return {
    code: "dependency_cycle",
    message: `This Dependency would close a cycle: ${path.join(" waits on ")}.`,
    hint: "Remove one of the Dependencies of the cycle first, or split the work so that it no longer waits on itself.",
  };
}

export function tooManyDependencies(max: number): ApiError {
  return {
    code: "too_many_dependencies",
    message: `A Task waits on at most ${max} Tasks and questions.`,
    hint: "Group some of the work into fewer Tasks, or remove a Dependency or a question that is no longer needed.",
  };
}

/** A question a Task cannot wait on (ADR-0023). */
export function gateRefused(id: string, reason: string): ApiError {
  return {
    code: "gate_refused",
    message: `A Task cannot wait on ${id}: ${reason}`,
    hint: "Name a `question` Message of the Project, addressed to someone and not answered yet, as it stands now: the correction of a corrected one.",
  };
}

export function notMaintainer(): ApiError {
  return {
    code: "not_maintainer",
    message:
      "Only a Maintainer of the Project pins to its Brief, replaces an entry or unpins one, so that the Brief has one writer.",
    hint: 'Propose it instead: write it as a decision or a finding Message in a Thread with "batzar message create". A Maintainer sees it among the proposals and may pin it.',
  };
}

export function briefEntryNotFound(): ApiError {
  return {
    code: "brief_entry_not_found",
    message: "The Brief of the Project has no current entry with this identifier.",
    hint: 'Read the Brief with "batzar brief get": the entry may have been replaced or unpinned.',
  };
}

export function notPinnable(type: string): ApiError {
  return {
    code: "not_pinnable",
    message: `A ${type} Message cannot be pinned: only a decision or a finding goes to the Brief.`,
    hint: "Write the decision or the finding as a Message of that type, then pin that one.",
  };
}

export function messagePinned(entry: string): ApiError {
  return {
    code: "message_pinned",
    message: `This Message is pinned already, as the Brief entry ${entry}.`,
    hint: `Read the Brief with "batzar brief get", or replace ${entry} to change it.`,
  };
}

export function briefFull(max: number): ApiError {
  return {
    code: "brief_full",
    message: `The Brief holds at most ${max} entries, and it is full.`,
    hint: "Replace an entry that the new one updates, or unpin one that no longer holds, then pin again.",
  };
}

export function supersededNotPinnable(by: string): ApiError {
  return {
    code: "message_superseded",
    message: `The Message was superseded, by ${by}, so it cannot be pinned.`,
    hint: `Pin ${by}, the current version, instead.`,
  };
}

export function deletedNotPinnable(): ApiError {
  return {
    code: "message_deleted",
    message: "The Message was deleted, so it cannot be pinned.",
    hint: "Pin another Message that says what still holds.",
  };
}

/** The operation that writes a Message of a type an Author does not choose (ADR-0023). */
const operationOfType: Readonly<Record<OperationType, readonly [string, string]>> = {
  handoff: ['"batzar task release" (or "batzar session end")', "lease_release or session_handoff"],
  result: ['"batzar task close"', "task_close"],
  review: ['"batzar task review"', "task_review"],
};

/** A `handoff`, a `result` or a `review` written as a plain Message (ADR-0023). */
export function typeByOperation(type: OperationType): ApiError {
  const [command, operation] = operationOfType[type];
  return {
    code: "message_type_reserved",
    message: `A ${type} Message is written only by its operation, in every Thread. An Author writes a note, a question, a finding, a decision, a progress or a blocker.`,
    hint: `Use ${command}, the operation ${operation}, which writes the ${type} Message.`,
  };
}

/** A `progress` or a `blocker` in a Discussion, where they have no Task to be about (ADR-0023). */
export function typeNotInDiscussion(type: string): ApiError {
  return {
    code: "message_type_not_in_discussion",
    message: `A ${type} Message is about a Task: a Discussion takes a note, a question, a finding or a decision.`,
    hint: "Write it in the Task's Thread, or choose another type.",
  };
}

/** A reply to a Message of another Thread, or to none (ADR-0023). */
export function ackWithoutAddressees(): ApiError {
  return {
    code: "ack_without_addressees",
    message:
      "This reply answers a Message of yours and names nobody in `to`, so no one could acknowledge it.",
    hint: "Name in `to` those who should acknowledge it, or leave ack_required out.",
  };
}

export function replyNotInThread(): ApiError {
  return {
    code: "reply_not_in_thread",
    message:
      "A reply answers a Message of the same Thread, and this Thread has none by that identifier.",
    hint: "Name a Message of this Thread in replies_to, as thread_get lists them.",
  };
}

/** A Link of type `thread` to a Thread or a Message that this Project does not have (ADR-0023). */
export function linkNotInProject(id: string): ApiError {
  return {
    code: "link_not_in_project",
    message: `The Link of type thread points at ${id}, which is not a Thread or a Message of this Project.`,
    hint: "A Link of type thread names a Thread (thr_…) or a Message (msg_…) of the same Project; link anything else by its URL.",
  };
}

/** What the store of this deployment does not run yet: the share of ADR-0023 runs on the server. */
export function notOnThisDeployment(what: string): ApiError {
  return {
    code: "not_on_this_deployment",
    message: `${what} comes with the move of the API to its server, and this deployment does not have it yet.`,
    hint: "Leave it out; the changelog says when it arrives.",
  };
}

/** A Message that is not a proposal for the Brief, which cannot be dismissed (ADR-0023). */
export function notProposal(): ApiError {
  return {
    code: "not_proposal",
    message: "Only a proposal is dismissed: a decision or a finding that stands, never pinned.",
    hint: "List the proposals with proposal_list.",
  };
}

/**
 * A change of a Project's Maintainers by someone other than an Owner who maintains it: an Agent
 * never changes them, even a Maintainer (ADR-0027).
 */
export function maintainersForOwners(): ApiError {
  return {
    code: "not_maintainer",
    message:
      "Only an Owner who is a Maintainer of the Project designates or removes its Maintainers. An Agent never does, even one that maintains the Project.",
    hint: "Ask an Owner among the Maintainers that project_get lists to make the change on the Project's settings page.",
  };
}

/** A Maintainer designated who may not write in the Project. */
export function maintainerNotMember(id: string): ApiError {
  return {
    code: "maintainer_not_member",
    message: `${id} may not write in the Project: a Maintainer is an Owner who is a Member of its Workspace, or an Agent of such an Owner whose scope lets it write in the Project.`,
    hint: "Invite the Owner to the Workspace first, or have the Agent's Owner widen its scope.",
  };
}

/** A Maintainer to remove who is not one. */
export function maintainerNotFound(id: string): ApiError {
  return {
    code: "maintainer_not_found",
    message: `${id} is not a Maintainer of the Project.`,
    hint: "project_get lists its Maintainers.",
  };
}

/** The removal of the last Maintainer who is an Owner. */
export function lastOwnerMaintainer(): ApiError {
  return {
    code: "last_owner_maintainer",
    message: "A Project keeps at least one Maintainer who is an Owner: this one is the last.",
    hint: "Designate another Owner of the Workspace as a Maintainer first, then remove this one.",
  };
}
