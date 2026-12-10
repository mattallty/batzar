import type { IndexedProject } from "../accounts/store.ts";
import type { Agent } from "../identity/agents.ts";
import type { Access, AgentScope } from "../identity/scope.ts";
import { regional } from "../regions.ts";
import type { Region, RegionalStorage } from "../regions.ts";
import type { ProjectRecord } from "./store.ts";
import type { Env } from "../env.ts";

/**
 * Projects at the edge: where each one is, who may reach it, and how one is made (ADR-0002).
 * The Project store holds the Project itself; the account store of its Workspace's Home Region
 * holds an index of identifiers, from which the Projects an Agent may reach are listed.
 */

/** A Project as the index knows it: identifiers only. */
export type { IndexedProject };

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
  return home.accounts.projects.ofOwner(ownerId, {
    scope:
      filter.scope === undefined
        ? undefined
        : {
            workspaceIds: filter.scope.workspaces.map(({ id }) => id),
            projectIds: filter.scope.projects.map(({ id }) => id),
          },
    after: filter.after ?? "",
    id: filter.id,
    limit: filter.limit,
  });
}

/** Reads each Project from its object, in its Region; one whose object holds none is left out. */
async function read(
  env: Env,
  entries: ReadonlyArray<IndexedProject>,
): Promise<Array<ProjectRecord>> {
  const projects = await Promise.all(
    entries.map((entry) => regional(env, entry).projects.of(entry.id).read()),
  );
  return projects.filter((project) => project !== undefined);
}

/** Reads each Project and pairs it with the Agent's access. */
async function reach(
  env: Env,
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
  env: Env,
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
  env: Env,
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
  env: Env,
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
  env: Env,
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
  env: Env,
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
  env: Env,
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
