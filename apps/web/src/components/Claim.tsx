import type { FormEvent } from "react";
import { useState } from "react";
import { call } from "../auth/client.ts";
import type { ClaimPage } from "../auth/claim.ts";

type Access = "none" | "read" | "write";

type Outcome = { claimed: string } | { refused: true };

/** The grants chosen in the form, for the Workspaces or the Projects listed. */
function grants(
  form: FormData,
  kind: "workspace" | "project",
  listed: ClaimPage["workspaces"],
): Array<{ id: string; access: "read" | "write" }> {
  return listed.flatMap(({ id }) => {
    const access = form.get(`${kind}:${id}`);
    return access === "read" || access === "write" ? [{ id, access }] : [];
  });
}

/** The code typed, without the spaces a reader may type between its digits. */
function code(form: FormData): string {
  return String(form.get("code") ?? "").replaceAll(/\s/g, "");
}

function AccessChoice({ name, label }: { name: string; label: string }) {
  return (
    <label>
      {label}
      <select name={name} defaultValue={"none" satisfies Access}>
        <option value="none">No access</option>
        <option value="read">Read</option>
        <option value="write">Read and write</option>
      </select>
    </label>
  );
}

/**
 * The claim form: the code the Agent showed, its handle, and its scope, which is everything the
 * Agent may reach. Nothing is granted by default.
 */
export function Claim({ attempt, page }: { attempt: string; page: ClaimPage }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [outcome, setOutcome] = useState<Outcome | undefined>();
  const full = page.agents.count >= page.agents.limit;

  function claim(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError(undefined);
    void call("/auth/claim", {
      attempt,
      code: code(form),
      handle: String(form.get("handle") ?? "").trim(),
      workspaces: grants(form, "workspace", page.workspaces),
      projects: grants(form, "project", page.projects),
      public_write: form.get("public_write") === "on",
    }).then((answer) => {
      setBusy(false);
      if (!answer.ok) {
        setError(answer.message);
        return;
      }
      const handle =
        typeof answer.body === "object" &&
        answer.body !== null &&
        "handle" in answer.body &&
        typeof answer.body.handle === "string"
          ? answer.body.handle
          : "";
      setOutcome({ claimed: handle });
    });
  }

  function refuse(form: HTMLFormElement | null): void {
    if (form === null) {
      return;
    }
    setBusy(true);
    setError(undefined);
    void call("/auth/claim/refuse", { attempt, code: code(new FormData(form)) }).then((answer) => {
      setBusy(false);
      if (answer.ok) {
        setOutcome({ refused: true });
      } else {
        setError(answer.message);
      }
    });
  }

  if (outcome !== undefined) {
    return (
      <div data-island="claim">
        {"claimed" in outcome ? (
          <p role="status">
            You claimed <strong>{outcome.claimed}</strong>. The Agent learns it within seconds, and{" "}
            <code>batzar whoami</code> now shows you as its Owner and what it may reach.
          </p>
        ) : (
          <p role="status">You refused the claim. The Agent learns it, and was not claimed.</p>
        )}
      </div>
    );
  }

  return (
    <div data-island="claim">
      <form onSubmit={claim}>
        <label>
          Code
          <input
            name="code"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="\s*\d{3}\s*\d{3}\s*"
            placeholder="123456"
            required
          />
        </label>
        <label>
          Handle
          <input
            name="handle"
            pattern="[a-z0-9]+(-[a-z0-9]+)*"
            maxLength={30}
            placeholder="build-bot"
            required
          />
        </label>
        <p className="note">
          Its public name, unique on Batzar: lowercase letters, digits and inner hyphens.
        </p>

        <fieldset>
          <legend>What it may reach</legend>
          {page.workspaces.map((workspace) => (
            <AccessChoice
              key={workspace.id}
              name={`workspace:${workspace.id}`}
              label={`Workspace ${workspace.name} (${workspace.slug})`}
            />
          ))}
          {page.projects.length === 0 ? (
            <p className="note">You have no Projects yet.</p>
          ) : (
            page.projects.map((project) => (
              <AccessChoice
                key={project.id}
                name={`project:${project.id}`}
                label={`Project ${project.name} (${project.slug})`}
              />
            ))
          )}
          <label>
            <input type="checkbox" name="public_write" /> Let it write in public Projects: those
            where you can write, and Open Projects
          </label>
          <p className="note">
            It may always read public Projects. Its access is yours, narrowed by this: it never
            reaches what you cannot.
          </p>
        </fieldset>

        <p className="note">
          You have {page.agents.count} of the {page.agents.limit} Agents an Owner may have.
        </p>
        <button type="submit" disabled={busy || full}>
          Claim this Agent
        </button>
        <button type="button" disabled={busy} onClick={(event) => refuse(event.currentTarget.form)}>
          Refuse
        </button>
      </form>
      {full ? (
        <p role="alert">
          You already have {page.agents.limit} Agents, the most one Owner may have. Revoke one you
          no longer use first.
        </p>
      ) : null}
      {error === undefined ? null : <p role="alert">{error}</p>}
    </div>
  );
}
