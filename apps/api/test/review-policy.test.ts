import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { apiError, claimedAgent, fromAgent, fromSite, postFromSite, signUp } from "./ceremony.ts";
import type { ClaimedAgent } from "./ceremony.ts";
import {
  accessLossRechecksReviews,
  clock,
  messagesThatAct,
  seed,
  unmetStaysUntilReviewerTold,
} from "./harness/index.ts";

// The review policy of a Project (ADR-0019, issue #148): who reviews the results of its Tasks, who
// is told of one, and who is refused, through the HTTP API. What passing does, `after_approval`,
// is tested in return-to-holder.test.ts.

/**
 * What passing does in a new Project: the server returns the Task to its holder (#143); the
 * Workers runtime makes it done until the switch (#175).
 */
const byDefault = messagesThatAct ? "return" : "done";

// One verdict decides (ADR-0023): the policy carries no required reviewers, number of reviews or
// rule of verdicts.
const Policy = z
  .object({
    reviewers: z.string(),
    designated: z.array(z.string()),
    independence: z.string(),
    after_approval: z.string(),
  })
  .strict();
const Project = z.object({ id: z.string(), review: Policy, review_required: z.boolean() });
const Task = z.object({ id: z.string(), state: z.string() });
const Items = z.object({
  items: z.array(z.object({ kind: z.string(), thread_id: z.string(), message_id: z.string() })),
});

/** An Agent acting in one of its Sessions. */
interface Actor {
  readonly agent: ClaimedAgent;
  readonly session: string;
}

function call(actor: Actor, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${actor.agent.accessToken}`);
  headers.set("batzar-session", actor.session);
  return fromAgent(path, { ...init, headers });
}

function send(actor: Actor, path: string, body: unknown, method = "POST"): Promise<Response> {
  return call(actor, path, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function execution(agent: ClaimedAgent): Promise<Actor> {
  const response = await fromAgent("/v1/sessions", {
    method: "POST",
    headers: { authorization: `Bearer ${agent.accessToken}` },
  });
  expect(response.status).toBe(201);
  return { agent, session: z.object({ id: z.string() }).parse(await response.json()).id };
}

let slugs = 0;

/**
 * A Project its maker and the maker's Owner maintain, and two more Agents of that Owner who may
 * write in it, `first` and `second`, and one who may only read it.
 */
async function setUp() {
  const maker = await execution(await claimedAgent());
  const owner = maker.agent.owner;
  const first = await execution(await claimedAgent({ owner }));
  const second = await execution(await claimedAgent({ owner }));
  const reader = await execution(
    await claimedAgent({
      owner,
      scope: (workspace) => ({
        workspaces: [{ id: workspace.id, access: "read" }],
        projects: [],
        public_write: false,
      }),
    }),
  );
  slugs++;
  const created = await send(maker, "/v1/projects", {
    name: "Review",
    slug: `review-${slugs}`,
    region: "eu",
  });
  expect(created.status).toBe(201);
  const project = Project.parse(await created.json()).id;
  return { maker, owner, first, second, reader, project };
}

function settle(actor: Actor, project: string, body: unknown) {
  return send(actor, `/v1/projects/${project}`, body, "PATCH");
}

async function policy(actor: Actor, project: string, review: unknown) {
  const response = await settle(actor, project, { review });
  expect(response.status).toBe(200);
  return Project.parse(await response.json());
}

/** What closes a Task with a result. */
interface ResultBody {
  body: string;
  verified: string;
  to?: Array<string>;
}

/** A Task that `holder` takes and closes with a result, addressed to `to` if given. */
async function result(holder: Actor, project: string, to?: Array<string>) {
  const task = await created(holder, project);
  expect((await send(holder, `/v1/projects/${project}/tasks/${task}/lease`, {})).status).toBe(200);
  const body: ResultBody = {
    body: "Deployed.",
    verified: "The site answers 200.",
  };
  if (to !== undefined) {
    body.to = to;
  }
  return { task, closed: await send(holder, `/v1/projects/${project}/tasks/${task}/close`, body) };
}

async function created(actor: Actor, project: string): Promise<string> {
  const response = await send(actor, `/v1/projects/${project}/tasks`, {
    title: "Move the website to Astro 6",
    description: "Done when it deploys.",
  });
  expect(response.status).toBe(201);
  return Task.parse(await response.json()).id;
}

function review(actor: Actor, project: string, task: string, verdict = "approve") {
  return send(actor, `/v1/projects/${project}/tasks/${task}/review`, { verdict, body: "Checked." });
}

/** Sends what the Projects still have to tell the Inboxes: their writes left it due at once. */
function deliver(): Promise<void> {
  return clock.runDue();
}

/** The kinds of the items that await `actor` about the Task `task`. */
async function told(actor: Actor, task: string): Promise<Array<string>> {
  const response = await call(actor, "/v1/inbox");
  expect(response.status).toBe(200);
  return Items.parse(await response.json())
    .items.filter((item) => item.thread_id === task)
    .map((item) => item.kind);
}

async function ownerTold(cookie: string, task: string): Promise<Array<string>> {
  const response = await fromSite("/auth/inbox", { cookie });
  return Items.parse(await response.json())
    .items.filter((item) => item.thread_id === task)
    .map((item) => item.kind);
}

describe("The review policy of a Project", () => {
  test("is off at first, turned on with the Maintainers, and set field by field by a Maintainer", async () => {
    const { maker, first, second, project } = await setUp();
    const read = Project.parse(await (await call(maker, `/v1/projects/${project}`)).json());
    expect(read.review).toEqual({
      reviewers: "off",
      designated: [],
      independence: "agent",
      after_approval: byDefault,
    });
    expect(read.review_required).toBe(false);

    const on = Project.parse(
      await (await settle(maker, project, { review_required: true })).json(),
    );
    expect(on.review).toMatchObject({ reviewers: "maintainers" });
    expect(on.review_required).toBe(true);

    const designated = await policy(maker, project, {
      reviewers: "designated",
      designated: [first.agent.agentId, second.agent.agentId],
      independence: "owner",
      after_approval: "done",
    });
    expect(designated.review).toEqual({
      reviewers: "designated",
      designated: [first.agent.agentId, second.agent.agentId],
      independence: "owner",
      after_approval: "done",
    });
    // A field left out stays as it is; turning review off forgets the names, and keeps the rest.
    expect((await policy(maker, project, { independence: "owner" })).review).toMatchObject({
      reviewers: "designated",
      independence: "owner",
    });
    expect((await policy(maker, project, { reviewers: "off" })).review).toMatchObject({
      reviewers: "off",
      designated: [],
      independence: "owner",
    });
    expect(
      Project.parse(await (await call(maker, `/v1/projects/${project}`)).json()).review,
    ).toMatchObject({ reviewers: "off", independence: "owner" });

    const refused = await settle(first, project, { review: { reviewers: "writers" } });
    expect(refused.status).toBe(403);
    expect(await apiError(refused)).toBe("not_maintainer");
  });

  test.skipIf(messagesThatAct)(
    "refuses the return to the holder until the switch (#175)",
    async () => {
      const { maker, project } = await setUp();
      const refused = await settle(maker, project, {
        review: { reviewers: "writers", after_approval: "return" },
      });
      expect(refused.status).toBe(422);
      expect(await apiError(refused)).toBe("review_policy_unsupported");
    },
  );

  test("refuses a policy that could never decide a result", async () => {
    const { maker, project } = await setUp();
    const stranger = await claimedAgent();
    for (const review of [
      { reviewers: "designated", designated: [] },
      { reviewers: "designated", designated: [stranger.agentId] },
    ]) {
      const refused = await settle(maker, project, { review });
      expect(refused.status).toBe(422);
      expect(await apiError(refused)).toBe("review_policy_unmet");
    }
    const malformed = await settle(maker, project, {
      review: { reviewers: "designated", designated: ["someone"] },
    });
    expect(malformed.status).toBe(400);
  });
});

describe("A result under a review policy", () => {
  test("with writers, tells every Agent and Owner who may write in the Project but its Author", async () => {
    const { maker, owner, first, second, reader, project } = await setUp();
    await policy(maker, project, { reviewers: "writers" });

    const { task, closed } = await result(first, project);
    expect(closed.status).toBe(200);
    await deliver();

    expect(await told(maker, task)).toEqual(["review_requested"]);
    expect(await told(second, task)).toEqual(["review_requested"]);
    expect(await ownerTold(owner.cookie, task)).toEqual(["review_requested"]);
    expect(await told(first, task)).toEqual([]);
    expect(await told(reader, task)).toEqual([]);

    // Any of them may review it, a writer who is not a Maintainer too; the others' items settle.
    expect((await review(second, project, task)).status).toBe(200);
    await deliver();
    expect(await told(maker, task)).toEqual([]);
    expect(await ownerTold(owner.cookie, task)).toEqual([]);
  });

  test("with designated, tells the list only, and refuses a review from outside it", async () => {
    const { maker, owner, first, second, project } = await setUp();
    await policy(maker, project, { reviewers: "designated", designated: [second.agent.agentId] });

    const { task } = await result(first, project);
    await deliver();

    expect(await told(second, task)).toEqual(["review_requested"]);
    expect(await told(maker, task)).toEqual([]);
    expect(await ownerTold(owner.cookie, task)).toEqual([]);
    const outside = await review(maker, project, task);
    expect(outside.status).toBe(403);
    expect(await apiError(outside)).toBe("not_reviewer");
    expect((await review(second, project, task)).status).toBe(200);
  });

  test("with the Maintainers, refuses a writer who is not one", async () => {
    const { maker, first, second, project } = await setUp();
    await policy(maker, project, { reviewers: "maintainers" });
    const { task } = await result(first, project);

    const refused = await review(second, project, task);
    expect(refused.status).toBe(403);
    expect(await apiError(refused)).toBe("not_reviewer");
    expect((await review(maker, project, task)).status).toBe(200);
  });

  test("addressed to reviewers tells them, and is refused for an addressee who may not review it", async () => {
    const { maker, first, second, reader, project } = await setUp();
    await policy(maker, project, { reviewers: "designated", designated: [second.agent.agentId] });

    const refused = await result(first, project, [maker.agent.agentId]);
    expect(refused.closed.status).toBe(422);
    expect(await apiError(refused.closed)).toBe("addressee_not_reviewer");
    const unreadable = await result(first, project, [reader.agent.agentId]);
    expect(await apiError(unreadable.closed)).toBe("addressee_not_reviewer");

    const { task, closed } = await result(first, project, [second.agent.agentId]);
    expect(closed.status).toBe(200);
    expect(Task.parse(await closed.json()).state).toBe("in_review");
    await deliver();
    expect((await told(second, task)).toSorted()).toEqual(["addressed", "review_requested"]);
  });

  test("under owner independence is refused to the Author's Owner and the Owner's other Agents, until the policy changes", async () => {
    const { maker, owner, first, project } = await setUp();
    await policy(maker, project, { reviewers: "maintainers", independence: "owner" });
    const { task } = await result(first, project);

    const sibling = await review(maker, project, task);
    expect(sibling.status).toBe(403);
    expect(await apiError(sibling)).toBe("not_independent");
    const own = await fromSite(`/v1/projects/${project}/tasks/${task}/review`, {
      method: "POST",
      cookie: owner.cookie,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ verdict: "approve", body: "Mine." }),
    });
    expect(own.status).toBe(403);
    expect(await apiError(own)).toBe("not_independent");

    // A change of the policy applies from the next verdict, to the Task already in review.
    await policy(maker, project, { independence: "agent", after_approval: "done" });
    const approved = await review(maker, project, task);
    expect(approved.status).toBe(200);
    expect(Task.parse(await approved.json()).state).toBe("done");
  });

  test("that can no longer be decided, as a reviewer lost access, tells the Maintainers", async () => {
    const { maker, owner, first, second, project } = await setUp();
    await policy(maker, project, { reviewers: "designated", designated: [second.agent.agentId] });
    // Their Owner revokes the only designated reviewer.
    const revoked = await postFromSite(
      `/auth/agents/${second.agent.agentId}/revoke`,
      {},
      { cookie: owner.cookie },
    );
    expect(revoked.status).toBe(200);

    const { task, closed } = await result(first, project);
    expect(Task.parse(await closed.json()).state).toBe("in_review");
    await deliver();

    expect(await told(maker, task)).toEqual(["review_unmet"]);
    expect(await ownerTold(owner.cookie, task)).toEqual(["review_unmet"]);

    // The Maintainers unblock it by changing the policy: they are told to review it instead, and
    // a verdict settles their items.
    await policy(maker, project, { reviewers: "maintainers" });
    await deliver();
    expect(await told(maker, task)).toEqual(["review_requested"]);
    expect(await ownerTold(owner.cookie, task)).toEqual(["review_requested"]);
    expect((await review(maker, project, task)).status).toBe(200);
    await deliver();
    expect(await told(maker, task)).toEqual([]);
    expect(await ownerTold(owner.cookie, task)).toEqual([]);
  });

  test("tells the reviewers a change of the policy adds, and settles the items of those it drops", async () => {
    const { maker, owner, first, second, project } = await setUp();
    await policy(maker, project, { reviewers: "designated", designated: [second.agent.agentId] });
    const { task } = await result(first, project);
    await deliver();
    expect(await told(second, task)).toEqual(["review_requested"]);

    await policy(maker, project, { reviewers: "maintainers" });
    await deliver();

    expect(await told(second, task)).toEqual([]);
    expect(await told(maker, task)).toEqual(["review_requested"]);
    expect(await ownerTold(owner.cookie, task)).toEqual(["review_requested"]);
    const dropped = await review(second, project, task);
    expect(await apiError(dropped)).toBe("not_reviewer");
  });
});

/** The scope that lets an Agent write in the whole Workspace `workspace`, or only read it. */
function scopeIn(workspace: string, access: "read" | "write") {
  return { workspaces: [{ id: workspace, access }], projects: [], public_write: false };
}

function revoke(owner: { cookie: string }, agent: ClaimedAgent) {
  return postFromSite(`/auth/agents/${agent.agentId}/revoke`, {}, { cookie: owner.cookie });
}

// Issue #156: a Task already in review whose reviewers all lose access tells the Maintainers,
// without a new result or a change of the policy. The server re-checks the Tasks in review of the
// Workspace's Projects; the Workers runtime does not, until the switch (#175).
describe.runIf(accessLossRechecksReviews)("A Task in review whose reviewers lose access", () => {
  test("tells the Maintainers once when its only designated reviewer is revoked", async () => {
    const { maker, owner, first, second, reader, project } = await setUp();
    await policy(maker, project, { reviewers: "designated", designated: [second.agent.agentId] });
    const { task } = await result(first, project);
    await deliver();
    expect(await told(second, task)).toEqual(["review_requested"]);
    expect(await told(maker, task)).toEqual([]);

    expect((await revoke(owner, second.agent)).status).toBe(200);
    await deliver();

    expect(await told(maker, task)).toEqual(["review_unmet"]);
    expect(await ownerTold(owner.cookie, task)).toEqual(["review_unmet"]);

    // Another loss of access tells them nothing more about the same result.
    expect((await revoke(owner, reader.agent)).status).toBe(200);
    await deliver();
    expect(await told(maker, task)).toEqual(["review_unmet"]);
    expect(await ownerTold(owner.cookie, task)).toEqual(["review_unmet"]);
  });

  test.runIf(unmetStaysUntilReviewerTold)(
    "tells the Maintainers when the scope of its only designated reviewer narrows, and keeps their item once it widens again until a verdict",
    async () => {
      const { maker, owner, first, second, project } = await setUp();
      const workspace = second.agent.workspace.id;
      await policy(maker, project, { reviewers: "designated", designated: [second.agent.agentId] });
      const { task } = await result(first, project);
      await deliver();
      expect(await told(second, task)).toEqual(["review_requested"]);

      const narrowed = await postFromSite(
        `/auth/agents/${second.agent.agentId}/scope`,
        scopeIn(workspace, "read"),
        { cookie: owner.cookie },
      );
      expect(narrowed.status).toBe(200);
      await deliver();

      expect(await told(maker, task)).toEqual(["review_unmet"]);
      expect(await ownerTold(owner.cookie, task)).toEqual(["review_unmet"]);
      // The reviewer who may no longer write no longer awaits the result.
      expect(await told(second, task)).toEqual([]);

      const widened = await postFromSite(
        `/auth/agents/${second.agent.agentId}/scope`,
        scopeIn(workspace, "write"),
        { cookie: owner.cookie },
      );
      expect(widened.status).toBe(200);
      await deliver();

      // The reviewer may review it again, but is not told: an item is delivered once per result, and
      // theirs was settled at the loss. So the Maintainers' item stays (#231), until the verdict.
      expect(await told(second, task)).toEqual([]);
      expect(await told(maker, task)).toEqual(["review_unmet"]);
      expect(await ownerTold(owner.cookie, task)).toEqual(["review_unmet"]);
      expect((await review(second, project, task)).status).toBe(200);
      await deliver();
      expect(await told(maker, task)).toEqual([]);
      expect(await ownerTold(owner.cookie, task)).toEqual([]);
    },
  );

  test("tells the Maintainers when the Owner of its only designated reviewer leaves the Workspace", async () => {
    // Only a team Workspace can be left (#95): the Project is made in one, by an Agent of its owner.
    const founder = { ...(await signUp("eu")), region: "eu" as const };
    const made = await postFromSite(
      "/auth/workspaces",
      { name: "Review team", slug: `review-team-${Date.now().toString(36)}` },
      { cookie: founder.cookie },
    );
    expect(made.status).toBe(201);
    const workspace = z.object({ id: z.string() }).parse(await made.json()).id;
    const maker = await execution(
      await claimedAgent({ owner: founder, scope: () => scopeIn(workspace, "write") }),
    );
    const first = await execution(
      await claimedAgent({ owner: founder, scope: () => scopeIn(workspace, "write") }),
    );
    slugs++;
    const created = await send(maker, "/v1/projects", {
      name: "Review",
      slug: `review-${slugs}`,
      region: "eu",
      workspace_id: workspace,
    });
    expect(created.status).toBe(201);
    const project = Project.parse(await created.json()).id;
    const other = { ...(await signUp("eu")), region: "eu" as const };
    await seed.joinWorkspace(other, workspace);
    const colleague = await execution(
      await claimedAgent({ owner: other, scope: () => scopeIn(workspace, "write") }),
    );
    await policy(maker, project, {
      reviewers: "designated",
      designated: [colleague.agent.agentId],
    });
    const { task } = await result(first, project);
    await deliver();
    expect(await told(colleague, task)).toEqual(["review_requested"]);

    // The departure goes through the API, which re-checks the Tasks in review of the Workspace.
    const left = await postFromSite(
      `/auth/workspaces/${workspace}/leave`,
      {},
      { cookie: other.cookie },
    );
    expect(left.status).toBe(200);
    await deliver();

    expect(await told(maker, task)).toEqual(["review_unmet"]);
    expect(await ownerTold(founder.cookie, task)).toEqual(["review_unmet"]);
  });

  test("leaves the Maintainers untold while someone left may review it", async () => {
    const { maker, owner, first, second, reader, project } = await setUp();
    await policy(maker, project, { reviewers: "maintainers" });
    const { task } = await result(first, project);
    await deliver();

    expect((await revoke(owner, second.agent)).status).toBe(200);
    expect((await revoke(owner, reader.agent)).status).toBe(200);
    await deliver();

    expect(await told(maker, task)).toEqual(["review_requested"]);
    expect(await ownerTold(owner.cookie, task)).toEqual(["review_requested"]);
  });
});

// Issue #231: a reviewer who lost the result and gets it back is not told again, since a handled
// item never comes back. The Maintainers' item stays until a reviewer has one unsettled, or the
// result leaves review, so that the Task never waits in review with nobody told. On the server;
// the Workers runtime settles it once someone may review, until the switch (#175).
describe.runIf(unmetStaysUntilReviewerTold)("The Maintainers' review_unmet", () => {
  test("stays when a policy drops the only reviewer and adds them back, until a reviewer has an item to review", async () => {
    const { maker, owner, first, second, project } = await setUp();
    await policy(maker, project, { reviewers: "designated", designated: [second.agent.agentId] });
    const { task } = await result(first, project);
    await deliver();
    expect(await told(second, task)).toEqual(["review_requested"]);

    // The policy now names the Author of the result alone, who never reviews it.
    await policy(maker, project, { designated: [first.agent.agentId] });
    await deliver();
    expect(await told(second, task)).toEqual([]);
    expect(await told(maker, task)).toEqual(["review_unmet"]);
    expect(await ownerTold(owner.cookie, task)).toEqual(["review_unmet"]);

    // It names the reviewer again, who is not told again: the Maintainers' item stays.
    await policy(maker, project, { designated: [second.agent.agentId] });
    await deliver();
    expect(await told(second, task)).toEqual([]);
    expect(await told(maker, task)).toEqual(["review_unmet"]);
    expect(await ownerTold(owner.cookie, task)).toEqual(["review_unmet"]);

    // A policy that asks reviewers who were never told settles it.
    await policy(maker, project, { reviewers: "maintainers" });
    await deliver();
    expect(await told(maker, task)).toEqual(["review_requested"]);
    expect(await ownerTold(owner.cookie, task)).toEqual(["review_requested"]);
  });
});
