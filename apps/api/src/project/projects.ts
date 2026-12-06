import { Directory } from "../directory.ts";
import type { PublishedName } from "../directory.ts";
import { newId } from "../ids.ts";
import type { Agent } from "../identity/agents.ts";
import type { AgentScope } from "../identity/scope.ts";
import { isRegion, regional } from "../regions.ts";
import type { Located, Region, RegionalStorage } from "../regions.ts";
import type { ProjectRecord } from "./object.ts";

/**
 * Projects at the edge: where each one is, who may reach it, and how one is made (ADR-0002).
 * The Project object holds the Project itself; the account store of its Workspace's Home Region
 * holds an index of identifiers, from which the Projects an Agent may reach are listed.
 */

export type Access = "read" | "write";

/** A Project as the index knows it: identifiers only. */
export interface IndexedProject extends Located {
  readonly workspaceId: string;
  readonly slug: string;
}

/** A Project an Agent may reach, with what it may do there. */
export interface ReachedProject {
  readonly project: ProjectRecord;
  readonly access: Access;
}

/** The most that a list of grants allows, or nothing when it is empty. */
function strongest(grants: AgentScope["workspaces"]): Access | undefined {
  if (grants.length === 0) {
    return undefined;
  }
  return grants.some((grant) => grant.access === "write") ? "write" : "read";
}

/** What an Agent may do in a Workspace its Owner belongs to, as the scope set at Claim narrows it. */
export function workspaceAccess(scope: AgentScope, workspaceId: string): Access | undefined {
  return strongest(scope.workspaces.filter((grant) => grant.id === workspaceId));
}

/**
 * What an Agent may do in a Project its Owner can reach, as the scope set at Claim narrows it
 * (ADR-0008): the most that a grant of its Workspace or of the Project itself allows, or nothing.
 */
export function accessTo(
  scope: AgentScope,
  project: Pick<IndexedProject, "id" | "workspaceId">,
): Access | undefined {
  return strongest([
    ...scope.workspaces.filter((grant) => grant.id === project.workspaceId),
    ...scope.projects.filter((grant) => grant.id === project.id),
  ]);
}

interface IndexRow {
  id: string;
  workspace_id: string;
  slug: string;
  region: string;
}

function fromRow(row: IndexRow): IndexedProject {
  if (!isRegion(row.region)) {
    throw new Error(`The Project ${row.id} is indexed in a Region this service does not know.`);
  }
  return { id: row.id, workspaceId: row.workspace_id, slug: row.slug, region: row.region };
}

/**
 * The Projects of an Owner's Workspaces that the scope names, by Workspace or by Project,
 * ordered by identifier, after `after`. In the private alpha every Workspace is in its Owner's
 * Home Region, whose account store `home` is.
 */
async function indexedForAgent(
  home: RegionalStorage,
  agent: Agent,
  page: { after?: string; limit: number; id?: string },
): Promise<Array<IndexedProject>> {
  const { results } = await home.accounts
    .prepare(
      `SELECT id, workspace_id, slug, region FROM projects
       WHERE EXISTS (
           SELECT 1 FROM workspace_members
           WHERE workspace_members.workspace_id = projects.workspace_id AND workspace_members.owner_id = ?1
         )
         AND (
           workspace_id IN (SELECT value FROM json_each(?2))
           OR id IN (SELECT value FROM json_each(?3))
         )
         AND id > ?4
         AND (?5 IS NULL OR id = ?5)
       ORDER BY id
       LIMIT ?6`,
    )
    .bind(
      agent.ownerId,
      JSON.stringify(agent.scope.workspaces.map(({ id }) => id)),
      JSON.stringify(agent.scope.projects.map(({ id }) => id)),
      page.after ?? "",
      page.id ?? null,
      page.limit,
    )
    .all<IndexRow>();
  return results.map(fromRow);
}

/** Reads each Project from its object, in its Region, and pairs it with the Agent's access. */
async function reach(
  env: Cloudflare.Env,
  agent: Agent,
  indexed: ReadonlyArray<IndexedProject>,
): Promise<Array<ReachedProject>> {
  const read = await Promise.all(
    indexed.map(async (entry) => {
      const access = accessTo(agent.scope, entry);
      const project = await regional(env, entry).projects.getByName(entry.id).read();
      return project === undefined || access === undefined ? undefined : { project, access };
    }),
  );
  return read.filter((reached) => reached !== undefined);
}

/**
 * One page of the Projects an Agent may reach, and whether more follow. `home` is the account
 * store of the Agent's Owner.
 */
export async function projectsForAgent(
  env: Cloudflare.Env,
  home: RegionalStorage,
  agent: Agent,
  page: { after?: string; limit: number },
): Promise<{ items: Array<ReachedProject>; more: boolean; last: string | undefined }> {
  const indexed = await indexedForAgent(home, agent, { after: page.after, limit: page.limit + 1 });
  const shown = indexed.slice(0, page.limit);
  return {
    items: await reach(env, agent, shown),
    more: indexed.length > page.limit,
    last: shown.at(-1)?.id,
  };
}

/** One Project, if the Agent may reach it. */
export async function projectForAgent(
  env: Cloudflare.Env,
  home: RegionalStorage,
  agent: Agent,
  id: string,
): Promise<ReachedProject | undefined> {
  const [reached] = await reach(env, agent, await indexedForAgent(home, agent, { id, limit: 1 }));
  return reached;
}

/** Whether an Owner is a Member of a Workspace stored in `storage`. */
export async function isMemberOf(
  storage: RegionalStorage,
  ownerId: string,
  workspaceId: string,
): Promise<boolean> {
  const row = await storage.accounts
    .prepare("SELECT 1 AS found FROM workspace_members WHERE workspace_id = ?1 AND owner_id = ?2")
    .bind(workspaceId, ownerId)
    .first<{ found: number }>();
  return row !== null;
}

/** The Projects of an Owner's Workspaces, for the claim page: identifier, slug and name. */
export async function projectsOfOwner(
  env: Cloudflare.Env,
  home: RegionalStorage,
  ownerId: string,
): Promise<Array<{ id: string; slug: string; name: string }>> {
  const { results } = await home.accounts
    .prepare(
      `SELECT id, workspace_id, slug, region FROM projects
       WHERE workspace_id IN (SELECT workspace_id FROM workspace_members WHERE owner_id = ?1)
       ORDER BY id`,
    )
    .bind(ownerId)
    .all<IndexRow>();
  const read = await Promise.all(
    results.map(fromRow).map(async (entry) => {
      const project = await regional(env, entry).projects.getByName(entry.id).read();
      return project === undefined
        ? undefined
        : { id: project.id, slug: project.slug, name: project.name };
    }),
  );
  return read.filter((project) => project !== undefined);
}

export interface NewProject {
  /** The Workspace, in the account store `home` of its Home Region. */
  readonly workspaceId: string;
  readonly home: RegionalStorage;
  readonly slug: string;
  readonly name: string;
  readonly region: Region;
  /** The Agent that makes it, and its Owner: the first Maintainers. */
  readonly agent: Agent;
}

/**
 * Makes a Project: its identifier and slug in the Directory, which keeps the slug unique in its
 * Workspace; then its object, in the jurisdiction of its Region; then its entry in the index of
 * its Workspace, last, so that no list shows a Project half made. A step that fails undoes the
 * ones before it. Returns `slug_taken` when the Workspace already has a Project with that slug.
 */
export async function createProject(
  env: Cloudflare.Env,
  made: NewProject,
  now: number = Date.now(),
): Promise<ProjectRecord | "slug_taken"> {
  const id = newId("prj", now);
  const located = { id, region: made.region } satisfies Located;
  const name: PublishedName = {
    kind: "project_slug",
    workspaceId: made.workspaceId,
    value: made.slug,
  };
  const directory = new Directory(env);
  const object = regional(env, located).projects.getByName(id);
  const undo = async () => {
    await Promise.allSettled([object.destroy(), directory.withdraw(name, id)]);
  };
  try {
    await directory.record(located);
    if (!(await directory.publish(name, id))) {
      await directory.withdraw(name, id);
      return "slug_taken";
    }
    const project = await object.create({
      id,
      workspaceId: made.workspaceId,
      slug: made.slug,
      name: made.name,
      region: made.region,
      visibility: "private",
      createdAt: now,
      maintainers: [made.agent.ownerId, made.agent.id],
    });
    const indexed = await made.home.accounts
      .prepare(
        "INSERT INTO projects (id, workspace_id, slug, region, created_at) VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT (workspace_id, slug) DO NOTHING",
      )
      .bind(id, made.workspaceId, made.slug, made.region, now)
      .run();
    if (indexed.meta.changes !== 1) {
      await undo();
      return "slug_taken";
    }
    return project;
  } catch (error) {
    await undo();
    throw error;
  }
}
