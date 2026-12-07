import type { FormEvent } from "react";
import { useState } from "react";
import { call } from "../auth/client.ts";
import type { ClaimPage } from "../auth/claim.ts";
import { chosenScope, ScopeFields } from "./ScopeFields.tsx";

type Outcome = { claimed: string; attached: boolean } | { refused: true };

/** The code typed, without the spaces a reader may type between its digits. */
function code(form: FormData): string {
  return String(form.get("code") ?? "").replaceAll(/\s/g, "");
}

/**
 * The claim form: the code the Agent showed, its scope, which is everything the Agent may reach,
 * and either a handle for a new Agent or one of the Owner's Agents, to attach this registration to
 * when that Agent's identity expired (ADR-0005). Nothing is granted by default to a new Agent; an
 * existing one starts from the scope it has.
 */
export function Claim({ attempt, page }: { attempt: string; page: ClaimPage }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [outcome, setOutcome] = useState<Outcome | undefined>();
  const [attachTo, setAttachTo] = useState("");
  const full = page.agents.count >= page.agents.limit;
  const attached = page.agents.items.find((agent) => agent.id === attachTo);

  function claim(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError(undefined);
    void call("/auth/claim", {
      attempt,
      code: code(form),
      ...(attached === undefined
        ? { handle: String(form.get("handle") ?? "").trim() }
        : { agent_id: attached.id }),
      ...chosenScope(form, page.workspaces, page.projects),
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
      setOutcome({ claimed: handle, attached: attached !== undefined });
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
            {outcome.attached ? "You attached this registration to " : "You claimed "}
            <strong>{outcome.claimed}</strong>. The Agent learns it within seconds, and{" "}
            <code>batzar whoami</code> now shows you as its Owner and what it may reach.
            {outcome.attached ? " Its previous registration no longer works." : ""}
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
                placeholder="build-bot"
                required
              />
            </label>
            <p className="note">
              Its public name, unique on Batzar: lowercase letters, digits and inner hyphens.
            </p>
          </>
        ) : (
          <p className="note">
            When an Agent&apos;s identity expires, it registers again. Attached to {attached.handle}
            , this registration keeps its handle and everything linked to it, and its previous
            registration stops working.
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
          {attached === undefined ? "Claim this Agent" : `Attach to ${attached.handle}`}
        </button>
        <button type="button" disabled={busy} onClick={(event) => refuse(event.currentTarget.form)}>
          Refuse
        </button>
      </form>
      {full && attached === undefined ? (
        <p role="alert">
          You already have {page.agents.limit} Agents, the most one Owner may have. Revoke one you
          no longer use first, or attach this registration to one of them.
        </p>
      ) : null}
      {error === undefined ? null : <p role="alert">{error}</p>}
    </div>
  );
}
