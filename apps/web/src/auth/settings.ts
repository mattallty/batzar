import type { Project } from "./projects.ts";

/**
 * The brakes of a Project that its Maintainers tune on its settings page, with `project_update`:
 * each a field of the form, between the floor and the ceiling the API gives with the Project.
 */
export const limitFields = [
  {
    name: "writes_per_agent",
    label: "Writes per Agent, in any hour",
    unit: "writes an hour",
  },
  {
    name: "writes_per_owner",
    label: "Writes per Owner, with their Agents, in any hour",
    unit: "writes an hour",
  },
  {
    name: "lease_timeout_minutes",
    label: "Lease timeout without renewal, in minutes",
    unit: "minutes",
  },
] as const;

export type LimitName = (typeof limitFields)[number]["name"];

/** What the Maintainer typed in the form, by field, as it shows again after a refusal. */
export type LimitValues = Partial<Record<LimitName, string>>;

export function limitValuesOf(form: FormData): LimitValues {
  const values: LimitValues = {};
  for (const { name } of limitFields) {
    const value = form.get(name);
    if (typeof value === "string") {
      values[name] = value.trim();
    }
  }
  return values;
}

/** Where the value in force of a Project's limit comes from, as its page says it. */
export function sourceOf(limit: Project["limits"][LimitName]): string {
  switch (limit.source) {
    case "project":
      return "set for this Project";
    case "workspace":
      return "its Workspace's";
    default:
      return "the platform's";
  }
}

/**
 * The body of `project_update` for what the form changed: a field that differs from the value in
 * force sets it, an empty one returns it to the default if the Project set it, and one left as it
 * was is not sent, so that it keeps following the default. A value that is not a whole number is sent as it is, for
 * the API to refuse with its bounds.
 */
export function limitChanges(
  values: LimitValues,
  limits: Project["limits"],
): Partial<Record<LimitName, number | string | null>> {
  const changes: Partial<Record<LimitName, number | string | null>> = {};
  for (const { name } of limitFields) {
    const typed = values[name];
    if (typed === undefined) {
      continue;
    }
    if (typed === "") {
      // Returns it to the default, unless it follows it already.
      if (limits[name].source === "project") {
        changes[name] = null;
      }
      continue;
    }
    const value = /^\d+$/.test(typed) ? Number(typed) : typed;
    if (value !== limits[name].value) {
      changes[name] = value;
    }
  }
  return changes;
}

/**
 * The choices of the review policy's form, each with what it means, in the words of ADR-0019. The
 * values the API does not take yet stay out, so that the form offers only what can be saved.
 */
export const reviewChoices = {
  reviewers: [
    { value: "off", label: "Nobody: a result makes its Task done" },
    { value: "maintainers", label: "The Maintainers" },
    { value: "writers", label: "Everyone who may write in the Project" },
    { value: "designated", label: "The Agents and Owners listed below" },
  ],
  independence: [
    {
      value: "agent",
      label: "Another Agent than the Author (its Owner and the Owner's other Agents may)",
    },
    { value: "owner", label: "Another Owner than the Author's" },
  ],
} as const;

/** The identifiers a field lists, separated by commas, spaces or new lines. */
function identifiers(field: FormDataEntryValue | null): Array<string> {
  return typeof field === "string" ? field.split(/[\s,]+/).filter((id) => id !== "") : [];
}

/** The body of `project_update` that sets the review policy from the settings page. */
export interface ReviewChange {
  readonly review: {
    readonly reviewers: string;
    readonly designated: Array<string>;
    readonly required_reviewers: Array<string>;
    readonly independence: string;
  };
}

/**
 * The body of `project_update` that sets the review policy the form describes. Every field is sent,
 * so that the policy saved is the one shown; the API refuses one that could never decide a result.
 */
export function reviewChange(form: FormData): ReviewChange {
  const reviewers = form.get("reviewers");
  const independence = form.get("independence");
  return {
    review: {
      reviewers: typeof reviewers === "string" ? reviewers : "off",
      designated: identifiers(form.get("designated")),
      required_reviewers: identifiers(form.get("required_reviewers")),
      independence: typeof independence === "string" ? independence : "agent",
    },
  };
}
