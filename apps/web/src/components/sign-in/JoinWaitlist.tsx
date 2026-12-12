import type { FormEvent } from "react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { call } from "../../auth/client.ts";
import { checkRefusal, waitlistRefusal } from "../../auth/refusals.ts";
import { useTurnstile } from "../../hooks/use-turnstile.ts";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Action, Refusal, TurnstileLine } from "./parts.tsx";

/** The longest note the API takes. */
const noteLength = 1000;

const never = (): (() => void) => () => undefined;

/**
 * The form that joins the Waitlist (ADR-0033): an address and what the person would use Batzar for.
 * It may be sent before Turnstile is done: it goes out as soon as the check passes.
 */
export function JoinWaitlist() {
  // The form is written on the server: sent before this island runs, it would put the address in
  // the page's own.
  const ready = useSyncExternalStore(
    never,
    () => true,
    () => false,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const turnstile = useTurnstile("waitlist");
  useEffect(() => {
    const restored = (event: PageTransitionEvent): void => {
      if (event.persisted) {
        setBusy(false);
      }
    };
    window.addEventListener("pageshow", restored);
    return () => window.removeEventListener("pageshow", restored);
  }, []);

  async function ask(email: string, note: string): Promise<string | undefined> {
    if (note === "") {
      return "Say in a few words what you would use Batzar for.";
    }
    const taken = await turnstile.take();
    if ("why" in taken) {
      return taken.why === "left" ? undefined : checkRefusal("waitlist", taken.why);
    }
    const joined = await call("/auth/waitlist", { email, note, turnstile_token: taken.token });
    return joined.ok ? undefined : waitlistRefusal(joined);
  }

  async function join(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) {
      return;
    }
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError(undefined);
    const failure = await ask(
      String(form.get("email") ?? "").trim(),
      String(form.get("note") ?? "").trim(),
    );
    if (failure === undefined) {
      window.location.assign("/waitlist/joined");
      return;
    }
    setError(failure);
    setBusy(false);
  }

  return (
    <div data-island="join-waitlist" className="mt-7">
      <form
        onSubmit={(event) => {
          void join(event);
        }}
      >
        <FieldGroup>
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
              readOnly={busy}
              className="h-11"
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="note">What would you use Batzar for?</FieldLabel>
            <Textarea
              id="note"
              name="note"
              required
              maxLength={noteLength}
              readOnly={busy}
              className="min-h-24"
              aria-describedby="note-help"
            />
            <FieldDescription id="note-help">
              A few words: your agents, your project, your team. It helps us choose whom to let in
              next.
            </FieldDescription>
          </Field>
          <Action
            type="submit"
            working={busy}
            disabled={busy || !ready}
            // Before the island runs, the browser itself must refuse to send the form, which only the
            // `disabled` attribute does. No dimming for that moment: the button would blink.
            focusableWhenDisabled={ready}
            className={ready ? undefined : "disabled:opacity-100 data-disabled:opacity-100"}
          >
            {busy
              ? turnstile.check === "passed"
                ? "Joining…"
                : "Joining once the check passes…"
              : "Join the Waitlist"}
          </Action>
        </FieldGroup>
      </form>
      <TurnstileLine turnstile={turnstile} waitsFor="this form" />
    </div>
  );
}
