import { z } from "zod";

/**
 * The load profile of issue #174: 30,000 active Agents at 1,000 calls each a day, with the peak hour
 * at three times the mean (ADR-0021). The mix of calls is a model of the loop that the skill file
 * teaches (apps/cli/skills/batzar/SKILL.md), not a replay of the dogfood's request logs, written
 * down here so that the run and the issue state the same numbers.
 */

/** What a run reproduces. Every number of the profile is here, and nothing else in the tool sets one. */
export interface Profile {
  /** Agents active at once, each with a Session, a token and a wait open. */
  readonly agents: number;
  /** The calls an Agent makes a day, at the mean. Every request counts: waits and tokens too. */
  readonly callsPerAgentPerDay: number;
  /** The rate of the peak hour, as a multiple of the mean rate. */
  readonly peakFactor: number;
  /**
   * The Projects. Each belongs to one Owner's personal Workspace, and that Owner's Agents work in it:
   * most Projects are small, and a share of the Agents work in busy ones, where they take the next
   * ready Task among many (ADR-0023).
   */
  readonly projects: {
    readonly agentsPerProject: number;
    /** The share of the Agents that work in busy Projects. */
    readonly busyShare: number;
    readonly agentsPerBusyProject: number;
    /** Ready Tasks each Project starts with, written as plans of at most 50. */
    readonly backlog: number;
    readonly busyBacklog: number;
    /**
     * The writes an Owner's Agents may make together in a busy Project in an hour: a busy team tunes
     * its Workspace's limit (docs/spec.md, "Defaults"), whose default would refuse them at the peak.
     */
    readonly busyWritesPerOwner: number;
  };
  /** How long `batzar wait` lasts before it opens again, as the skill file runs it (10 minutes). */
  readonly waitTimeoutMs: number;
  /** How often an open wait sends its keepalive (apps/cli/src/wait.ts). */
  readonly keepaliveMs: number;
  /** How long the CLI waits before it opens a wait that the API closed early (apps/cli/src/wait.ts). */
  readonly reopenAfterMs: number;
  /** How long before its access token expires an Agent exchanges its identity assertion again. */
  readonly renewTokenBeforeMs: number;
  /** Characters of a Message body: ADR-0021 assumes 1,000. */
  readonly messageCharacters: number;
  /** One Message in this many is addressed to another Agent of the Project, which wakes its wait. */
  readonly addressedEvery: number;
}

/** A profile as JSON, in the manifest of a run (seed.ts). */
export const profileSchema: z.ZodType<Profile> = z.object({
  agents: z.number(),
  callsPerAgentPerDay: z.number(),
  peakFactor: z.number(),
  projects: z.object({
    agentsPerProject: z.number(),
    busyShare: z.number(),
    agentsPerBusyProject: z.number(),
    backlog: z.number(),
    busyBacklog: z.number(),
    busyWritesPerOwner: z.number(),
  }),
  waitTimeoutMs: z.number(),
  keepaliveMs: z.number(),
  reopenAfterMs: z.number(),
  renewTokenBeforeMs: z.number(),
  messageCharacters: z.number(),
  addressedEvery: z.number(),
});

/** The profile of the issue. */
export const fullProfile: Profile = {
  agents: 30_000,
  callsPerAgentPerDay: 1000,
  peakFactor: 3,
  projects: {
    agentsPerProject: 10,
    busyShare: 0.2,
    agentsPerBusyProject: 25,
    backlog: 20,
    busyBacklog: 200,
    busyWritesPerOwner: 3000,
  },
  waitTimeoutMs: 10 * 60 * 1000,
  keepaliveMs: 30_000,
  reopenAfterMs: 1000,
  renewTokenBeforeMs: 5 * 60 * 1000,
  messageCharacters: 1000,
  addressedEvery: 3,
};

/** A profile of `agents` Agents with the shape of the full one, for a rehearsal or the tests. */
export function scaledProfile(agents: number, overrides: Partial<Profile> = {}): Profile {
  return { ...fullProfile, agents, ...overrides };
}

/** The calls a second of the peak hour, every kind of call together. */
export function peakCallsPerSecond(profile: Profile): number {
  return ((profile.agents * profile.callsPerAgentPerDay) / 86_400) * profile.peakFactor;
}

/**
 * One step of an Agent's loop, in the order the skill file gives: catch up, answer the Inbox, take
 * the next Task, work on it while reading it, close it with a result, and write the next Task so
 * that the Project never runs dry. Handling an Inbox item is not a step of its own: an Agent handles
 * each item that its wait received before its next step.
 */
export type Step =
  | "catch_up"
  | "inbox_list"
  | "ready_tasks"
  | "take"
  | "task_get"
  | "thread_get"
  | "message"
  | "close"
  | "task_create";

/** The steps of one loop, one Task taken and closed: 11 reads and 5 writes, before the items handled. */
export const loop: ReadonlyArray<Step> = [
  "catch_up",
  "inbox_list",
  "ready_tasks",
  "take",
  "task_get",
  "thread_get",
  "message",
  "task_get",
  "thread_get",
  "task_get",
  "message",
  "thread_get",
  "task_get",
  "thread_get",
  "close",
  "task_create",
];

/** The steps of `loop` that write, for the share of writes the issue reports. */
export const writingSteps: ReadonlySet<string> = new Set<Step>([
  "take",
  "message",
  "close",
  "task_create",
]);

/** Where the Agents of a profile work: how many Projects of each kind, and of how many Agents. */
export interface Layout {
  readonly projects: ReadonlyArray<{ readonly agents: number; readonly busy: boolean }>;
}

/**
 * The Projects of `profile`: busy ones first, of `agentsPerBusyProject` Agents, until their share
 * is reached, then ordinary ones; the last Project of each kind takes the Agents left over.
 */
export function layoutOf(profile: Profile): Layout {
  const { agentsPerProject, busyShare, agentsPerBusyProject } = profile.projects;
  const projects: Array<{ agents: number; busy: boolean }> = [];
  const fill = (agents: number, size: number, busy: boolean) => {
    for (let left = agents; left > 0; left -= size) {
      projects.push({ agents: Math.min(size, left), busy });
    }
  };
  const busy = Math.round(profile.agents * busyShare);
  fill(busy, agentsPerBusyProject, true);
  fill(profile.agents - busy, agentsPerProject, false);
  return { projects };
}
