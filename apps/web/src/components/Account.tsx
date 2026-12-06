import type { PublicKeyCredentialCreationOptionsJSON } from "@simplewebauthn/browser";
import { browserSupportsWebAuthn, startRegistration } from "@simplewebauthn/browser";
import type { FormEvent } from "react";
import { useState } from "react";
import { call, ceremonyFailure, hasChallenge } from "../auth/client.ts";
import type { AccountSession } from "../auth/session.ts";

const regionNames = { eu: "European Union", us: "United States" } as const;

function day(iso: string): string {
  return new Date(iso).toISOString().slice(0, 10);
}

/** Field value of a submitted form. */
function field(event: FormEvent<HTMLFormElement>, name: string): string {
  return String(new FormData(event.currentTarget).get(name) ?? "").trim();
}

/**
 * The signed-in Owner's account: name, Home Region, personal Workspace, passkeys and sign-out.
 * Each change reloads the page, which reads the account again on the server.
 */
export function Account({ session }: { session: AccountSession }) {
  const { owner, region, passkeys } = session;
  const base = `/auth/${region}`;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [removing, setRemoving] = useState<string | undefined>();

  async function run(task: () => Promise<string | undefined>): Promise<void> {
    setBusy(true);
    setError(undefined);
    const failure = await task();
    if (failure === undefined) {
      window.location.reload();
      return;
    }
    setError(failure);
    setBusy(false);
  }

  function rename(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const name = field(event, "name");
    void run(async () => {
      const renamed = await call(`${base}/update-user`, { name });
      return renamed.ok ? undefined : renamed.message;
    });
  }

  function addPasskey(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const name = field(event, "name");
    void run(async () => {
      if (!browserSupportsWebAuthn()) {
        return "This browser cannot hold passkeys.";
      }
      const options = await call(`${base}/passkey/generate-register-options`);
      if (!options.ok) {
        return options.message;
      }
      if (!hasChallenge<PublicKeyCredentialCreationOptionsJSON>(options.body)) {
        return "The API sent no passkey challenge. Try again.";
      }
      let response;
      try {
        response = await startRegistration({ optionsJSON: options.body });
      } catch (error) {
        return ceremonyFailure(error);
      }
      const added = await call(`${base}/passkey/verify-registration`, { response, name });
      return added.ok ? undefined : added.message;
    });
  }

  function renamePasskey(id: string, event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const name = field(event, "name");
    void run(async () => {
      const renamed = await call(`${base}/passkey/update-passkey`, { id, name });
      return renamed.ok ? undefined : renamed.message;
    });
  }

  function removePasskey(id: string): void {
    void run(async () => {
      const removed = await call(`${base}/passkey/delete-passkey`, { id });
      return removed.ok ? undefined : removed.message;
    });
  }

  function signOut(): void {
    setBusy(true);
    // Out of every Region at once, so that no other session of this browser shows next.
    void call("/auth/sign-out", {}).then(() => window.location.assign("/sign-in"));
  }

  return (
    <div data-island="account">
      <section>
        <h2>Account</h2>
        <form onSubmit={rename}>
          <label>
            Name
            <input name="name" defaultValue={owner.name} maxLength={100} />
          </label>
          <button type="submit" disabled={busy}>
            Save the name
          </button>
        </form>
        <dl>
          <dt>Email address</dt>
          <dd>{owner.email}</dd>
          <dt>Home Region</dt>
          <dd data-region={region}>{regionNames[region]}</dd>
          <dt>Personal Workspace</dt>
          <dd>
            {session.personal_workspace === null
              ? "None"
              : `${session.personal_workspace.name} (${session.personal_workspace.slug})`}
          </dd>
        </dl>
      </section>

      <section>
        <h2>Passkeys</h2>
        {passkeys.length === 0 ? (
          <p>No passkey yet. Add one to sign in with one touch on this device.</p>
        ) : (
          <ul>
            {passkeys.map((passkey) => (
              <li key={passkey.id}>
                <form onSubmit={(event) => renamePasskey(passkey.id, event)}>
                  <input
                    name="name"
                    aria-label="Passkey name"
                    defaultValue={passkey.name ?? ""}
                    maxLength={100}
                  />
                  <span className="note">
                    Added {day(passkey.created_at)}.{" "}
                    {passkey.last_used_at === null
                      ? "Never used to sign in."
                      : `Last used ${day(passkey.last_used_at)}.`}
                  </span>
                  <button type="submit" disabled={busy}>
                    Rename
                  </button>
                  {removing === passkey.id ? (
                    <button type="button" disabled={busy} onClick={() => removePasskey(passkey.id)}>
                      Confirm removal
                    </button>
                  ) : (
                    <button type="button" disabled={busy} onClick={() => setRemoving(passkey.id)}>
                      Remove
                    </button>
                  )}
                </form>
              </li>
            ))}
          </ul>
        )}
        <form onSubmit={addPasskey}>
          <label>
            Name of the new passkey
            <input name="name" placeholder="Work laptop" maxLength={100} />
          </label>
          <button type="submit" disabled={busy}>
            Add a passkey on this device
          </button>
        </form>
        {session.recent_sign_in ? null : (
          <p className="note">
            Adding or removing a passkey needs a sign-in from the last 10 minutes.{" "}
            <a href="/sign-in">Sign in again</a> first.
          </p>
        )}
        <p className="note">An email tells you each time a passkey is added or removed.</p>
      </section>

      <section>
        <button type="button" disabled={busy} onClick={signOut}>
          Sign out
        </button>
      </section>
      {error === undefined ? null : <p role="alert">{error}</p>}
    </div>
  );
}
