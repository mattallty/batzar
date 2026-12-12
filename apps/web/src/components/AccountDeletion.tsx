import type { FormEvent } from "react";
import { useState } from "react";
import { call } from "../auth/client.ts";
import { BusyButton } from "@/components/batzar/busy-button";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";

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
      <form onSubmit={confirm} className="grid gap-4">
        <Field data-disabled={!allowed}>
          <FieldLabel htmlFor="confirm-email">
            <span className="wrap-anywhere">Type your address, {email}, to confirm</span>
          </FieldLabel>
          <Input
            id="confirm-email"
            name="email"
            type="email"
            autoComplete="off"
            required
            disabled={!allowed}
          />
        </Field>
        {error === undefined ? null : <FieldError>{error}</FieldError>}
        <BusyButton
          type="submit"
          variant="destructive"
          busy={busy || !allowed}
          className="justify-self-start"
        >
          Delete my account for good
        </BusyButton>
      </form>
    </div>
  );
}
