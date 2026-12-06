import type { PublicKeyCredentialRequestOptionsJSON } from "@simplewebauthn/browser";
import { browserSupportsWebAuthn, startAuthentication } from "@simplewebauthn/browser";
import type { FormEvent } from "react";
import { useEffect, useRef, useState } from "react";
import { call, ceremonyFailure, hasChallenge } from "../auth/client.ts";
import { loadTurnstile } from "../auth/turnstile.ts";
import type { TurnstileWidget } from "../auth/turnstile.ts";

type Step = { name: "email" } | { name: "code"; email: string };

/** The Turnstile site key in the answer of `/auth/code/options`. */
function siteKeyOf(body: unknown): string | undefined {
  return typeof body === "object" &&
    body !== null &&
    "turnstile_site_key" in body &&
    typeof body.turnstile_site_key === "string"
    ? body.turnstile_site_key
    : undefined;
}

/**
 * Where a signed-in Owner lands: the page of this site that sent them to sign in, such as the
 * claim page, named by `next`; otherwise their account.
 */
function signedInPage(): string {
  const next = new URLSearchParams(window.location.search).get("next");
  if (next !== null && URL.canParse(next, window.location.origin)) {
    const target = new URL(next, window.location.origin);
    if (target.origin === window.location.origin) {
      return `${target.pathname}${target.search}`;
    }
  }
  return "/account";
}

/**
 * Sign-in and sign-up: a passkey when the device has one, otherwise a code sent by email. A new
 * account is made in the Home Region chosen here, for good (ADR-0012).
 */
export function SignIn() {
  const [step, setStep] = useState<Step>({ name: "email" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  // Turnstile's token, which a code request needs; `unavailable` when codes cannot be sent.
  const [token, setToken] = useState<string | undefined>();
  const [unavailable, setUnavailable] = useState<string | undefined>();
  const container = useRef<HTMLDivElement>(null);
  const widget = useRef<{ turnstile: TurnstileWidget; id: string } | undefined>(undefined);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const options = await call("/auth/code/options");
      const key = options.ok ? siteKeyOf(options.body) : undefined;
      if (key === undefined) {
        setUnavailable(options.ok ? "Sign-in codes are not available right now." : options.message);
        return;
      }
      let turnstile: TurnstileWidget;
      try {
        turnstile = await loadTurnstile();
      } catch {
        setUnavailable("The check that you are a person could not load. Reload the page.");
        return;
      }
      if (cancelled || container.current === null) {
        return;
      }
      const id = turnstile.render(container.current, {
        sitekey: key,
        action: "sign-in-code",
        appearance: "interaction-only",
        callback: setToken,
        "expired-callback": () => setToken(undefined),
        "error-callback": () => {
          setToken(undefined);
          setUnavailable(
            "The check that you are a person failed. Reload the page, or sign in with a passkey.",
          );
        },
      });
      widget.current = { turnstile, id };
    })();
    return () => {
      cancelled = true;
      if (widget.current !== undefined) {
        widget.current.turnstile.remove(widget.current.id);
        widget.current = undefined;
      }
    };
  }, []);

  /** A token serves once: the widget makes a new one for the next request. */
  function renewToken(): void {
    setToken(undefined);
    if (widget.current !== undefined) {
      widget.current.turnstile.reset(widget.current.id);
    }
  }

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
    if (token === undefined) {
      setError("Wait for the check that you are a person, then try again.");
      return;
    }
    const request = { email, turnstile_token: token };
    void run(async () => {
      const sent = await call(
        "/auth/code",
        region === "nearest" ? request : { ...request, region },
      );
      if (!sent.ok) {
        renewToken();
        return sent.message;
      }
      // Spent: the widget makes a new one when this browser goes back for another code.
      setToken(undefined);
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
      window.location.assign(signedInPage());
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
      window.location.assign(signedInPage());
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
            <button type="submit" disabled={busy || token === undefined}>
              Send me a code
            </button>
            {unavailable === undefined ? (
              token === undefined ? (
                <p className="note">Checking that you are a person…</p>
              ) : null
            ) : (
              <p role="alert">{unavailable}</p>
            )}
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
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                renewToken();
                setStep({ name: "email" });
              }}
            >
              Use another address or send a new code
            </button>
          </form>
        )}
        <div ref={container} data-turnstile />
      </section>
      {error === undefined ? null : <p role="alert">{error}</p>}
    </div>
  );
}
