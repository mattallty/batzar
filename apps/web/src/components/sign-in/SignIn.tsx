import { ArrowLeftIcon, FingerprintIcon, MailIcon } from "lucide-react";
import type { ComponentType, FormEvent } from "react";
import { useEffect, useRef, useState } from "react";
import { call } from "../../auth/client.ts";
import {
  afterProviderOrCode,
  leaveForProvider,
  signedInPage,
  takeProviderError,
} from "../../auth/landing.ts";
import { signInWithPasskey } from "../../auth/passkeys.ts";
import {
  checkRefusal,
  codeRefusal,
  providerRefusal,
  providerReturn,
  wrongCodeRefusal,
} from "../../auth/refusals.ts";
import { useTurnstile } from "../../hooks/use-turnstile.ts";
import { GitHubMark, GoogleMark } from "@/components/batzar/provider-marks";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Action, Refusal, TurnstileLine } from "./parts.tsx";

/** The providers this page knows how to show, in its order (ADR-0032). */
const knownProviders = [
  { id: "github", name: "GitHub", Mark: GitHubMark },
  { id: "google", name: "Google", Mark: GoogleMark },
] as const satisfies Array<{ id: string; name: string; Mark: ComponentType }>;

type Provider = (typeof knownProviders)[number];

type Step =
  | { name: "ways" }
  | { name: "email"; email: string }
  // When the code stops working, by this browser's clock.
  | { name: "code"; email: string; expiresAt: number };

/** What the page waits for: one request at a time. */
type Busy = Provider["id"] | "passkey" | "send" | "verify";

/** The identifiers in the answer of `GET /auth/providers`. */
function offeredIn(body: unknown): Array<unknown> {
  return typeof body === "object" &&
    body !== null &&
    "providers" in body &&
    Array.isArray(body.providers)
    ? body.providers.map((provider: unknown) =>
        typeof provider === "object" && provider !== null && "id" in provider
          ? provider.id
          : undefined,
      )
    : [];
}

/** The provider's address in the answer that starts a sign-in with it. */
function addressIn(body: unknown): string | undefined {
  return typeof body === "object" &&
    body !== null &&
    "url" in body &&
    typeof body.url === "string" &&
    /^https?:\/\//.test(body.url)
    ? body.url
    : undefined;
}

/** How long a code works, in milliseconds, from the answer of `POST /auth/code`. */
function lifetimeOf(body: unknown): number {
  const seconds =
    typeof body === "object" &&
    body !== null &&
    "expires_in" in body &&
    typeof body.expires_in === "number"
      ? body.expires_in
      : 300;
  return seconds * 1000;
}

/**
 * Sign-in and sign-up, in the order of ADR-0032: GitHub, Google, a passkey, then a code sent by
 * email as the way back. Only the code waits for Turnstile, and it may be asked for before the
 * check is done: it goes out as soon as it passes.
 */
export function SignIn() {
  const [step, setStep] = useState<Step>({ name: "ways" });
  const [busy, setBusy] = useState<Busy | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [notice, setNotice] = useState<string | undefined>();
  // Undefined until the API has said which are offered.
  const [offered, setOffered] = useState<Array<Provider> | undefined>();
  const [providersUnread, setProvidersUnread] = useState(false);
  const turnstile = useTurnstile("sign-in-code");
  const root = useRef<HTMLDivElement>(null);
  // Counts what the page was asked to do: a request the person walked away from, whatever its
  // answer, changes nothing any more.
  const asked = useRef(0);

  useEffect(() => {
    const returned = takeProviderError();
    if (returned !== undefined) {
      queueMicrotask(() => setError(providerReturn(returned)));
    }
    void call("/auth/providers").then((answer) => {
      const ids = answer.ok ? offeredIn(answer.body) : [];
      setOffered(knownProviders.filter(({ id }) => ids.includes(id)));
      setProvidersUnread(!answer.ok);
    });
    // Back from a provider with the browser's button: the page is as it was left, waiting.
    const restored = (event: PageTransitionEvent): void => {
      if (event.persisted) {
        setBusy(undefined);
      }
    };
    window.addEventListener("pageshow", restored);
    return () => window.removeEventListener("pageshow", restored);
  }, []);

  function show(next: Step): void {
    setStep(next);
    setError(undefined);
    setNotice(undefined);
    setBusy(undefined);
  }

  // Each step takes the keyboard where it starts: its field, or the way back to the code.
  const shown = useRef(step.name);
  useEffect(() => {
    if (shown.current !== step.name) {
      shown.current = step.name;
      root.current?.querySelector<HTMLElement>("[data-step-focus]")?.focus();
    }
  }, [step.name]);

  /**
   * Runs one way of signing in; its failure ends the wait, its success leaves the page. `task`
   * asks `current` whether the person still waits for it.
   */
  async function run(
    what: Busy,
    task: (current: () => boolean) => Promise<string | undefined>,
  ): Promise<void> {
    if (busy !== undefined) {
      return;
    }
    setBusy(what);
    setError(undefined);
    setNotice(undefined);
    asked.current += 1;
    const mine = asked.current;
    const current = (): boolean => mine === asked.current;
    const failure = await task(current);
    if (failure !== undefined && current()) {
      setError(failure);
      setBusy(undefined);
    }
  }

  function withProvider({ id, name }: Provider): void {
    void run(id, async () => {
      const started = await call(`/auth/providers/${id}/sign-in`, {
        return_to: afterProviderOrCode(),
      });
      if (!started.ok) {
        if (started.code === "provider_not_offered") {
          setOffered((known) => known?.filter((provider) => provider.id !== id));
        }
        return providerRefusal(started, name);
      }
      const url = addressIn(started.body);
      if (url === undefined) {
        return `The sign-in with ${name} could not start. Try again, or choose another way.`;
      }
      leaveForProvider();
      window.location.assign(url);
      return undefined;
    });
  }

  function withPasskey(): void {
    void run("passkey", async () => {
      const failure = await signInWithPasskey();
      if (failure === undefined) {
        window.location.assign(signedInPage());
      }
      return failure;
    });
  }

  function sendCode(email: string): void {
    const again = step.name === "code";
    void run("send", async (current) => {
      const taken = await turnstile.take();
      if ("why" in taken) {
        return taken.why === "left" ? undefined : checkRefusal("code", taken.why);
      }
      const sent = await call("/auth/code", { email, turnstile_token: taken.token });
      if (!current()) {
        return undefined;
      }
      if (!sent.ok) {
        return codeRefusal(sent);
      }
      show({ name: "code", email, expiresAt: Date.now() + lifetimeOf(sent.body) });
      setNotice(again ? "A new code is on its way. Only this one works now." : undefined);
      return undefined;
    });
  }

  /** Leaves the code for another step, and the request that still runs, if any. */
  function leaveCode(next: Step): void {
    asked.current += 1;
    turnstile.leave();
    show(next);
  }

  function verifyCode(event: FormEvent<HTMLFormElement>, email: string, expiresAt: number): void {
    event.preventDefault();
    const form = event.currentTarget;
    const code = String(new FormData(form).get("code") ?? "").replaceAll(/\s/g, "");
    void run("verify", async (current) => {
      const verified = await call("/auth/code/verify", { email, code });
      if (!current()) {
        return undefined;
      }
      if (verified.ok) {
        window.location.assign(afterProviderOrCode());
        return undefined;
      }
      if (verified.code === "waitlisted") {
        window.location.assign("/waitlist/joined");
        return undefined;
      }
      // The next code typed replaces this one.
      form.querySelector("input")?.select();
      return wrongCodeRefusal(verified, Date.now() >= expiresAt);
    });
  }

  const sending = turnstile.check === "passed" ? "Sending…" : "Sending once the check passes…";

  return (
    <div ref={root} data-island="sign-in" className="mt-7">
      {step.name === "ways" ? (
        <div className="grid gap-5">
          <Refusal>{error}</Refusal>
          {offered === undefined || offered.length > 0 ? (
            <div
              className="grid gap-2"
              aria-busy={offered === undefined || undefined}
              data-providers
            >
              {offered === undefined
                ? knownProviders.map(({ id }) => <Skeleton key={id} className="h-11 rounded-lg" />)
                : offered.map((provider, index) => (
                    <Action
                      key={provider.id}
                      variant={index === 0 ? "default" : "outline"}
                      className="justify-start"
                      icon={<provider.Mark />}
                      working={busy === provider.id}
                      disabled={busy !== undefined}
                      onClick={() => withProvider(provider)}
                    >
                      {busy === provider.id
                        ? `Opening ${provider.name}…`
                        : `Continue with ${provider.name}`}
                    </Action>
                  ))}
            </div>
          ) : null}
          {providersUnread ? (
            <p className="text-sm text-muted-foreground">
              Sign-in with GitHub and Google could not be loaded. Reload the page to see it.
            </p>
          ) : null}
          {offered?.length === 0 ? null : (
            <p className="flex items-center gap-3 text-xs text-muted-foreground before:h-px before:flex-1 before:bg-border after:h-px after:flex-1 after:bg-border">
              already have an account
            </p>
          )}
          <Action
            variant="secondary"
            className="justify-start"
            icon={<FingerprintIcon />}
            working={busy === "passkey"}
            disabled={busy !== undefined}
            onClick={withPasskey}
          >
            {busy === "passkey" ? "Waiting for your passkey…" : "Sign in with a passkey"}
          </Action>
          <Action
            variant="ghost"
            className="text-muted-foreground"
            icon={<MailIcon />}
            disabled={busy !== undefined}
            onClick={() => show({ name: "email", email: "" })}
            data-step-focus
          >
            Email me a code instead
          </Action>
        </div>
      ) : (
        <div>
          <Button
            variant="ghost"
            className="-ml-2.5 text-muted-foreground"
            onClick={() => leaveCode({ name: "ways" })}
          >
            <ArrowLeftIcon /> All the ways to sign in
          </Button>
          {step.name === "email" ? (
            <form
              key="email"
              className="mt-4"
              onSubmit={(event) => {
                event.preventDefault();
                sendCode(String(new FormData(event.currentTarget).get("email") ?? "").trim());
              }}
            >
              <h2 className="text-lg font-semibold tracking-tight">Email me a code</h2>
              <FieldGroup className="mt-4">
                <Refusal>{error}</Refusal>
                <Field>
                  <FieldLabel htmlFor="email">Email address</FieldLabel>
                  <Input
                    id="email"
                    name="email"
                    type="email"
                    autoComplete="email"
                    required
                    maxLength={254}
                    defaultValue={step.email}
                    readOnly={busy !== undefined}
                    className="h-11"
                    aria-describedby="email-note"
                    data-step-focus
                  />
                  <FieldDescription id="email-note">
                    We send 6 digits, which work for 5 minutes. Your account is stored in the
                    European Union.
                  </FieldDescription>
                </Field>
                <Action type="submit" working={busy === "send"} disabled={busy !== undefined}>
                  {busy === "send" ? sending : "Send the code"}
                </Action>
              </FieldGroup>
            </form>
          ) : (
            <form
              key="code"
              className="mt-4"
              onSubmit={(event) => verifyCode(event, step.email, step.expiresAt)}
            >
              <h2 className="text-lg font-semibold tracking-tight">Check your email</h2>
              <p className="mt-1 text-sm text-pretty text-muted-foreground">
                A 6-digit code is on its way to{" "}
                <span className="wrap-anywhere text-foreground">{step.email}</span>. It works for 5
                minutes and 3 attempts.
              </p>
              <FieldGroup className="mt-4">
                <Refusal>{error}</Refusal>
                {notice === undefined ? null : (
                  <p role="status" className="text-sm">
                    {notice}
                  </p>
                )}
                <Field>
                  <FieldLabel htmlFor="code">Code</FieldLabel>
                  <Input
                    id="code"
                    name="code"
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    pattern="\s*(\d\s*){6}"
                    title="The 6 digits of the code"
                    required
                    className="h-12 text-center font-mono text-xl tracking-[0.4em] md:text-xl"
                    data-step-focus
                  />
                </Field>
                <Action type="submit" working={busy === "verify"} disabled={busy !== undefined}>
                  {busy === "verify" ? "Checking the code…" : "Sign in"}
                </Action>
                <div className="flex flex-wrap justify-between gap-2">
                  <Button
                    variant="ghost"
                    className="-ml-2.5 text-muted-foreground data-disabled:opacity-50"
                    focusableWhenDisabled
                    disabled={busy !== undefined}
                    onClick={() => sendCode(step.email)}
                  >
                    {busy === "send" ? sending : "Send a new code"}
                  </Button>
                  <Button
                    variant="ghost"
                    className="-mr-2.5 text-muted-foreground"
                    onClick={() => leaveCode({ name: "email", email: step.email })}
                  >
                    Use another address
                  </Button>
                </div>
              </FieldGroup>
            </form>
          )}
        </div>
      )}
      <TurnstileLine turnstile={turnstile} waitsFor="the emailed code" />
    </div>
  );
}
