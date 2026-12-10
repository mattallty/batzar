/**
 * Tasks and Leases of a Project (ADR-0007), which the server keeps (src/server/tasks.ts). A Task
 * is a Thread that tracks a piece of work: it waits on its Dependencies, one Session at a time
 * holds it by Lease, and it closes on a `result` Message that carries evidence. A Lease is renewed
 * by its Session's calls in the Project and lapses after the Project's Lease timeout without one,
 * or when its Session ends. A call for help is the `blocker` Message the holder writes, and it
 * stands until the holder supersedes it or the Lease ends. When the Project's review policy is on,
 * a `result` sends the Task to `in_review`, where it keeps its Lease until a `review` by one of the
 * reviewers the policy names approves it or asks for changes (ADR-0019). Every change of a Task
 * moves it to the next position of the Project's order, so that a reader that goes on from its
 * cursor learns of it. Times are milliseconds since the epoch.
 */

import type { Author } from "./threads.ts";

/**
 * How long before it lapses a Lease's holder is warned, in its Inbox, that it is about to: the
 * same whatever the Project's Lease timeout, whose floor leaves at least as long before it.
 */
export const leaseWarning = 5 * 60 * 1000;

/** The most Dependencies a Task has; on the server, the most Tasks and questions it waits on. */
export const maxDependencies = 20;

/**
 * The gates a write sets on a Task (ADR-0023): a date before which it may not be leased, and
 * `question` Messages of the Project, addressed to someone, that must be answered first.
 */
export interface Gates {
  readonly notBefore?: number | undefined;
  readonly questions?: ReadonlyArray<string> | undefined;
}

/** A change of a Task's priority and gates (ADR-0023). */
export type TaskChange = {
  readonly priority?: Priority | undefined;
  /** A date to wait for, or `null` to lift the date it waits for. */
  readonly notBefore?: number | null | undefined;
  readonly questions?: ReadonlyArray<string> | undefined;
  readonly liftQuestions?: ReadonlyArray<string> | undefined;
};

/** One thing a Task still waits on (ADR-0023). */
export type Waiting =
  | { readonly kind: "task"; readonly id: string; readonly state: TaskState }
  | { readonly kind: "question"; readonly id: string }
  | { readonly kind: "date"; readonly at: number };

export const taskStates = ["open", "in_progress", "in_review", "done", "cancelled"] as const;
export type TaskState = (typeof taskStates)[number];

/**
 * How soon a ready Task should be taken (ADR-0023), most urgent first: ready Tasks are taken by
 * priority, then oldest first.
 */
export const priorities = ["urgent", "high", "normal", "low"] as const;
export type Priority = (typeof priorities)[number];

/** How many Tasks a plan creates at most, in one write (ADR-0023). */
export const maxPlan = 50;

/** How much of the body of its latest `progress` and `handoff` a Task shows. */
export const excerptLength = 280;

/** The latest Message of a type in a Task, with the start of its body. */
export interface Excerpt {
  readonly messageId: string;
  readonly authorId: string;
  readonly createdAt: number;
  readonly body: string;
  readonly truncated: boolean;
}

/**
 * Why a Lease lapsed, as its Task records it: `access_lost` when its Agent's Owner left the
 * Workspace or was removed from it (#95, the server only).
 */
export const lapseReasons = ["expired", "session_ended", "access_lost"] as const;
export type LapseReason = (typeof lapseReasons)[number];

/**
 * The Agent that takes, releases or closes a Task, in the Session that holds its Lease. The other
 * writes on a Task take an `Author`, an Owner in no Session included.
 */
export interface Actor extends Author {
  readonly sessionId: string;
  readonly ownerId: string;
}

export interface LeaseRecord {
  readonly sessionId: string;
  readonly agentId: string;
  readonly agentHandle: string;
  readonly takenAt: number;
  readonly expiresAt: number;
}

export interface TaskRecord {
  readonly id: string;
  readonly title: string;
  readonly state: TaskState;
  readonly authorId: string;
  readonly createdAt: number;
  readonly messageCount: number;
  readonly lastMessageAt: number;
  /** The position of its latest change in the Project's order. */
  readonly position: number;
  readonly changedAt: number;
  readonly dependsOn: ReadonlyArray<{ readonly id: string; readonly state: TaskState }>;
  /** Open, with no Dependency still open and no Lease. */
  readonly ready: boolean;
  readonly lease: LeaseRecord | undefined;
  /** The call for help standing on it: the holder's `blocker` Message. */
  readonly callForHelp:
    | { readonly messageId: string; readonly authorId: string; readonly since: number }
    | undefined;
  /** How its latest Lease lapsed, if one did since it was last taken. */
  readonly lapse: { readonly reason: LapseReason; readonly at: number } | undefined;
  /** How soon it should be taken; `normal` where the store keeps no priority (ADR-0023). */
  readonly priority?: Priority | undefined;
  /** The Task that replaces it, if it was cancelled with one (ADR-0023). */
  readonly replacedBy?: string | undefined;
  /**
   * What it still waits on, where the store runs ADR-0023: its Dependencies neither done nor
   * cancelled, its questions not answered yet, and its date if it has not come.
   */
  readonly waitingOn?: ReadonlyArray<Waiting> | undefined;
  /** Its latest `progress` and `handoff`, where the store runs ADR-0023. */
  readonly latestProgress?: Excerpt | undefined;
  readonly latestHandoff?: Excerpt | undefined;
  /**
   * The approval it passed with, under a review policy that returns a Task to its holder
   * (ADR-0019): it stays, open or in progress, until its holder lands the work and closes it.
   */
  readonly approval?: Approval | undefined;
}

/** The `review` Message that approved a Task returned to its holder, its Author, and when. */
export interface Approval {
  readonly messageId: string;
  readonly authorId: string;
  readonly at: number;
}

export interface TaskPage {
  readonly items: ReadonlyArray<TaskRecord>;
  readonly more: boolean;
}

/** The Tasks changed after a position, and the position to go on from. */
export interface TaskChanges {
  readonly items: ReadonlyArray<TaskRecord>;
  readonly cursor: number;
  readonly more: boolean;
}

/** Which Tasks a list keeps. */
export interface TaskFilter {
  readonly state?: TaskState | undefined;
  readonly ready?: boolean | undefined;
  readonly callForHelp?: boolean | undefined;
}
