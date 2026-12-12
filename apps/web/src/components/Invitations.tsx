import { useState } from "react";
import { call } from "../auth/client.ts";
import { shownTime } from "../auth/projects.ts";
import type { ReceivedInvitation } from "../auth/workspaces.ts";
import { BusyButton } from "@/components/batzar/busy-button";
import { FieldError } from "@/components/ui/field";

/**
 * The invitations pending for the signed-in Owner's address (#94), which they accept or decline.
 * Accepting one leads to their Workspaces; declining one reads the invitations again on the server.
 */
export function Invitations({ invitations }: { invitations: Array<ReceivedInvitation> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ id: string; message: string } | undefined>();

  function answer(id: string, how: "accept" | "decline"): void {
    setBusy(true);
    setError(undefined);
    void call(`/auth/invitations/${id}/${how}`, {}).then((answered) => {
      if (answered.ok) {
        window.location.assign(how === "accept" ? "/workspaces" : "/invitations");
        return;
      }
      setError({ id, message: answered.message });
      setBusy(false);
    });
  }

  return (
    <ul data-island="invitations" className="invitations grid gap-4">
      {invitations.map(({ id, workspace, inviter_name, role, created_at, expires_at }) => (
        <li
          key={id}
          data-invitation={id}
          className="rounded-xl border bg-card p-4 text-card-foreground sm:p-5"
        >
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="min-w-0">
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                <h2 className="font-medium wrap-anywhere">{workspace.name}</h2>
                <span className="font-mono text-xs wrap-anywhere text-muted-foreground">
                  {workspace.slug}
                </span>
              </div>
              <p className="mt-1 text-sm wrap-anywhere">
                {`An invitation from ${inviter_name === "" ? "an Owner" : inviter_name}, to join as a ${role}.`}
              </p>
              <p className="mt-1 text-xs text-muted-foreground">
                {`Sent on ${shownTime(created_at)}, valid until ${shownTime(expires_at)}.`}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <BusyButton
                busy={busy}
                onClick={() => answer(id, "accept")}
                className="h-auto min-h-8 max-w-full py-1 whitespace-normal wrap-anywhere"
              >
                {`Join ${workspace.name}`}
              </BusyButton>
              <BusyButton
                variant="outline"
                busy={busy}
                aria-label={`Decline the invitation to ${workspace.name}`}
                onClick={() => answer(id, "decline")}
              >
                Decline
              </BusyButton>
            </div>
          </div>
          {error?.id === id ? <FieldError className="mt-3">{error.message}</FieldError> : null}
        </li>
      ))}
    </ul>
  );
}
