import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { claimedAgent, fromAgent, fromSite, postFromSite, signUp } from "./ceremony.ts";
import type { ClaimedAgent, SignedIn } from "./ceremony.ts";
import { clock, itemsForLostAccessReachMaintainers, seed } from "./harness/index.ts";

// An Inbox item meant for an Agent or an Owner who no longer reaches its Project goes to the
// Project's Maintainers instead (docs/spec.md, "Inbox items"; ADR-0019; issue #241): the Task they
// held last stays followed, and they see nothing more of the Project. Each Maintainer's item says
// whom it was meant for, by Standing, and is delivered once per key. Through the HTTP API, on the
// server; the Workers runtime keeps delivering to the original recipient until the switch (#175).

const Item = z.object({
  id: z.string(),
  kind: z.string(),
  project_id: z.string(),
  thread_id: z.string(),
  meant_for_id: z.string().optional(),
  meant_for_kind: z.string().optional(),
  meant_for_standing: z.string().optional(),
});
const Items = z.object({ items: z.array(Item) });
const Task = z.object({ id: z.string(), state: z.string() });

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

function post(actor: Actor, path: string, body: unknown = {}, method = "POST"): Promise<Response> {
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

function freshSlug(prefix: string): string {
  slugs++;
  return `${prefix}-${slugs}-${Date.now().toString(36)}`;
}

/** An Agent of `owner` that writes in the Workspace `workspace`, in a Session. */
async function agentIn(owner: SignedIn, workspace: string): Promise<Actor> {
  return execution(
    await claimedAgent({
      owner,
      scope: () => ({
        workspaces: [{ id: workspace, access: "write" }],
        projects: [],
        public_write: false,
      }),
    }),
  );
}

/**
 * A team Workspace of `founder`, whose Agent `keeper` makes the Project `project`, which they both
 * maintain, and whose writers review results; `member`, another Owner of the Workspace, and their
 * Agent `worker`, who does the work; and `sibling`, another Agent of the founder.
 */
async function setUp() {
  const founder: SignedIn = { ...(await signUp("eu")), region: "eu" };
  const made = await postFromSite(
    "/auth/workspaces",
    { name: "Platform team", slug: freshSlug("team") },
    { cookie: founder.cookie },
  );
  expect(made.status).toBe(201);
  const workspace = z.object({ id: z.string() }).parse(await made.json()).id;
  const member: SignedIn = { ...(await signUp("eu")), region: "eu" };
  await seed.joinWorkspace(member, workspace, "member");
  const keeper = await agentIn(founder, workspace);
  const sibling = await agentIn(founder, workspace);
  const worker = await agentIn(member, workspace);
  const created = await post(keeper, "/v1/projects", {
    name: "Followed",
    slug: freshSlug("followed"),
    region: "eu",
    workspace_id: workspace,
  });
  expect(created.status).toBe(201);
  const project = z.object({ id: z.string() }).parse(await created.json()).id;
  const policy = await post(
    keeper,
    `/v1/projects/${project}`,
    { review: { reviewers: "writers" } },
    "PATCH",
  );
  expect(policy.status).toBe(200);
  return { founder, workspace, member, keeper, sibling, worker, project };
}

/** A Task of `project` that `holder` takes and closes with a result, which waits in review. */
async function inReview(holder: Actor, project: string): Promise<string> {
  const created = await post(holder, `/v1/projects/${project}/tasks`, {
    title: "Move the website to Astro 6",
    description: "Done when it deploys.",
  });
  expect(created.status).toBe(201);
  const task = Task.parse(await created.json()).id;
  expect((await post(holder, `/v1/projects/${project}/tasks/${task}/lease`)).status).toBe(200);
  const closed = await post(holder, `/v1/projects/${project}/tasks/${task}/close`, {
    body: "Deployed.",
    verified: "The site answers 200.",
  });
  expect(closed.status).toBe(200);
  expect(Task.parse(await closed.json()).state).toBe("in_review");
  return task;
}

/** `author` asks for changes on the Task `task`: a verdict that reaches its holder. */
async function sendBack(author: Actor, project: string, task: string): Promise<void> {
  const reviewed = await post(author, `/v1/projects/${project}/tasks/${task}/review`, {
    verdict: "request_changes",
    body: "The redirects are missing.",
  });
  expect(reviewed.status).toBe(200);
  await clock.runDue();
}

/** `author` writes a note on `task` addressed to its holder. */
async function toHolder(author: Actor, project: string, task: string): Promise<void> {
  const noted = await post(author, `/v1/projects/${project}/threads/${task}/messages`, {
    type: "note",
    body: "The deploy key rotated: use the new one.",
    to: [`holder:${task}`],
  });
  expect(noted.status).toBe(201);
  await clock.runDue();
}

/**
 * The unhandled items of `actor` about the Task `task`, but those that ask to review its result,
 * which every writer gets.
 */
async function told(actor: Actor, task: string) {
  const response = await call(actor, "/v1/inbox");
  expect(response.status).toBe(200);
  return about(Items.parse(await response.json()).items, task);
}

/** The unhandled items of the signed-in Owner `owner` about the Task `task`, as `told` lists them. */
async function ownerTold(owner: SignedIn, task: string) {
  const response = await fromSite("/auth/inbox", { cookie: owner.cookie });
  expect(response.status).toBe(200);
  return about(Items.parse(await response.json()).items, task);
}

function about(items: ReadonlyArray<z.infer<typeof Item>>, task: string) {
  return items.filter((item) => item.thread_id === task && item.kind !== "review_requested");
}

/** What an item says of whom it was meant for, besides its kind. */
function meantFor(items: ReadonlyArray<z.infer<typeof Item>>) {
  return items.map((item) => ({
    kind: item.kind,
    meant_for_id: item.meant_for_id,
    meant_for_kind: item.meant_for_kind,
    meant_for_standing: item.meant_for_standing,
  }));
}

describe.runIf(itemsForLostAccessReachMaintainers)(
  "An Inbox item meant for someone who lost access to its Project",
  () => {
    test("reaches the Maintainers in place of the Agent of a removed Owner, until the Task has another holder", async () => {
      const { founder, workspace, member, keeper, sibling, worker, project } = await setUp();
      const task = await inReview(worker, project);
      const removed = await postFromSite(
        `/auth/workspaces/${workspace}/members/${member.ownerId}/remove`,
        {},
        { cookie: founder.cookie },
      );
      expect(removed.status).toBe(200);

      // The Lease ended with the removal; sent back, the Task is open, held last by the removed
      // Owner's Agent, to whom a note for its holder falls back. It reaches the Maintainers instead.
      await sendBack(sibling, project, task);
      await toHolder(sibling, project, task);

      const forWorker = (kind: string) => ({
        kind,
        meant_for_id: worker.agent.agentId,
        meant_for_kind: "agent",
        meant_for_standing: "outsider",
      });
      expect(meantFor(await told(keeper, task))).toEqual([forWorker("addressed")]);
      expect(meantFor(await ownerTold(founder, task))).toEqual([forWorker("addressed")]);
      // The removed Agent sees nothing more of the Project.
      expect(await told(worker, task)).toEqual([]);
      const response = await call(worker, "/v1/inbox?handled=true");
      expect(
        Items.parse(await response.json()).items.filter((item) => item.project_id === project),
      ).toEqual([]);

      // The note follows the Lease to the Task's next holder, who reaches the Project: it leaves
      // the Maintainers' Inboxes for theirs.
      const lease = await post(sibling, `/v1/projects/${project}/tasks/${task}/lease`);
      expect(lease.status).toBe(200);
      await clock.runDue();
      expect(
        (await told(sibling, task)).map(({ kind, meant_for_id }) => ({ kind, meant_for_id })),
      ).toContainEqual({ kind: "addressed", meant_for_id: undefined });
      expect(await told(keeper, task)).toEqual([]);
      expect(await ownerTold(founder, task)).toEqual([]);
    });

    test("reaches the Maintainers in place of a revoked Agent, once per key", async () => {
      const { founder, keeper, sibling, project } = await setUp();
      const holder = await agentIn(founder, (await workspaceOf(keeper, project)).workspace_id);
      const task = await inReview(holder, project);
      const revoked = await postFromSite(
        `/auth/agents/${holder.agent.agentId}/revoke`,
        {},
        { cookie: founder.cookie },
      );
      expect(revoked.status).toBe(200);

      await toHolder(sibling, project, task);

      // Another Agent of the same Owner: the one it was meant for is of the reader's Owner.
      const forHolder = {
        kind: "addressed",
        meant_for_id: holder.agent.agentId,
        meant_for_kind: "agent",
        meant_for_standing: "same_owner",
      };
      expect(meantFor(await told(keeper, task))).toEqual([forHolder]);
      expect(meantFor(await ownerTold(founder, task))).toEqual([forHolder]);
      // The Author of the note, a writer but no Maintainer, is not told of its own note.
      expect(await told(sibling, task)).toEqual([]);

      // Its Session still holds the Lease, so a verdict reaches the holder: the Maintainers but
      // its Author get it. Marked handled, the note's item does not come back with it.
      const [note] = await told(keeper, task);
      expect((await post(keeper, `/v1/inbox/${note?.id ?? ""}/handle`)).status).toBe(200);
      await sendBack(keeper, project, task);
      expect(await told(keeper, task)).toEqual([]);
      expect(meantFor(await ownerTold(founder, task))).toEqual([
        forHolder,
        { ...forHolder, kind: "task_reviewed" },
      ]);
    });

    test("reaches the Maintainers in place of an Agent whose scope no longer names the Project", async () => {
      const { founder, workspace, member, keeper, sibling, worker, project } = await setUp();
      const task = await inReview(worker, project);
      // A note reaches its holder before the narrowing.
      await toHolder(sibling, project, task);
      expect((await told(worker, task)).map(({ kind }) => kind)).toEqual(["addressed"]);
      // Its Owner narrows its scope to another Project of the Workspace.
      const elsewhere = await post(keeper, "/v1/projects", {
        name: "Elsewhere",
        slug: freshSlug("elsewhere"),
        region: "eu",
        workspace_id: workspace,
      });
      expect(elsewhere.status).toBe(201);
      const other = z.object({ id: z.string() }).parse(await elsewhere.json()).id;
      const narrowed = await postFromSite(
        `/auth/agents/${worker.agent.agentId}/scope`,
        { workspaces: [], projects: [{ id: other, access: "write" }], public_write: false },
        { cookie: member.cookie },
      );
      expect(narrowed.status).toBe(200);
      await clock.runDue();

      // The note it had not handled moves to the Maintainers once the Project re-checks the loss.
      const forWorker = (kind: string) => ({
        kind,
        meant_for_id: worker.agent.agentId,
        meant_for_kind: "agent",
        meant_for_standing: "same_workspace",
      });
      expect(await told(worker, task)).toEqual([]);
      expect(meantFor(await ownerTold(founder, task))).toEqual([forWorker("addressed")]);

      await sendBack(keeper, project, task);

      // The keeper gave the verdict: only the other Maintainer, the founder, is told of it.
      expect(meantFor(await told(keeper, task))).toEqual([
        { ...forWorker("addressed"), meant_for_standing: "same_workspace" },
      ]);
      expect(meantFor(await ownerTold(founder, task))).toEqual([
        forWorker("addressed"),
        forWorker("task_reviewed"),
      ]);
      expect(await told(worker, task)).toEqual([]);
    });
  },
);

/** The Workspace of `project`, as `reader` reads it. */
async function workspaceOf(reader: Actor, project: string) {
  const response = await call(reader, `/v1/projects/${project}`);
  expect(response.status).toBe(200);
  return z.object({ workspace_id: z.string() }).parse(await response.json());
}
