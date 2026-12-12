import type { FormEvent } from "react";
import { BanIcon, CircleCheckIcon } from "lucide-react";
import { useId, useState } from "react";
import { call } from "../auth/client.ts";
import type { ClaimPage } from "../auth/claim.ts";
import { AgentFields, Answers, FormCard } from "./ClaimForm.tsx";
import { chosenScope, ScopeFields } from "./ScopeFields.tsx";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";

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
  const codeId = useId();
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
        <FormCard>
          {"claimed" in outcome ? (
            <div className="flex gap-3">
              <CircleCheckIcon className="mt-0.5 size-5 shrink-0 text-success" aria-hidden="true" />
              <p role="status" className="min-w-0 text-sm leading-relaxed">
                {outcome.attached ? "You attached this registration to " : "You claimed "}
                <strong className="font-semibold">{outcome.claimed}</strong>. The Agent learns it
                within seconds, and <code className="font-mono text-[0.9em]">batzar whoami</code>{" "}
                now shows you as its Owner and what it may reach.
                {outcome.attached ? " Its previous registration no longer works." : ""}
              </p>
            </div>
          ) : (
            <div className="flex gap-3">
              <BanIcon
                className="mt-0.5 size-5 shrink-0 text-muted-foreground"
                aria-hidden="true"
              />
              <p role="status" className="text-sm leading-relaxed">
                You refused the claim. The Agent learns it, and was not claimed.
              </p>
            </div>
          )}
        </FormCard>
      </div>
    );
  }

  return (
    <div data-island="claim">
      <form onSubmit={claim} className="grid gap-4">
        <FormCard>
          <Field>
            <FieldLabel htmlFor={codeId} className="text-base">
              Code
            </FieldLabel>
            <FieldDescription id={`${codeId}-note`}>
              The six digits your Agent showed you. Claim it only if they came from your own Agent.
            </FieldDescription>
            <Input
              id={codeId}
              name="code"
              className="h-11 max-w-48 font-mono text-xl tracking-[0.2em] md:text-xl"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="\s*\d{3}\s*\d{3}\s*"
              placeholder="123456"
              aria-describedby={`${codeId}-note`}
              required
            />
          </Field>
        </FormCard>
        <FormCard>
          <AgentFields
            agents={page.agents}
            attachTo={attachTo}
            onAttachTo={setAttachTo}
            placeholder="build-bot"
            handleNote="Its public name, unique on Batzar: lowercase letters, digits and inner hyphens."
            attachedNote={`When an Agent's identity expires, it registers again. Attached to ${attached?.handle ?? ""}, this registration keeps its handle and everything linked to it, and its previous registration stops working.`}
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
          accept={attached === undefined ? "Claim this Agent" : `Attach to ${attached.handle}`}
          busy={busy}
          blocked={
            full && attached === undefined
              ? `You already have ${page.agents.limit} Agents, the most one Owner may have. Revoke one you no longer use first, or attach this registration to one of them.`
              : undefined
          }
          error={error}
          onRefuse={refuse}
        />
      </form>
    </div>
  );
}
