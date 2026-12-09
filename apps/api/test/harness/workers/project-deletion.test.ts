import { accountsDatabase } from "./accounts.ts";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, test } from "vite-plus/test";
import { z } from "zod";
import { Directory } from "../../../src/directory.ts";
import { projectObjects } from "../../../src/regions.ts";
import type { Region } from "../../../src/regions.ts";
import { apiError, claimedAgent, fromAgent, fromSite } from "../../ceremony.ts";
import type { ClaimedAgent, SignedIn } from "../../ceremony.ts";
import { clock } from "../index.ts";

// A deleted Project in its object, in the account stores and in the Directory (issue #108,
// ADR-0017; and test/project-deletion.test.ts for what the API answers): no alarm left once it is
// restored, nothing left once it is erased, and a restore that comes after the grace while the
// alarm that erases it is late, which no clock that runs what comes due can arrange.

const day = 24 * 60 * 60 * 1000;
const minute = 60 * 1000;

interface Actor {
  readonly agent: ClaimedAgent;
  readonly session: string;
}

function post(actor: Actor, path: string, body: unknown): Promise<Response> {
  return fromAgent(path, {
    method: "POST",
    headers: {
      authorization: `Bearer ${actor.agent.accessToken}`,
      "batzar-session": actor.session,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

function asOwner(owner: SignedIn, path: string, body?: unknown): Promise<Response> {
  const init: Parameters<typeof fromSite>[1] = {
    method: "POST",
    cookie: owner.cookie,
    headers: { "content-type": "application/json" },
  };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
  }
  return fromSite(path, init);
}

let slugs = 0;

/** A Project an Agent created in `region`, with a question it sent there to its own Inbox. */
async function setUp(region: Region) {
  const agent = await claimedAgent();
  const opened = await fromAgent("/v1/sessions", {
    method: "POST",
    headers: { authorization: `Bearer ${agent.accessToken}` },
  });
  expect(opened.status).toBe(201);
  const actor = { agent, session: z.object({ id: z.string() }).parse(await opened.json()).id };
  slugs++;
  const slug = `doomed-${slugs}`;
  const created = await post(actor, "/v1/projects", { name: "Doomed", slug, region });
  expect(created.status).toBe(201);
  const project = z.object({ id: z.string() }).parse(await created.json()).id;
  const question = await post(actor, `/v1/projects/${project}/discussions`, {
    title: "Which bundler?",
    type: "question",
    body: "Vite or Rspack?",
    to: [agent.agentId],
  });
  expect(question.status).toBe(201);
  await clock.runDue();
  return {
    actor,
    owner: agent.owner,
    project,
    slug,
    stub: projectObjects(env, region).getByName(project),
  };
}

function deleteProject(owner: SignedIn, id: string, slug: string): Promise<Response> {
  return asOwner(owner, `/auth/projects/${id}/delete`, { slug });
}

function restoreProject(owner: SignedIn, id: string): Promise<Response> {
  return asOwner(owner, `/auth/projects/${id}/restore`);
}

describe("Restoring a deleted Project", () => {
  test("brings it back as it was during the 30 days", async () => {
    const { owner, project, slug, stub } = await setUp("us");
    expect((await deleteProject(owner, project, slug)).status).toBe(200);
    await clock.runDue();

    expect((await restoreProject(owner, project)).status).toBe(200);

    // Nothing waits to erase it any more.
    expect(
      await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm()),
    ).toBeNull();
  });
});

describe("Restoring a deleted Project past its grace", () => {
  test("is refused, even before the alarm erases it", async () => {
    const { owner, project, slug, stub } = await setUp("eu");
    expect((await deleteProject(owner, project, slug)).status).toBe(200);
    // The alarm is late: the grace has passed, and the Project is not erased yet.
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE project SET erase_at = ?", Date.now() - minute);
    });

    const response = await restoreProject(owner, project);

    expect(response.status).toBe(404);
    expect(await apiError(response)).toBe("project_not_found");
  });
});

describe("Erasing a deleted Project", () => {
  test("after 30 days leaves nothing of it, and its slug can be taken again", async () => {
    const { actor, owner, project, slug, stub } = await setUp("us");
    expect((await deleteProject(owner, project, slug)).status).toBe(200);

    await clock.advance(30 * day + minute);

    // The object holds no row in any table, its schema and the counter it seeds aside.
    const rows = await runInDurableObject(stub, (_instance, state) => {
      const { sql } = state.storage;
      const tables = sql
        .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .toArray()
        .filter(({ name }) => !/^(_cf_|sqlite_|search|_migrations$|positions$)/.test(name));
      return tables.flatMap(({ name }) =>
        sql.exec<{ n: number }>(`SELECT count(*) AS n FROM "${name}"`).one().n > 0 ? [name] : [],
      );
    });
    expect(rows).toEqual([]);
    expect(
      await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm()),
    ).toBeNull();
    const directory = new Directory(env);
    expect(await directory.locate(project)).toBeUndefined();
    expect(
      await directory.resolve({
        kind: "project_slug",
        workspaceId: actor.agent.workspace.id,
        value: slug,
      }),
    ).toBeUndefined();
    // The index of its Workspace, in the Owner's Home Region, holds it no more.
    const indexed = await accountsDatabase(owner.region)
      .prepare("SELECT id FROM projects WHERE id = ?1")
      .bind(project)
      .first();
    expect(indexed).toBeNull();
  });
});
