import type { FormEvent } from "react";
import { ChevronDownIcon } from "lucide-react";
import { useState } from "react";
import type { AgentsPage, OwnedAgent } from "../auth/agents.ts";
import { call } from "../auth/client.ts";
import { chosenScope, ScopeFields } from "./ScopeFields.tsx";
import { Badge } from "@/components/ui/badge";
import { Button, buttonVariants } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { FieldError } from "@/components/ui/field";
import { cn } from "@/lib/utils";

/** A time as the page shows it, to the minute, in UTC. */
function when(iso: string | null, never: string): string {
  return iso === null ? never : `${iso.slice(0, 16).replace("T", " ")} UTC`;
}

function Moment({ term, time }: { term: string; time: string }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{term}</dt>
      <dd className="tabular-nums">{time}</dd>
    </div>
  );
}

/** The button that revokes an Agent, once the Owner confirmed it: a revocation is final. */
function RevokeAgent({
  agent,
  busy,
  onRevoke,
}: {
  agent: OwnedAgent;
  busy: boolean;
  onRevoke: () => void;
}) {
  return (
    <Dialog>
      <DialogTrigger render={<Button variant="destructive" size="sm" disabled={busy} />}>
        Revoke
      </DialogTrigger>
      <DialogContent showCloseButton={false}>
        <DialogHeader>
          <DialogTitle className="leading-snug wrap-anywhere">Revoke {agent.handle}?</DialogTitle>
          <DialogDescription>
            Its identity and access tokens stop working at its next call, for good.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>Keep it</DialogClose>
          <DialogClose render={<Button variant="destructive" />} onClick={onRevoke}>
            Revoke it for good
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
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
  function changeScope(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    run(`/auth/agents/${agent.id}/scope`, chosenScope(form, page.workspaces, page.projects));
  }

  const revoked = agent.revoked_at !== null;
  return (
    <li data-agent={agent.id} className="rounded-xl border bg-card p-4 text-card-foreground sm:p-5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <h2 className={cn("min-w-0 font-medium wrap-anywhere", revoked && "text-muted-foreground")}>
          {agent.handle}
        </h2>
        {revoked ? <Badge variant="destructive">Revoked</Badge> : null}
        {revoked ? null : (
          <div className="ml-auto">
            <RevokeAgent
              agent={agent}
              busy={busy}
              onRevoke={() => run(`/auth/agents/${agent.id}/revoke`, {})}
            />
          </div>
        )}
      </div>
      <p className="mt-1 max-w-3xl text-sm leading-relaxed text-muted-foreground">
        {agent.scope_description}
      </p>
      <dl className="mt-3 flex flex-wrap gap-x-8 gap-y-2 text-sm">
        <Moment term="Last active" time={when(agent.last_active_at, "Never")} />
        <Moment term="Identity expires" time={when(agent.identity_expires_at, "Unknown")} />
        {revoked ? <Moment term="Revoked on" time={when(agent.revoked_at, "")} /> : null}
      </dl>
      {revoked ? null : (
        <details className="group mt-4">
          <summary
            className={cn(
              buttonVariants({ variant: "outline" }),
              "cursor-pointer list-none [&::-webkit-details-marker]:hidden",
            )}
          >
            Change what it may reach
            <ChevronDownIcon
              className="transition-transform group-open:rotate-180"
              aria-hidden="true"
            />
          </summary>
          <form onSubmit={changeScope} className="mt-5 grid max-w-2xl gap-5 border-t pt-5">
            <ScopeFields
              workspaces={page.workspaces}
              projects={page.projects}
              initial={agent.scope}
            />
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <Button type="submit" disabled={busy}>
                Save the scope
              </Button>
              <p className="text-sm text-muted-foreground">
                It applies to the Agent&apos;s next call.
              </p>
            </div>
          </form>
        </details>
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
      {error === undefined ? null : <FieldError className="mb-4">{error}</FieldError>}
      <ul className="grid gap-4">
        {page.agents.map((agent) => (
          <AgentItem key={agent.id} agent={agent} page={page} busy={busy} run={run} />
        ))}
      </ul>
    </div>
  );
}
