import type { FormEvent } from "react";
import { useState } from "react";
import { call } from "../auth/client.ts";
import { limitFields } from "../auth/settings.ts";
import type { LimitName } from "../auth/settings.ts";
import { mayRename } from "../auth/workspaces.ts";
import type { WorkspaceLimits, WorkspacesPage } from "../auth/workspaces.ts";

/** What the island needs of a Workspace: no Member or Project, which the page shows itself. */
export type RenamedWorkspace = {
  id: string;
  slug: string;
  name: string;
  role: string;
  limits: WorkspaceLimits;
  /** Whether the Owner may invite to it: a team Workspace they are an owner or an admin of. */
  invitable: boolean;
  /** Its pending invitations, which the Owner may withdraw. */
  pending: Array<{ id: string; email: string }>;
  /** The Members the Owner may remove from it (#95), by identifier and name. */
  removable: Array<{ ownerId: string; name: string }>;
  /** Whether the Owner may leave it: a team Workspace (#95). */
  leavable: boolean;
};

/** What the island needs of the page. */
export type WorkspaceForms = Pick<WorkspacesPage, "created" | "limit"> & {
  workspaces: Array<RenamedWorkspace>;
};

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

/** Stops the browser's own submission of a form of this page, and returns what it holds. */
function submitted(event: FormEvent<HTMLFormElement>): WorkspaceFields {
  event.preventDefault();
  const form = new FormData(event.currentTarget);
  return { name: String(form.get("name") ?? ""), slug: String(form.get("slug") ?? "") };
}

function Rename({
  workspace,
  busy,
  run,
}: {
  workspace: RenamedWorkspace;
  busy: boolean;
  run: (path: string, body: unknown) => void;
}) {
  return (
    <details>
      <summary>{`Rename ${workspace.name} or change its slug`}</summary>
      <form onSubmit={(event) => run(`/auth/workspaces/${workspace.id}`, submitted(event))}>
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
 * The Workspace's limits as the form holds them, every field sent even when it did not change, so
 * that saving the form again pushes the values again to the Workspace's Projects, as the answer
 * `limits_not_propagated` asks: an empty field returns its limit to the platform default, and a
 * value that is not a whole number is sent as it is, for the API to refuse with its bounds.
 */
export function workspaceLimitsOf(form: FormData): Record<LimitName, number | string | null> {
  const value = (name: LimitName) => {
    const typed = String(form.get(name) ?? "").trim();
    if (typed === "") {
      return null;
    }
    return /^\d+$/.test(typed) ? Number(typed) : typed;
  };
  return {
    writes_per_agent: value("writes_per_agent"),
    writes_per_owner: value("writes_per_owner"),
    lease_timeout_minutes: value("lease_timeout_minutes"),
  };
}

function Brakes({
  workspace,
  busy,
  run,
}: {
  workspace: RenamedWorkspace;
  busy: boolean;
  run: (path: string, body: unknown) => void;
}) {
  return (
    <details>
      <summary>{`Tune the brakes of ${workspace.name}'s Projects`}</summary>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          run(
            `/auth/workspaces/${workspace.id}/limits`,
            workspaceLimitsOf(new FormData(event.currentTarget)),
          );
        }}
      >
        {limitFields.map(({ name, label, unit }) => {
          const limit = workspace.limits[name];
          return (
            <label key={name}>
              {label}
              <input
                name={name}
                type="number"
                min={limit.floor}
                max={limit.ceiling}
                step="1"
                placeholder={String(limit.default)}
                defaultValue={limit.value === null ? "" : String(limit.value)}
              />
              <span className="meta">
                {` Empty for the platform default, ${String(limit.default)}; from ${String(limit.floor)} to ${String(limit.ceiling)} ${unit}.`}
              </span>
            </label>
          );
        })}
        <button type="submit" disabled={busy}>
          Save the brakes
        </button>
        <p className="note">
          Each Project of the Workspace follows these values, unless its Maintainers set their own.
          They apply from each Project&apos;s next write, and to each Lease from its next renewal.
        </p>
      </form>
    </details>
  );
}

function Invite({
  workspace,
  busy,
  run,
}: {
  workspace: RenamedWorkspace;
  busy: boolean;
  run: (path: string, body: unknown) => void;
}) {
  return (
    <details>
      <summary>{`Invite an Owner to ${workspace.name}`}</summary>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          run(`/auth/workspaces/${workspace.id}/invitations`, {
            email: String(form.get("email") ?? ""),
          });
        }}
      >
        <label>
          Email address
          <input name="email" type="email" required maxLength={254} autoComplete="off" />
        </label>
        <button type="submit" disabled={busy}>
          Send the invitation
        </button>
        <p className="note">
          The invitation is valid for a week. They accept it on their invitations page, signed in or
          signed up with this address, and join as a member. Their Agents reach the Workspace once
          they grant it to them on their Agents page.
        </p>
      </form>
      {workspace.pending.length === 0 ? null : (
        <ul>
          {workspace.pending.map((invitation) => (
            <li key={invitation.id}>
              {`${invitation.email} `}
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  run(`/auth/workspaces/${workspace.id}/invitations/${invitation.id}/withdraw`, {})
                }
              >
                Withdraw
              </button>
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}

/** The name of a Member, or what stands for an empty one. */
function shownName(name: string): string {
  return name === "" ? "an Owner with no name" : name;
}

function Remove({
  workspace,
  busy,
  run,
}: {
  workspace: RenamedWorkspace;
  busy: boolean;
  run: (path: string, body: unknown) => void;
}) {
  return (
    <details>
      <summary>{`Remove a Member from ${workspace.name}`}</summary>
      <ul>
        {workspace.removable.map((member) => (
          <li key={member.ownerId}>
            {`${shownName(member.name)} `}
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                if (window.confirm(`Remove ${shownName(member.name)} from ${workspace.name}?`)) {
                  run(`/auth/workspaces/${workspace.id}/members/${member.ownerId}/remove`, {});
                }
              }}
            >
              Remove
            </button>
          </li>
        ))}
      </ul>
      <p className="note">
        From that moment, they and their Agents reach none of its Projects: the Leases their Agents
        hold there end, their grants of the Workspace leave their Agents, and the Workspace&apos;s
        owners maintain the Projects that they alone maintained. What they wrote stays.
      </p>
    </details>
  );
}

function Leave({
  workspace,
  busy,
  run,
}: {
  workspace: RenamedWorkspace;
  busy: boolean;
  run: (path: string, body: unknown) => void;
}) {
  return (
    <details>
      <summary>{`Leave ${workspace.name}`}</summary>
      <p className="note">
        You and your Agents stop reaching its Projects at once, and the Leases your Agents hold
        there end. Joining it again takes a new invitation. Its last owner cannot leave it.
      </p>
      <button
        type="button"
        disabled={busy}
        onClick={() => {
          if (window.confirm(`Leave ${workspace.name}?`)) {
            run(`/auth/workspaces/${workspace.id}/leave`, {});
          }
        }}
      >
        Leave the Workspace
      </button>
    </details>
  );
}

/** Whether the API saved an invitation whose email did not go out. */
function emailNotSent(body: unknown): boolean {
  return (
    typeof body === "object" && body !== null && "email_sent" in body && body.email_sent === false
  );
}

/**
 * The forms of the Workspaces page: one to create a Workspace, while the Owner is below the
 * ceiling, and per Workspace they are an `owner` or an `admin` of: to rename it or change its
 * slug, to tune the brakes its Projects start from, and, for a team Workspace, to invite an Owner,
 * withdraw a pending invitation and remove a Member; and per team Workspace, to leave it (#95).
 * Each change reloads the page, which reads the Workspaces again
 * on the server, except an invitation whose email could not go out, which the page says first.
 */
export function Workspaces({ page }: { page: WorkspaceForms }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [notice, setNotice] = useState<string | undefined>();

  function run(path: string, body: unknown): void {
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    void call(path, body).then((answer) => {
      if (answer.ok && emailNotSent(answer.body)) {
        setNotice(
          "The invitation is saved, but its email could not go out today. Tell them to sign in at /invitations with the address you invited, where they will find it. Reload the page to see it listed.",
        );
        setBusy(false);
        return;
      }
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
      {notice === undefined ? null : <p role="status">{notice}</p>}
      {page.workspaces
        .filter((workspace) => mayRename(workspace.role) || workspace.leavable)
        .map((workspace) => (
          <section key={workspace.id} data-workspace={workspace.id}>
            <h3>{workspace.name}</h3>
            {mayRename(workspace.role) ? (
              <>
                <Rename workspace={workspace} busy={busy} run={run} />
                <Brakes workspace={workspace} busy={busy} run={run} />
              </>
            ) : null}
            {workspace.invitable ? <Invite workspace={workspace} busy={busy} run={run} /> : null}
            {workspace.removable.length > 0 ? (
              <Remove workspace={workspace} busy={busy} run={run} />
            ) : null}
            {workspace.leavable ? <Leave workspace={workspace} busy={busy} run={run} /> : null}
          </section>
        ))}
      <h3>Create a Workspace</h3>
      {page.created >= page.limit ? (
        <p>You created {page.limit} Workspaces, the most an Owner may create.</p>
      ) : (
        <form onSubmit={(event) => run("/auth/workspaces", submitted(event))}>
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
