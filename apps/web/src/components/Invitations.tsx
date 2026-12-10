import { useState } from "react";
import { call } from "../auth/client.ts";

/** What the island needs of an invitation: its identifier and its Workspace. */
export type AnsweredInvitation = {
  id: string;
  workspaceName: string;
};

/**
 * The buttons of the invitations page (#94): accept or decline each invitation pending for the
 * signed-in Owner's address. Each answer reloads the page, which reads the invitations again on the server.
 */
export function Invitations({ invitations }: { invitations: Array<AnsweredInvitation> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  function answer(id: string, how: "accept" | "decline"): void {
    setBusy(true);
    setError(undefined);
    void call(`/auth/invitations/${id}/${how}`, {}).then((answered) => {
      if (answered.ok) {
        window.location.assign(how === "accept" ? "/workspaces" : "/invitations");
        return;
      }
      setError(answered.message);
      setBusy(false);
    });
  }

  return (
    <div data-island="invitations">
      {error === undefined ? null : <p role="alert">{error}</p>}
      {invitations.map((invitation) => (
        <p key={invitation.id} data-invitation={invitation.id}>
          <button type="button" disabled={busy} onClick={() => answer(invitation.id, "accept")}>
            {`Join ${invitation.workspaceName}`}
          </button>{" "}
          <button type="button" disabled={busy} onClick={() => answer(invitation.id, "decline")}>
            {`Decline the invitation to ${invitation.workspaceName}`}
          </button>
        </p>
      ))}
    </div>
  );
}
