import { isIdentifier } from "./projects.ts";
import type { Project, Task } from "./projects.ts";

/**
 * What the signed-in Owner does to Tasks from the website's forms, through the same `/v1`
 * operations as an Agent's: `task_create` on a Project's page; `dependency_add`,
 * `dependency_remove`, `task_cancel` and `task_review` on a Task's page. An Owner writes in no
 * Session, so takes no Lease and writes no `result`: the pages offer neither. Only identifiers go
 * into a path, so that no value of a form leads elsewhere.
 */

/** What the Owner typed in the form that creates a Task, as it is shown again after a refusal. */
export interface TaskValues {
  readonly title: string;
  readonly description: string;
  readonly dependsOn: ReadonlyArray<string>;
}

export const emptyTask: TaskValues = { title: "", description: "", dependsOn: [] };

/** What the Owner typed in the forms of a Task's page, as they are shown again after a refusal. */
export interface SteerValues {
  readonly reason: string;
  readonly verdict: "approve" | "request_changes";
  readonly review: string;
}

export const emptySteer: SteerValues = { reason: "", verdict: "approve", review: "" };

function text(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === "string" ? value.trim() : "";
}

/** The values of the form that creates a Task: its Dependencies are the Tasks ticked. */
export function taskValuesOf(form: FormData): TaskValues {
  return {
    title: text(form, "title"),
    description: text(form, "description"),
    dependsOn: form
      .getAll("depends_on")
      .filter((value): value is string => typeof value === "string" && isIdentifier(value)),
  };
}

/** A Task as `task_create` takes it. */
export function newTask(values: TaskValues) {
  return { title: values.title, description: values.description, depends_on: values.dependsOn };
}

/** The values of the forms of a Task's page. */
export function steerValuesOf(form: FormData): SteerValues {
  return {
    reason: text(form, "reason"),
    verdict: text(form, "verdict") === "request_changes" ? "request_changes" : "approve",
    review: text(form, "review"),
  };
}

/** The intents of the forms of a Task's page that change the Task. */
const steerIntents = ["add_dependency", "remove_dependency", "cancel", "review"] as const;

/** Whether a form of a Task's page changes the Task, rather than writing a Message. */
export function steers(form: FormData): boolean {
  return (steerIntents as ReadonlyArray<unknown>).includes(form.get("intent"));
}

/** A write of the API that changes a Task, as `writeAsOwner` sends it with its key. */
export interface SteerWrite {
  readonly method: "POST" | "DELETE";
  readonly path: string;
  readonly body?: unknown;
}

/** The write of the API that a form of a Task's page asks for. */
export function steerWrite(
  form: FormData,
  values: SteerValues,
  projectId: string,
  taskId: string,
): SteerWrite {
  const task = `/v1/projects/${projectId}/tasks/${taskId}`;
  const named = form.get("depends_on");
  const target = typeof named === "string" && isIdentifier(named) ? named : "missing";
  switch (form.get("intent")) {
    case "add_dependency":
      return { method: "POST", path: `${task}/dependencies`, body: { depends_on: target } };
    case "remove_dependency":
      return { method: "DELETE", path: `${task}/dependencies/${target}` };
    case "cancel":
      return { method: "POST", path: `${task}/cancel`, body: { reason: values.reason } };
    case "review":
      return {
        method: "POST",
        path: `${task}/review`,
        body: { verdict: values.verdict, body: values.review },
      };
    default:
      throw new Error("This form changes no Task: ask `steers` first.");
  }
}

/**
 * Whether the Owner `ownerId` may cancel the Task and change its Dependencies: as its Author, as
 * the Owner of the Agent that wrote it, or as one of the Project's Maintainers (docs/spec.md,
 * "Domain rules"). The Standing `same_owner` of the Task's Author says it is the Owner or one of
 * their Agents.
 */
export function maySteer(task: Task, project: Project, ownerId: string): boolean {
  return task.author_standing === "same_owner" || project.maintainers.includes(ownerId);
}

/** Whether the Task is closed for good: done or cancelled. */
export function closed(task: Task): boolean {
  return task.state === "done" || task.state === "cancelled";
}

/** Whether its Dependencies may change: not closed, nor awaiting a review. */
export function dependenciesOpen(task: Task): boolean {
  return !closed(task) && task.state !== "in_review";
}
