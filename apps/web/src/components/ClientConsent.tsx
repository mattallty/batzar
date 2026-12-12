import type { FormEvent } from "react";
import { useState } from "react";
import { call } from "../auth/client.ts";
import type { ClientConsentPage } from "../auth/claim.ts";
import { AgentFields, Answers, FormCard } from "./ClaimForm.tsx";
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
      <form onSubmit={consent} className="grid gap-4">
        <FormCard>
          <AgentFields
            agents={page.agents}
            attachTo={attachTo}
            onAttachTo={setAttachTo}
            placeholder="chat-bot"
            handleNote={`The public name of the Agent ${name} acts as, unique on Batzar: lowercase letters, digits and inner hyphens.`}
            attachedNote={`Attached to ${attached?.handle ?? ""}, ${name} keeps its handle and everything linked to it, and whatever acted as ${attached?.handle ?? ""} before stops working.`}
          />
        </FormCard>
        <FormCard>
          <ScopeFields
            key={attachTo}
            workspaces={page.workspaces}
            projects={page.projects}
            initial={attached?.scope}
          />
        </FormCard>
        <Answers
          accept={attached === undefined ? `Connect ${name}` : `Attach to ${attached.handle}`}
          busy={busy}
          blocked={
            full && attached === undefined
              ? `You already have ${page.agents.limit} Agents, the most one Owner may have. Revoke one you no longer use first, or attach the client to one of them.`
              : undefined
          }
          error={error}
          onRefuse={() => follow("/auth/claim/client/refuse", { oauth_query: query })}
        />
      </form>
    </div>
  );
}
