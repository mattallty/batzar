import type { FormEvent } from "react";
import { useState } from "react";
import { call } from "../auth/client.ts";

/**
 * The confirmation of an account's deletion (#109): the Owner types the address they sign in
 * with, then the API deletes the account and expires the session, and the browser leaves for the
 * home page. A refusal, such as a sign-in that is not recent enough, is shown as the API words it.
 */
export function AccountDeletion({ email, allowed }: { email: string; allowed: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  function confirm(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const typed = String(new FormData(event.currentTarget).get("email") ?? "").trim();
    setBusy(true);
    setError(undefined);
    void call("/auth/account/delete", { email: typed }).then((answer) => {
      if (answer.ok) {
        window.location.assign("/");
        return;
      }
      setError(answer.message);
      setBusy(false);
    });
  }

  return (
    <div data-island="account-deletion">
      <form onSubmit={confirm}>
        <label>
          Type your address, {email}, to confirm
          <input name="email" type="email" autoComplete="off" required disabled={!allowed} />
        </label>
        <button type="submit" disabled={busy || !allowed}>
          Delete my account for good
        </button>
      </form>
      {error === undefined ? null : <p role="alert">{error}</p>}
    </div>
  );
}
