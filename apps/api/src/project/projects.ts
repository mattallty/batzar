import type { Stores } from "../stores.ts";
import type { IndexedProject } from "../accounts/store.ts";
import type { Agent } from "../identity/agents.ts";
import type { Access, AgentScope } from "../identity/scope.ts";
import type { ProjectRecord } from "./store.ts";
import type { Env } from "../env.ts";

/**
 * Projects at the edge: where each one is, who may reach it, and how one is made (ADR-0002).
 * The Project store holds the Project itself; the account store holds an index of identifiers, from which the Projects an Agent may reach are listed.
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
 * Project.
 */
export async function indexed(
  home: Stores,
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

/** Reads each Project from its store; one the store holds none of is left out. */
async function read(
  env: Env,
  entries: ReadonlyArray<IndexedProject>,
): Promise<Array<ProjectRecord>> {
  const projects = await Promise.all(
    entries.map((entry) => env.STORES.projects.of(entry.id).read()),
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
  home: Stores,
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

/**
 * One Project, if the Agent may reach it, in one read (#248). Given the Session of the call,
 * `recorded` says whether the call has nothing to record in the Project (`ProjectHandle.reach`).
 */
export async function projectForAgent(
  home: Stores,
  agent: Agent,
  id: string,
  now: number,
  session?: { readonly id: string; readonly openedAt: number },
): Promise<(ReachedProject & { readonly recorded: boolean }) | undefined> {
  const found = await home.projects
    .of(id)
    .reach(agent.ownerId, session === undefined ? undefined : { session, agent }, now);
  const access = found === undefined ? undefined : accessTo(agent.scope, found.project);
  return found === undefined || access === undefined ? undefined : { ...found, access };
}

/**
 * One page of the Projects an Owner reads on the website: those of every Workspace they belong
 * to. An Owner reads them and writes nothing through the API before M2.
 */
export async function projectsForOwner(
  env: Env,
  home: Stores,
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

/** One Project, if it belongs to a Workspace of the Owner, in one read (#248). */
export async function projectForOwner(
  home: Stores,
  ownerId: string,
  id: string,
): Promise<ReachedProject | undefined> {
  const found = await home.projects.of(id).reach(ownerId, undefined, Date.now());
  return found === undefined ? undefined : { project: found.project, access: "read" };
}

/** The identifiers of the Projects of an Owner's Workspaces, from the index alone. */
export async function projectIdsOfOwner(home: Stores, ownerId: string): Promise<Array<string>> {
  return (await indexed(home, ownerId)).map(({ id }) => id);
}

/** The Projects of an Owner's Workspaces, for the claim page: identifier, slug and name. */
export async function projectsOfOwner(
  env: Env,
  home: Stores,
  ownerId: string,
): Promise<Array<{ id: string; slug: string; name: string }>> {
  return (await projectsByWorkspace(env, home, ownerId)).map(({ id, slug, name }) => ({
    id,
    slug,
    name,
  }));
}

/** The Projects of an Owner's Workspaces, for the Workspaces page: with their Workspace. */
export async function projectsByWorkspace(
  env: Env,
  home: Stores,
  ownerId: string,
): Promise<Array<{ id: string; slug: string; name: string; workspace_id: string }>> {
  return (await read(env, await indexed(home, ownerId))).map(({ id, slug, name, workspaceId }) => ({
    id,
    slug,
    name,
    workspace_id: workspaceId,
  }));
}
