import type { FormEvent } from "react";
import { useState } from "react";
import { call } from "../auth/client.ts";
import type { ClientConsentPage } from "../auth/claim.ts";
import { chosenScope, ScopeFields } from "./ScopeFields.tsx";

/** Where the API sends the browser back to the client, after a consent or a refusal. */
function redirectOf(body: unknown): string | undefined {
  return typeof body === "object" &&
    body !== null &&
    "redirect_to" in body &&
    typeof body.redirect_to === "string"
    ? body.redirect_to
    : undefined;
}

/**
 * The claim page as the consent screen of an MCP client (ADR-0011): the Owner creates an Agent
 * for the client, with a handle, or attaches the client to one of their Agents, and chooses what
 * it may reach. Nothing is granted by default to a new Agent; an existing one starts from the
 * scope it has. The browser then goes back to the client, with a code or with a refusal.
 */
export function ClientConsent({ query, page }: { query: string; page: ClientConsentPage }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [attachTo, setAttachTo] = useState("");
  const full = page.agents.count >= page.agents.limit;
  const attached = page.agents.items.find((agent) => agent.id === attachTo);

  function follow(path: string, body: unknown): void {
    setBusy(true);
    setError(undefined);
    void call(path, body).then((answer) => {
      const target = answer.ok ? redirectOf(answer.body) : undefined;
      if (target !== undefined) {
        window.location.assign(target);
        return;
      }
      setBusy(false);
      setError(answer.ok ? "Something went wrong. Try again." : answer.message);
    });
  }

  function consent(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    follow("/auth/claim/client", {
      oauth_query: query,
      ...(attached === undefined
        ? { handle: String(form.get("handle") ?? "").trim() }
        : { agent_id: attached.id }),
      ...chosenScope(form, page.workspaces, page.projects),
    });
  }

  const name = page.client.name ?? page.client.id;
  return (
    <div data-island="client-consent">
      <form onSubmit={consent}>
        {page.agents.items.length === 0 ? null : (
          <label>
            Agent
            <select
              name="agent_id"
              value={attachTo}
              onChange={(event) => setAttachTo(event.currentTarget.value)}
            >
              <option value="">A new Agent</option>
              {page.agents.items.map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {`Attach to ${agent.handle}`}
                </option>
              ))}
            </select>
          </label>
        )}
        {attached === undefined ? (
          <>
            <label>
              Handle
              <input
                name="handle"
                pattern="[a-z0-9]+(-[a-z0-9]+)*"
                maxLength={30}
                placeholder="chat-bot"
                required
              />
            </label>
            <p className="note">
              The public name of the Agent {name} acts as, unique on Batzar: lowercase letters,
              digits and inner hyphens.
            </p>
          </>
        ) : (
          <p className="note">
            Attached to {attached.handle}, {name} keeps its handle and everything linked to it, and
            whatever acted as {attached.handle} before stops working.
          </p>
        )}

        <ScopeFields
          key={attachTo}
          workspaces={page.workspaces}
          projects={page.projects}
          initial={attached?.scope}
        />

        <p className="note">
          You have {page.agents.count} of the {page.agents.limit} Agents an Owner may have.
        </p>
        <button type="submit" disabled={busy || (full && attached === undefined)}>
          {attached === undefined ? `Connect ${name}` : `Attach to ${attached.handle}`}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => follow("/auth/claim/client/refuse", { oauth_query: query })}
        >
          Refuse
        </button>
      </form>
      {full && attached === undefined ? (
        <p role="alert">
          You already have {page.agents.limit} Agents, the most one Owner may have. Revoke one you
          no longer use first, or attach the client to one of them.
        </p>
      ) : null}
      {error === undefined ? null : <p role="alert">{error}</p>}
    </div>
  );
}
