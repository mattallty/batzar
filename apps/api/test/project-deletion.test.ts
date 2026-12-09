import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import type { Region } from "../src/regions.ts";
import {
  apiError,
  claimedAgent,
  form,
  freshMailbox,
  fromAgent,
  fromSite,
  jwtBearer,
  signUp,
} from "./ceremony.ts";
import type { ClaimedAgent, SignedIn } from "./ceremony.ts";
import { accept, bothRegionsOpen, clock, secondRegion, seed, waitsFor } from "./harness/index.ts";

// Deleting a Project (issue #108, ADR-0017): a Maintainer Owner deletes it on the website after a
// recent sign-in; it is hidden at once, answers `project_not_found` to every Agent, settles the
// Inbox items about it in both Regions, and is erased after 30 days unless restored before.

const day = 24 * 60 * 60 * 1000;
const minute = 60 * 1000;

const Deleted = z.object({
  id: z.string(),
  workspace_id: z.string(),
  slug: z.string(),
  name: z.string(),
  region: z.enum(["eu", "us"]),
  deleted_at: z.iso.datetime(),
  erase_at: z.iso.datetime(),
});
const DeletedList = z.object({ items: z.array(Deleted) });
const ProjectPage = z.object({ items: z.array(z.object({ id: z.string() })) });
const InboxPage = z.object({
  items: z.array(z.object({ project_id: z.string(), handled_at: z.string().optional() })),
});
const Task = z.object({
  id: z.string(),
  state: z.string(),
  lease: z.object({ session_id: z.string() }).optional(),
});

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

function post(actor: Actor, path: string, body: unknown = {}): Promise<Response> {
  return call(actor, path, {
    method: "POST",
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

/**
 * `actor`'s Agent once the clock has moved past the hour of its access token: a new token from
 * its identity assertion, as the CLI takes one, in a new Session.
 */
async function renewed(actor: Actor): Promise<Actor> {
  const response = await form("/oauth2/token", {
    grant_type: jwtBearer,
    assertion: actor.agent.identityAssertion,
  });
  expect(response.status).toBe(200);
  const { access_token: accessToken } = z
    .object({ access_token: z.string() })
    .parse(await response.json());
  return execution({ ...actor.agent, accessToken });
}

/** A change of the Owner on the website: their cookie, the website's origin, a JSON body. */
function asOwner(
  owner: SignedIn,
  path: string,
  body?: unknown,
  origin?: string,
): Promise<Response> {
  const init: Parameters<typeof fromSite>[1] = {
    method: "POST",
    cookie: owner.cookie,
    headers: { "content-type": "application/json" },
  };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
  }
  if (origin !== undefined) {
    init.origin = origin;
  }
  return fromSite(path, init);
}

function deleteProject(owner: SignedIn, id: string, slug: string): Promise<Response> {
  return asOwner(owner, `/auth/projects/${id}/delete`, { slug });
}

function restoreProject(owner: SignedIn, id: string): Promise<Response> {
  return asOwner(owner, `/auth/projects/${id}/restore`);
}

async function deletedOf(owner: SignedIn): Promise<z.infer<typeof DeletedList>> {
  const response = await fromSite("/auth/projects/deleted", { cookie: owner.cookie });
  expect(response.status).toBe(200);
  return DeletedList.parse(await response.json());
}

/** The Owner, signed in again with a code sent to `email`: a session on the website lasts a week. */
async function signedInAgain(owner: SignedIn, email: string): Promise<SignedIn> {
  return { ...(await signUp(owner.region, email)), region: owner.region };
}

let slugs = 0;

/**
 * An Agent in a Session, whose Owner signed up in `home` with `email`, a Project it created in
 * `region`, and another Agent of its Owner.
 */
async function setUp(region: Region = "eu", home: Region = "eu") {
  const email = freshMailbox();
  const owner: SignedIn = { ...(await signUp(home, email)), region: home };
  const actor = await execution(await claimedAgent({ owner, region: home }));
  const other = await execution(await claimedAgent({ owner, region: home }));
  slugs++;
  const slug = `doomed-${slugs}`;
  const response = await post(actor, "/v1/projects", { name: "Doomed", slug, region });
  expect(response.status).toBe(201);
  const project = z.object({ id: z.string() }).parse(await response.json()).id;
  return { actor, other, owner, email, project, slug, region };
}

/** A Task in `project`, whose Lease `actor` takes. */
async function heldTask(actor: Actor, project: string): Promise<string> {
  const created = await post(actor, `/v1/projects/${project}/tasks`, {
    title: "Move the bundler to Vite",
    description: "Replace Rspack.",
  });
  expect(created.status).toBe(201);
  const task = z.object({ id: z.string() }).parse(await created.json()).id;
  expect((await post(actor, `/v1/projects/${project}/tasks/${task}/lease`)).status).toBe(200);
  return task;
}

/** A question from `author` addressed to `to`, which the Project then sends. */
async function address(author: Actor, project: string, to: Array<string>) {
  const response = await post(author, `/v1/projects/${project}/discussions`, {
    title: "Which bundler?",
    type: "question",
    body: "Vite or Rspack?",
    to,
  });
  expect(response.status).toBe(201);
  await clock.runDue();
}

async function awaiting(actor: Actor, project: string): Promise<number> {
  const response = await call(actor, `/v1/inbox?project_id=${project}`);
  expect(response.status).toBe(200);
  return InboxPage.parse(await response.json()).items.length;
}

async function ownerAwaiting(owner: SignedIn, project: string): Promise<number> {
  const response = await fromSite("/auth/inbox", { cookie: owner.cookie });
  expect(response.status).toBe(200);
  return InboxPage.parse(await response.json()).items.filter(
    (item) => item.project_id === project && item.handled_at === undefined,
  ).length;
}

describe("Deleting a Project", () => {
  test("a Maintainer Owner deletes it after typing its slug, and it leaves every list at once", async () => {
    const { actor, owner, project, slug } = await setUp();

    const mistyped = await deleteProject(owner, project, `${slug}-typo`);
    expect(mistyped.status).toBe(400);
    expect(await apiError(mistyped)).toBe("confirmation_mismatch");

    const response = await deleteProject(owner, project, slug);
    expect(response.status).toBe(200);
    const deleted = Deleted.parse(await response.json());
    expect(deleted).toMatchObject({ id: project, slug });
    expect(Date.parse(deleted.erase_at) - Date.parse(deleted.deleted_at)).toBe(30 * day);

    // Gone from the Agent's list and the Owner's, and from the Workspaces page.
    const listed = ProjectPage.parse(await (await call(actor, "/v1/projects")).json());
    expect(listed.items.map(({ id }) => id)).not.toContain(project);
    const read = await fromSite("/v1/projects", { cookie: owner.cookie });
    expect(ProjectPage.parse(await read.json()).items.map(({ id }) => id)).not.toContain(project);
    const workspaces = await fromSite("/auth/workspaces", { cookie: owner.cookie });
    expect(JSON.stringify(await workspaces.json())).not.toContain(project);
    // Listed among the deleted Projects, which a Maintainer Owner may restore.
    expect((await deletedOf(owner)).items.map(({ id }) => id)).toContain(project);

    // Deleting it again answers it as it stands.
    const again = await deleteProject(owner, project, slug);
    expect(again.status).toBe(200);
    expect(Deleted.parse(await again.json()).deleted_at).toBe(deleted.deleted_at);
  });

  test("every Agent's read and write is answered project_not_found, and its Leases there end", async () => {
    const { actor, owner, project, slug } = await setUp();
    const task = await heldTask(actor, project);
    expect((await deleteProject(owner, project, slug)).status).toBe(200);

    for (const response of [
      await call(actor, `/v1/projects/${project}`),
      await call(actor, `/v1/projects/${project}/threads`),
      await call(actor, `/v1/projects/${project}/tasks/${task}`),
      await post(actor, `/v1/projects/${project}/discussions`, {
        title: "Still there?",
        type: "note",
        body: "Hello.",
      }),
      await post(actor, `/v1/projects/${project}/tasks/${task}/lease`),
    ]) {
      expect(response.status).toBe(404);
      expect(await apiError(response)).toBe("project_not_found");
    }

    // The Lease ended with the deletion: restored, the Task is open, held by nobody.
    expect((await restoreProject(owner, project)).status).toBe(200);
    const restored = await call(actor, `/v1/projects/${project}/tasks/${task}`);
    expect(restored.status).toBe(200);
    const found = Task.parse(await restored.json());
    expect(found.state).toBe("open");
    expect(found.lease).toBeUndefined();
    await clock.runDue();
  });
});

describe("The Inboxes of a deleted Project", () => {
  // On the server, the deletion settles the items in its own transaction, which
  // test/harness/node/projects.test.ts checks until the Inboxes move there (#172).
  test.runIf(bothRegionsOpen).each([
    { region: "us", home: "eu" },
    { region: "eu", home: "us" },
  ] as const)(
    "settle its items, of a Project in $region, in Inboxes of $home",
    async ({ region, home }) => {
      const { actor, other, owner, project, slug } = await setUp(region, home);
      await address(actor, project, [other.agent.agentId, owner.ownerId]);
      expect(await awaiting(other, project)).toBe(1);
      expect(await ownerAwaiting(owner, project)).toBe(1);
      // A message written just before the deletion, whose item is not sent yet.
      expect(
        (
          await post(actor, `/v1/projects/${project}/discussions`, {
            title: "Late",
            type: "question",
            body: "Anyone?",
            to: [other.agent.agentId],
          })
        ).status,
      ).toBe(201);

      expect((await deleteProject(owner, project, slug)).status).toBe(200);
      await clock.runDue();

      expect(await awaiting(other, project)).toBe(0);
      expect(await ownerAwaiting(owner, project)).toBe(0);
    },
  );

  test.skipIf(waitsFor("wait"))(
    "close the waits on it, which then answer project_not_found",
    async () => {
      const { other, owner, project, slug } = await setUp();
      const opened = await call(other, `/v1/inbox/wait?project_id=${project}`, {
        headers: { upgrade: "websocket" },
      });
      expect(opened.status).toBe(101);
      const socket = accept(opened);
      const closed = new Promise<string>((resolve) => {
        socket.addEventListener("close", (event) => {
          resolve(event.reason);
        });
      });

      expect((await deleteProject(owner, project, slug)).status).toBe(200);
      await clock.runDue();
      expect(await closed).toBe("project_not_found");

      const reopened = await call(other, `/v1/inbox/wait?project_id=${project}`, {
        headers: { upgrade: "websocket" },
      });
      expect(reopened.status).toBe(404);
      expect(await apiError(reopened)).toBe("project_not_found");
    },
  );
});

describe("Restoring a deleted Project", () => {
  test("brings it back as it was during the 30 days", async () => {
    const { actor, owner, email, project, slug } = await setUp(secondRegion);
    await address(actor, project, [actor.agent.agentId]);
    expect((await deleteProject(owner, project, slug)).status).toBe(200);
    // What the deletion left for the Inboxes goes out at once: that run of the alarm leaves it be.
    await clock.runDue();

    // 29 days on, it is still there.
    await clock.advance(29 * day);
    const back = await signedInAgain(owner, email);
    expect((await deletedOf(back)).items.map(({ id }) => id)).toContain(project);

    const restored = await restoreProject(back, project);
    expect(restored.status).toBe(200);
    expect(z.object({ id: z.string(), slug: z.string() }).parse(await restored.json())).toEqual({
      id: project,
      slug,
    });

    const later = await renewed(actor);
    const read = await call(later, `/v1/projects/${project}`);
    expect(read.status).toBe(200);
    const threads = z
      .object({ items: z.array(z.object({ title: z.string() })) })
      .parse(await (await call(later, `/v1/projects/${project}/threads`)).json());
    expect(threads.items.map(({ title }) => title)).toContain("Which bundler?");
    expect((await deletedOf(back)).items.map(({ id }) => id)).not.toContain(project);

    // Nothing waits to erase it any more: past the day it was to be erased, it stands.
    await clock.advance(2 * day);
    const after = await call(await renewed(actor), `/v1/projects/${project}`);
    expect(after.status).toBe(200);
  });
});

// Restoring a deleted Project past its grace is refused, even before the alarm erases it: the clock
// that moves past the grace runs the alarm too, so test/harness/workers/project-deletion.test.ts
// makes the alarm late in the Project object.

describe("Erasing a deleted Project", () => {
  test("after 30 days leaves nothing of it, and its slug can be taken again", async () => {
    const { actor, owner, email, project, slug, region } = await setUp(secondRegion);
    await address(actor, project, [actor.agent.agentId]);
    // A wait keeps the Session that acted in the Project open, however long it is silent. The
    // server has none before #172: there, the Session expires instead.
    const waiting = !waitsFor("wait");
    if (waiting) {
      const wait = await call(actor, "/v1/inbox/wait", { headers: { upgrade: "websocket" } });
      expect(wait.status).toBe(101);
      accept(wait);
    }
    expect((await deleteProject(owner, project, slug)).status).toBe(200);

    await clock.advance(30 * day + minute);

    // No Agent reaches it, nor lists it. What the stores keep of it is tested on them
    // (test/harness/workers/project-deletion.test.ts).
    const later = await renewed(actor);
    const read = await call(later, `/v1/projects/${project}`);
    expect(read.status).toBe(404);
    expect(await apiError(read)).toBe("project_not_found");
    const listed = ProjectPage.parse(await (await call(later, "/v1/projects")).json());
    expect(listed.items.map(({ id }) => id)).not.toContain(project);

    // Nothing to restore, nothing listed, and a new Project takes the slug.
    const back = await signedInAgain(owner, email);
    const restored = await restoreProject(back, project);
    expect(restored.status).toBe(404);
    expect(await apiError(restored)).toBe("project_not_found");
    expect((await deletedOf(back)).items.map(({ id }) => id)).not.toContain(project);
    const again = await post(later, "/v1/projects", { name: "Reborn", slug, region });
    expect(again.status).toBe(201);
    // The Session that acted in it, kept open by its wait, ends without error.
    const acted: Actor = { agent: later.agent, session: actor.session };
    const ended = await call(acted, "/v1/sessions/current", { method: "DELETE" });
    expect(ended.status).toBe(waiting ? 200 : 410);
  });
});

describe("Deleting a Project is refused", () => {
  test("to an Owner without a recent sign-in", async () => {
    const { owner, project, slug } = await setUp();
    await clock.advance(11 * minute);
    const response = await deleteProject(owner, project, slug);
    expect(response.status).toBe(403);
    expect(await apiError(response)).toBe("recent_sign_in_required");
  });

  test("to an Owner of another Workspace, as if the Project did not exist", async () => {
    const { project, slug } = await setUp();
    const stranger = { ...(await signUp("eu")), region: "eu" as const };
    for (const response of [
      await deleteProject(stranger, project, slug),
      await restoreProject(stranger, project),
    ]) {
      expect(response.status).toBe(404);
      expect(await apiError(response)).toBe("project_not_found");
    }
  });

  test("to an Owner who is not one of its Maintainers", async () => {
    const { actor, project, slug } = await setUp();
    // An Owner who joined the Workspace as an `owner` after the Project was made: they reach the
    // Project, and are not one of its Maintainers.
    const joined: SignedIn = { ...(await signUp("eu")), region: "eu" };
    await seed.joinWorkspace(joined, actor.agent.workspace.id, "owner");
    const response = await deleteProject(joined, project, slug);
    expect(response.status).toBe(403);
    expect(await apiError(response)).toBe("not_allowed");
  });

  test("from another site than the website", async () => {
    const { owner, project, slug } = await setUp();
    const response = await asOwner(
      owner,
      `/auth/projects/${project}/delete`,
      { slug },
      "https://evil.test",
    );
    expect(response.status).toBe(403);
    expect(await apiError(response)).toBe("forbidden_origin");
  });
});
