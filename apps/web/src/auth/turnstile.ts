/**
 * Cloudflare Turnstile in the browser: the check that a person, not a script, asks for a sign-in
 * code, since each code costs an email from the day's quota, or joins the Waitlist. The API checks
 * the token. `src/hooks/use-turnstile.ts` runs it for a form.
 */

const script = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

export interface TurnstileWidget {
  render(
    container: HTMLElement,
    options: {
      sitekey: string;
      action: string;
      appearance: "always" | "execute" | "interaction-only";
      callback: (token: string) => void;
      "expired-callback": () => void;
      "error-callback": () => void;
      "before-interactive-callback": () => void;
      "after-interactive-callback": () => void;
    },
  ): string;
  reset(id: string): void;
  remove(id: string): void;
}

function isTurnstile(value: unknown): value is TurnstileWidget {
  return (
    typeof value === "object" &&
    value !== null &&
    "render" in value &&
    typeof value.render === "function" &&
    "reset" in value &&
    typeof value.reset === "function" &&
    "remove" in value &&
    typeof value.remove === "function"
  );
}

let loading: Promise<TurnstileWidget> | undefined;

/** Loads Turnstile's script once, and resolves with its API. A load that failed may be tried again. */
export function loadTurnstile(): Promise<TurnstileWidget> {
  loading ??= new Promise<TurnstileWidget>((resolve, reject) => {
    const element = document.createElement("script");
    element.src = script;
    element.async = true;
    element.addEventListener("load", () => {
      const api: unknown = "turnstile" in window ? window.turnstile : undefined;
      if (isTurnstile(api)) {
        resolve(api);
      } else {
        reject(new Error("Turnstile did not load."));
      }
    });
    element.addEventListener("error", () => reject(new Error("Turnstile did not load.")));
    // Not `append`: the Workers types give `Element` an `append` of their own.
    document.head.insertAdjacentElement("beforeend", element);
  }).catch((error: unknown) => {
    loading = undefined;
    throw error;
  });
  return loading;
}
