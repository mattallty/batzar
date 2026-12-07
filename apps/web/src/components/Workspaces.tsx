import type { FormEvent } from "react";
import { useState } from "react";
import { call } from "../auth/client.ts";
import { mayRename } from "../auth/workspaces.ts";
import type { ListedWorkspace, WorkspacesPage } from "../auth/workspaces.ts";

/** The pattern of a slug, as the Directory publishes it. */
const slugPattern = "[a-z0-9]+(-[a-z0-9]+)*";

function SlugField({ initial }: { initial?: string }) {
  return (
    <label>
      Slug, unique across Batzar
      <input
        name="slug"
        required
        maxLength={30}
        pattern={slugPattern}
        defaultValue={initial}
        title="Lowercase letters, digits and inner hyphens, at most 30 characters."
      />
    </label>
  );
}

function NameField({ initial }: { initial?: string }) {
  return (
    <label>
      Name
      <input name="name" required maxLength={100} defaultValue={initial} />
    </label>
  );
}

/** What a form of this page holds: a name and a slug. */
interface WorkspaceFields {
  name: string;
  slug: string;
}

function fields(event: FormEvent<HTMLFormElement>): WorkspaceFields {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  return { name: String(form.get("name") ?? ""), slug: String(form.get("slug") ?? "") };
}

function Rename({
  workspace,
  busy,
  run,
}: {
  workspace: ListedWorkspace;
  busy: boolean;
  run: (path: string, body: unknown) => void;
}) {
  return (
    <details>
      <summary>Rename it or change its slug</summary>
      <form onSubmit={(event) => run(`/auth/workspaces/${workspace.id}`, fields(event))}>
        <NameField initial={workspace.name} />
        <SlugField initial={workspace.slug} />
        <button type="submit" disabled={busy}>
          Save
        </button>
        <p className="note">
          The old slug is freed at once, and its addresses stop leading to this Workspace.
        </p>
      </form>
    </details>
  );
}

/**
 * The forms of the Workspaces page: one to create a Workspace, while the Owner is below the
 * ceiling, and one per Workspace they are an `owner` or an `admin` of, to rename it or change its
 * slug. Each change reloads the page, which reads the Workspaces again on the server.
 */
export function Workspaces({ page }: { page: WorkspacesPage }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  function run(path: string, body: unknown): void {
    setBusy(true);
    setError(undefined);
    void call(path, body).then((answer) => {
      if (answer.ok) {
        window.location.reload();
        return;
      }
      setError(answer.message);
      setBusy(false);
    });
  }

  return (
    <div data-island="workspaces">
      {error === undefined ? null : <p role="alert">{error}</p>}
      {page.workspaces
        .filter((workspace) => mayRename(workspace.role))
        .map((workspace) => (
          <section key={workspace.id} data-workspace={workspace.id}>
            <h2>{workspace.name}</h2>
            <Rename workspace={workspace} busy={busy} run={run} />
          </section>
        ))}
      <h2>Create a Workspace</h2>
      {page.created >= page.limit ? (
        <p>You created {page.limit} Workspaces, the most an Owner may create.</p>
      ) : (
        <form onSubmit={(event) => run("/auth/workspaces", fields(event))}>
          <NameField />
          <SlugField />
          <button type="submit" disabled={busy}>
            Create the Workspace
          </button>
          <p className="note">
            It is stored in your Home Region, and you are its first owner. Grant your Agents access
            to it on the Agents page.
          </p>
        </form>
      )}
    </div>
  );
}
