import type { PublicKeyCredentialRequestOptionsJSON } from "@simplewebauthn/browser";
import { browserSupportsWebAuthn, startAuthentication } from "@simplewebauthn/browser";
import type { FormEvent } from "react";
import { useState } from "react";
import { call, ceremonyFailure, hasChallenge } from "../auth/client.ts";

type Step = { name: "email" } | { name: "code"; email: string };

/** Where a signed-in Owner lands. */
const signedInPage = "/account";

/**
 * Sign-in and sign-up: a passkey when the device has one, otherwise a code sent by email. A new
 * account is made in the Home Region chosen here, for good (ADR-0012).
 */
export function SignIn() {
  const [step, setStep] = useState<Step>({ name: "email" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();

  async function run(task: () => Promise<string | undefined>): Promise<void> {
    setBusy(true);
    setError(undefined);
    const failure = await task();
    setError(failure);
    setBusy(false);
  }

  function sendCode(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const email = String(form.get("email") ?? "").trim();
    const region = String(form.get("region") ?? "");
    void run(async () => {
      const sent = await call("/auth/code", region === "nearest" ? { email } : { email, region });
      if (!sent.ok) {
        return sent.message;
      }
      setStep({ name: "code", email });
      return undefined;
    });
  }

  function verifyCode(email: string, event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const code = String(new FormData(event.currentTarget).get("code") ?? "").replaceAll(/\s/g, "");
    void run(async () => {
      const verified = await call("/auth/code/verify", { email, code });
      if (!verified.ok) {
        return verified.message;
      }
      window.location.assign(signedInPage);
      return undefined;
    });
  }

  function signInWithPasskey(): void {
    void run(async () => {
      if (!browserSupportsWebAuthn()) {
        return "This browser cannot use passkeys. Sign in with a code instead.";
      }
      const options = await call("/auth/passkey/options");
      if (!options.ok) {
        return options.message;
      }
      if (!hasChallenge<PublicKeyCredentialRequestOptionsJSON>(options.body)) {
        return "The API sent no passkey challenge. Try again.";
      }
      let response;
      try {
        response = await startAuthentication({ optionsJSON: options.body });
      } catch (error) {
        return ceremonyFailure(error);
      }
      const verified = await call("/auth/passkey/verify", { response });
      if (!verified.ok) {
        return verified.message;
      }
      window.location.assign(signedInPage);
      return undefined;
    });
  }

  return (
    <div data-island="sign-in">
      <section>
        <h2>With a passkey</h2>
        <button type="button" disabled={busy} onClick={signInWithPasskey}>
          Sign in with a passkey
        </button>
      </section>
      <section>
        <h2>With a code sent by email</h2>
        {step.name === "email" ? (
          <form onSubmit={sendCode}>
            <label>
              Email address
              <input name="email" type="email" autoComplete="email" required maxLength={254} />
            </label>
            <label>
              Home Region, for a new account
              <select name="region" defaultValue="nearest">
                <option value="nearest">The nearest to me</option>
                <option value="eu">European Union</option>
                <option value="us">United States</option>
              </select>
            </label>
            <p className="note">
              A new account, its email address and its passkeys are stored in this Region only, and
              the Region cannot be changed later. An existing account keeps its Region.
            </p>
            <button type="submit" disabled={busy}>
              Send me a code
            </button>
          </form>
        ) : (
          <form onSubmit={(event) => verifyCode(step.email, event)}>
            <p>
              A 6-digit code is on its way to {step.email}. It is valid for 5 minutes, for 3
              attempts.
            </p>
            <label>
              Code
              <input
                name="code"
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="\s*(\d\s*){6}"
                required
              />
            </label>
            <button type="submit" disabled={busy}>
              Sign in
            </button>
            <button type="button" disabled={busy} onClick={() => setStep({ name: "email" })}>
              Use another address or send a new code
            </button>
          </form>
        )}
      </section>
      {error === undefined ? null : <p role="alert">{error}</p>}
    </div>
  );
}
