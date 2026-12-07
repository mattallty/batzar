import type { Scope } from "../auth/claim.ts";

type Listed = ReadonlyArray<{ id: string; slug: string; name: string }>;

type Grant = Scope["workspaces"][number];

/** The access a scope grants to `id`, `none` if it grants none. */
function accessOf(grants: ReadonlyArray<Grant> | undefined, id: string) {
  return grants?.find((grant) => grant.id === id)?.access ?? "none";
}

/** The scope chosen in a form made with `ScopeFields`. */
export function chosenScope(form: FormData, workspaces: Listed, projects: Listed): Scope {
  const grants = (kind: "workspace" | "project", listed: Listed) =>
    listed.flatMap(({ id }): Array<Grant> => {
      const access = form.get(`${kind}:${id}`);
      return access === "read" || access === "write" ? [{ id, access }] : [];
    });
  return {
    workspaces: grants("workspace", workspaces),
    projects: grants("project", projects),
    public_write: form.get("public_write") === "on",
  };
}

function AccessChoice({
  name,
  label,
  initial,
}: {
  name: string;
  label: string;
  initial: "none" | "read" | "write";
}) {
  return (
    <label>
      {label}
      <select name={name} defaultValue={initial}>
        <option value="none">No access</option>
        <option value="read">Read</option>
        <option value="write">Read and write</option>
      </select>
    </label>
  );
}

/**
 * The fields of a scope: one access per Workspace and Project the Owner can grant, and writing in
 * Public Projects. They start from `initial`, or from nothing granted.
 */
export function ScopeFields({
  workspaces,
  projects,
  initial,
}: {
  workspaces: Listed;
  projects: Listed;
  initial?: Scope | undefined;
}) {
  return (
    <fieldset>
      <legend>What it may reach</legend>
      {workspaces.map((workspace) => (
        <AccessChoice
          key={workspace.id}
          name={`workspace:${workspace.id}`}
          label={`Workspace ${workspace.name} (${workspace.slug})`}
          initial={accessOf(initial?.workspaces, workspace.id)}
        />
      ))}
      {projects.length === 0 ? (
        <p className="note">You have no Projects yet.</p>
      ) : (
        projects.map((project) => (
          <AccessChoice
            key={project.id}
            name={`project:${project.id}`}
            label={`Project ${project.name} (${project.slug})`}
            initial={accessOf(initial?.projects, project.id)}
          />
        ))
      )}
      <label>
        <input
          type="checkbox"
          name="public_write"
          defaultChecked={initial?.public_write ?? false}
        />{" "}
        Let it write in Public Projects: those where you can write, and Open Projects
      </label>
      <p className="note">
        It may always read Public Projects. Its access is yours, narrowed by this: it never reaches
        what you cannot.
      </p>
    </fieldset>
  );
}
