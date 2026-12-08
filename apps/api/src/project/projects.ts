import { Directory } from "../directory.ts";
import type { PublishedName } from "../directory.ts";
import { newId } from "../ids.ts";
import type { Agent } from "../identity/agents.ts";
import type { Access, AgentScope } from "../identity/scope.ts";
import { isRegion, regional } from "../regions.ts";
import type { Located, Region, RegionalStorage } from "../regions.ts";
import { workspaceLimits } from "../owners/workspace-limits.ts";
import type { ProjectRecord, WorkspaceLimits } from "./object.ts";
import type { ReviewPolicy } from "./review-policy.ts";

/**
 * Projects at the edge: where each one is, who may reach it, and how one is made (ADR-0002).
 * The Project object holds the Project itself; the account store of its Workspace's Home Region
 * holds an index of identifiers, from which the Projects an Agent may reach are listed.
 */

/** A Project as the index knows it: identifiers only. */
export interface IndexedProject extends Located {
  readonly workspaceId: string;
  readonly slug: string;
}

/** A Project an Agent or an Owner may reach, with what they may do there. */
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
 * The Projects of the Workspaces an Owner belongs to, ordered by identifier: those after `after`,
 * the one named `id`, at most `limit`, and, given a scope, only those it names by Workspace or by
 * Project. In the private alpha every Workspace is in its Owner's Home Region, whose account store
 * `home` is.
 */
export async function indexed(
  home: RegionalStorage,
  ownerId: string,
  filter: { scope?: AgentScope; after?: string; id?: string; limit?: number } = {},
): Promise<Array<IndexedProject>> {
  const { results } = await home.accounts
    .prepare(
      `SELECT id, workspace_id, slug, region FROM projects
       WHERE EXISTS (
           SELECT 1 FROM workspace_members
           WHERE workspace_members.workspace_id = projects.workspace_id AND workspace_members.owner_id = ?1
         )
         AND (
           ?2 IS NULL
           OR workspace_id IN (SELECT value FROM json_each(?2))
           OR id IN (SELECT value FROM json_each(?3))
         )
         AND id > ?4
         AND (?5 IS NULL OR id = ?5)
       ORDER BY id
       LIMIT ?6`,
    )
    .bind(
      ownerId,
      filter.scope === undefined
        ? null
        : JSON.stringify(filter.scope.workspaces.map(({ id }) => id)),
      JSON.stringify(filter.scope?.projects.map(({ id }) => id) ?? []),
      filter.after ?? "",
      filter.id ?? null,
      filter.limit ?? -1,
    )
    .all<IndexRow>();
  return results.map(fromRow);
}

/** Reads each Project from its object, in its Region; one whose object holds none is left out. */
async function read(
  env: Cloudflare.Env,
  entries: ReadonlyArray<IndexedProject>,
): Promise<Array<ProjectRecord>> {
  const projects = await Promise.all(
    entries.map((entry) => regional(env, entry).projects.getByName(entry.id).read()),
  );
  return projects.filter((project) => project !== undefined);
}

/** Reads each Project and pairs it with the Agent's access. */
async function reach(
  env: Cloudflare.Env,
  agent: Agent,
  entries: ReadonlyArray<IndexedProject>,
): Promise<Array<ReachedProject>> {
  return (await read(env, entries)).flatMap((project) => {
    const access = accessTo(agent.scope, project);
    return access === undefined ? [] : [{ project, access }];
  });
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
  const entries = await indexed(home, agent.ownerId, {
    scope: agent.scope,
    after: page.after,
    limit: page.limit + 1,
  });
  const shown = entries.slice(0, page.limit);
  return {
    items: await reach(env, agent, shown),
    more: entries.length > page.limit,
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
  const entries = await indexed(home, agent.ownerId, { scope: agent.scope, id, limit: 1 });
  const [reached] = await reach(env, agent, entries);
  return reached;
}

/**
 * One page of the Projects an Owner reads on the website: those of every Workspace they belong
 * to. An Owner reads them and writes nothing through the API before M2. `home` is the account
 * store of the Owner's Home Region.
 */
export async function projectsForOwner(
  env: Cloudflare.Env,
  home: RegionalStorage,
  ownerId: string,
  page: { after?: string; limit: number },
): Promise<{ items: Array<ReachedProject>; more: boolean; last: string | undefined }> {
  const entries = await indexed(home, ownerId, { after: page.after, limit: page.limit + 1 });
  const shown = entries.slice(0, page.limit);
  return {
    items: (await read(env, shown)).map((project) => ({ project, access: "read" })),
    more: entries.length > page.limit,
    last: shown.at(-1)?.id,
  };
}

/** One Project, if it belongs to a Workspace of the Owner. */
export async function projectForOwner(
  env: Cloudflare.Env,
  home: RegionalStorage,
  ownerId: string,
  id: string,
): Promise<ReachedProject | undefined> {
  const [project] = await read(env, await indexed(home, ownerId, { id, limit: 1 }));
  return project === undefined ? undefined : { project, access: "read" };
}

/** The identifiers of the Projects of an Owner's Workspaces, from the index alone. */
export async function projectIdsOfOwner(
  home: RegionalStorage,
  ownerId: string,
): Promise<Array<string>> {
  return (await indexed(home, ownerId)).map(({ id }) => id);
}

/** The Projects of an Owner's Workspaces, for the claim page: identifier, slug and name. */
export async function projectsOfOwner(
  env: Cloudflare.Env,
  home: RegionalStorage,
  ownerId: string,
): Promise<Array<{ id: string; slug: string; name: string }>> {
  return (await projectsByWorkspace(env, home, ownerId)).map(({ id, slug, name }) => ({
    id,
    slug,
    name,
  }));
}

/** The Projects of an Owner's Workspaces, for the Workspaces page: with their Region and Workspace. */
export async function projectsByWorkspace(
  env: Cloudflare.Env,
  home: RegionalStorage,
  ownerId: string,
): Promise<
  Array<{ id: string; slug: string; name: string; region: Region; workspace_id: string }>
> {
  return (await read(env, await indexed(home, ownerId))).map(
    ({ id, slug, name, region, workspaceId }) => ({
      id,
      slug,
      name,
      region,
      workspace_id: workspaceId,
    }),
  );
}

export interface NewProject {
  /**
   * The identifier to give it, when an earlier attempt to make the same Project may have begun:
   * the steps that attempt completed are then found done rather than taken.
   */
  readonly id?: string;
  /** The Workspace, in the account store `home` of its Home Region. */
  readonly workspaceId: string;
  readonly home: RegionalStorage;
  readonly slug: string;
  readonly name: string;
  readonly region: Region;
  /** Who reviews the results of its Tasks, and how (ADR-0019). */
  readonly review: ReviewPolicy;
  /** The Agent that makes it, and its Owner: the first Maintainers. */
  readonly agent: Agent;
}

/** Whether the index of `made`'s Workspace gives its slug to the Project `id`. */
async function isIndexedAs(made: NewProject, id: string): Promise<boolean> {
  const row = await made.home.accounts
    .prepare("SELECT id FROM projects WHERE workspace_id = ?1 AND slug = ?2")
    .bind(made.workspaceId, made.slug)
    .first<{ id: string }>();
  return row?.id === id;
}

/**
 * Makes a Project: its identifier and slug in the Directory, which keeps the slug unique in its
 * Workspace; then its object, in the jurisdiction of its Region; then its entry in the index of
 * its Workspace, last, so that no list shows a Project half made. A step that fails undoes the
 * ones before it. Returns `slug_taken` when the Workspace already has a Project with that slug.
 * Every step can be made again for the same identifier, so that a retry completes a Project an
 * earlier attempt left half made, or finds it made.
 */
export async function createProject(
  env: Cloudflare.Env,
  made: NewProject,
  now: number = Date.now(),
): Promise<ProjectRecord | "slug_taken"> {
  const id = made.id ?? newId("prj", now);
  const located = { id, region: made.region } satisfies Located;
  const name: PublishedName = {
    kind: "project_slug",
    workspaceId: made.workspaceId,
    value: made.slug,
  };
  const directory = new Directory(env);
  const object = regional(env, located).projects.getByName(id);
  // Undoes what was written. When that fails too, it throws, so that the failure is seen rather
  // than a slug left taken for good.
  const undo = async () => {
    const results = await Promise.allSettled([object.destroy(), directory.withdraw(name, id)]);
    const failures: Array<unknown> = results.flatMap((result): Array<unknown> =>
      result.status === "rejected" ? [result.reason as unknown] : [],
    );
    if (failures.length > 0) {
      throw new AggregateError(failures, `Could not undo the creation of the Project ${id}.`);
    }
  };
  const workspace = await limitsOfWorkspace(made);
  let project: ProjectRecord;
  try {
    await directory.record(located);
    if (!(await directory.publish(name, id))) {
      await directory.withdraw(name, id);
      return "slug_taken";
    }
    project = await object.create(
      {
        id,
        workspaceId: made.workspaceId,
        slug: made.slug,
        name: made.name,
        region: made.region,
        visibility: "private",
        createdAt: now,
        maintainers: [made.agent.ownerId, made.agent.id],
        review: made.review,
      },
      workspace,
    );
    const indexed = await made.home.accounts
      .prepare(
        "INSERT INTO projects (id, workspace_id, slug, region) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (workspace_id, slug) DO NOTHING",
      )
      .bind(id, made.workspaceId, made.slug, made.region)
      .run();
    if (indexed.meta.changes !== 1 && !(await isIndexedAs(made, id))) {
      await undo();
      return "slug_taken";
    }
  } catch (error) {
    await undo().catch(() => undefined);
    throw error;
  }
  // A change of the Workspace's limits made before the Project was indexed was not pushed to it:
  // the Project takes it now. One made after was, and the newest version stays either way.
  const latest = await limitsOfWorkspace(made);
  if (latest.version === workspace.version) {
    return project;
  }
  await object.followWorkspace(latest);
  return (await object.read()) ?? project;
}

/** The limits `made`'s Workspace set for its Projects. */
async function limitsOfWorkspace(made: NewProject): Promise<WorkspaceLimits> {
  return (await workspaceLimits(made.home, made.workspaceId)) ?? { limits: {}, version: 0 };
}
