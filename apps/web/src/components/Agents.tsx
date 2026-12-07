import type { FormEvent } from "react";
import { useState } from "react";
import type { AgentsPage, OwnedAgent } from "../auth/agents.ts";
import { call } from "../auth/client.ts";
import { chosenScope, ScopeFields } from "./ScopeFields.tsx";

/** A time as the page shows it, to the minute, in UTC. */
function when(iso: string | null, never: string): string {
  return iso === null ? never : `${iso.slice(0, 16).replace("T", " ")} UTC`;
}

function AgentItem({
  agent,
  page,
  busy,
  run,
}: {
  agent: OwnedAgent;
  page: AgentsPage;
  busy: boolean;
  run: (path: string, body: unknown) => void;
}) {
  function revoke(): void {
    if (
      window.confirm(
        `Revoke ${agent.handle}? Its identity and access tokens stop working at its next call, for good.`,
      )
    ) {
      run(`/auth/agents/${agent.id}/revoke`, {});
    }
  }

  function changeScope(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    run(`/auth/agents/${agent.id}/scope`, chosenScope(form, page.workspaces, page.projects));
  }

  const revoked = agent.revoked_at !== null;
  return (
    <li data-agent={agent.id}>
      <h2>{agent.handle}</h2>
      <p>{agent.scope_description}</p>
      <dl>
        <dt>Last active</dt>
        <dd>{when(agent.last_active_at, "Never")}</dd>
        <dt>Identity expires</dt>
        <dd>{when(agent.identity_expires_at, "Unknown")}</dd>
        {revoked ? (
          <>
            <dt>Revoked</dt>
            <dd>{when(agent.revoked_at, "")}</dd>
          </>
        ) : null}
      </dl>
      {revoked ? null : (
        <>
          <details>
            <summary>Change what it may reach</summary>
            <form onSubmit={changeScope}>
              <ScopeFields
                workspaces={page.workspaces}
                projects={page.projects}
                initial={agent.scope}
              />
              <button type="submit" disabled={busy}>
                Save the scope
              </button>
              <p className="note">It applies to the Agent&apos;s next call.</p>
            </form>
          </details>
          <button type="button" disabled={busy} onClick={revoke}>
            Revoke
          </button>
        </>
      )}
    </li>
  );
}

/**
 * The signed-in Owner's Agents: what each may reach, when it was last active and when its
 * identity expires. The Owner revokes one, or changes what it may reach. Each change reloads the
 * page, which reads the Agents again on the server.
 */
export function Agents({ page }: { page: AgentsPage }) {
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
    <div data-island="agents">
      {error === undefined ? null : <p role="alert">{error}</p>}
      <ul>
        {page.agents.map((agent) => (
          <AgentItem key={agent.id} agent={agent} page={page} busy={busy} run={run} />
        ))}
      </ul>
    </div>
  );
}
