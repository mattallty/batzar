import type { ActiveSession } from "./projects.ts";
import { SessionPage, readAsOwner } from "./projects.ts";
import type { OwnedAgent, AgentsPage } from "./agents.ts";
import type { Api } from "../api.ts";
import type { z } from "zod";

/**
 * The Owner's home: the guided start while a step is left, then the dashboard (user story 112).
 * Every step ticks from what the API can see, through the reads the other pages make: the Owner's
 * Agents and the Projects they reach, from `GET /auth/agents`.
 */

/** Where the Owner stands in the guided start. */
export interface GuidedStart {
  /**
   * Whether an Agent of theirs reaches Batzar. The API sees neither an installation nor an Agent
   * not claimed yet, so this ticks with the Claim.
   */
  readonly connected: boolean;
  /** Whether the Owner has an Agent claimed and not revoked. */
  readonly claimed: boolean;
  /**
   * Whether the Owner, and so their Agents, is a Member of a Project: an Agent inherits its
   * Owner's membership.
   */
  readonly inProject: boolean;
  /** How many steps are done, out of three. */
  readonly done: number;
}

export function guidedStartOf(page: AgentsPage): GuidedStart {
  const claimed = page.agents.some((agent) => agent.revoked_at === null);
  const inProject = page.projects.length > 0;
  return {
    connected: claimed,
    claimed,
    inProject,
    done: [claimed, claimed, inProject].filter(Boolean).length,
  };
}

/** A Project on the dashboard, with the Sessions active in it. */
export interface ActiveProject {
  readonly id: string;
  readonly slug: string;
  readonly name: string;
  /** The Sessions active in it, `undefined` when they were not read or the API could not say. */
  readonly sessions: ReadonlyArray<z.infer<typeof ActiveSession>> | undefined;
  /** The latest call of a Session in it, if one is active. */
  readonly lastActivityAt: string | undefined;
  /** How many Leases its active Sessions hold. */
  readonly leases: number;
}

/** An Agent on the dashboard, with the Project it is at work in, if any. */
export interface AgentAtWork {
  readonly agent: OwnedAgent;
  /** A Project where a Session of the Agent is active. */
  readonly workingIn: { readonly id: string; readonly name: string } | undefined;
  readonly leases: number;
}

/**
 * How many Projects the dashboard asks about their Sessions, the first ones the API lists; past
 * them, a Project shows that its activity was not read. The API allows an Owner's
 * session 300 calls a minute (`requestsPerToken`), shared between its processes: with the session,
 * the Agents, the Inbox and its items, one load of the home stays near 20 calls, so that an Owner
 * may reload it.
 */
export const projectsAsked = 8;

/** How many rows each part of the dashboard shows before it leads to its page. */
export const rowsShown = 5;

/** The time of the latest call among `sessions`, if any. */
function latest(sessions: ReadonlyArray<z.infer<typeof ActiveSession>>): string | undefined {
  return sessions.reduce<string | undefined>(
    (found, { last_activity_at: at }) => (found === undefined || at > found ? at : found),
    undefined,
  );
}

/**
 * The Owner's Projects, the most recently active first, as their active Sessions tell (a Session
 * is active while it called within the last 30 minutes or holds a Lease). The Projects with no
 * active Session follow in the API's order.
 */
export async function activeProjects(
  api: Api,
  request: Request,
  projects: AgentsPage["projects"],
): Promise<Array<ActiveProject>> {
  const read = await Promise.all(
    projects.map(async (project, index): Promise<ActiveProject> => {
      let sessions: ActiveProject["sessions"];
      if (index < projectsAsked) {
        try {
          sessions = (
            await readAsOwner(
              api,
              request,
              `/v1/projects/${encodeURIComponent(project.id)}/sessions?limit=100`,
              SessionPage,
            )
          )?.items;
        } catch {
          sessions = undefined;
        }
      }
      return {
        ...project,
        sessions,
        lastActivityAt: sessions === undefined ? undefined : latest(sessions),
        leases: (sessions ?? []).reduce((count, session) => count + session.leases.length, 0),
      };
    }),
  );
  return read
    .map((project, index) => ({ project, index }))
    .sort(
      (a, b) =>
        (b.project.lastActivityAt ?? "").localeCompare(a.project.lastActivityAt ?? "") ||
        a.index - b.index,
    )
    .map(({ project }) => project);
}

/**
 * The Owner's Agents not revoked, the most recently active first, each with a Project where one of
 * its Sessions is active.
 */
export function agentsAtWork(
  agents: ReadonlyArray<OwnedAgent>,
  projects: ReadonlyArray<ActiveProject>,
): Array<AgentAtWork> {
  return agents
    .filter((agent) => agent.revoked_at === null)
    .sort((a, b) => (b.last_active_at ?? "").localeCompare(a.last_active_at ?? ""))
    .map((agent) => {
      const working = projects.filter((project) =>
        (project.sessions ?? []).some((session) => session.agent_id === agent.id),
      );
      const first = working[0];
      return {
        agent,
        workingIn: first === undefined ? undefined : { id: first.id, name: first.name },
        leases: working.reduce(
          (count, project) =>
            count +
            (project.sessions ?? [])
              .filter((session) => session.agent_id === agent.id)
              .reduce((held, session) => held + session.leases.length, 0),
          0,
        ),
      };
    });
}
