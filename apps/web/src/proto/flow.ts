// PROTOTYPE (website directions): the sign-in flow and the theme, faked in memory. Nothing calls the API.
import { useCallback, useEffect, useState } from "react";

/** Who is signing in, picked from the prototype bar: an Owner, a new person, or one with an Invitation. */
export type Scenario = "owner" | "new" | "invited";

export type Step =
  | { name: "choose" }
  | { name: "redirecting"; provider: "GitHub" | "Google" }
  | { name: "passkey" }
  | { name: "email" }
  | { name: "code"; email: string }
  | { name: "waitlist"; email: string; via: string }
  | { name: "in"; via: string };

/** Turnstile runs in the background: it never blocks GitHub, Google or a passkey, only the emailed code waits on it. */
export type Turnstile = "checking" | "passed" | "interactive";

export function useSignIn(scenario: Scenario, dir: string) {
  const [step, setStep] = useState<Step>({ name: "choose" });
  const [turnstile, setTurnstile] = useState<Turnstile>("checking");
  const [queued, setQueued] = useState<string | null>(null);

  // `?step=` opens a state directly, for screenshots and reviews.
  useEffect(() => {
    const at = new URLSearchParams(location.search).get("step");
    if (at === "waitlist") setStep({ name: "waitlist", email: "ada@example.com", via: "Google" });
    if (at === "email") setStep({ name: "email" });
    if (at === "code") setStep({ name: "code", email: "matt@example.com" });
  }, []);

  useEffect(() => {
    const slow = new URLSearchParams(location.search).get("turnstile");
    if (slow === "interactive") {
      const t = setTimeout(() => setTurnstile("interactive"), 1200);
      return () => clearTimeout(t);
    }
    const t = setTimeout(() => setTurnstile("passed"), slow === "slow" ? 9000 : 2200);
    return () => clearTimeout(t);
  }, []);

  const land = useCallback(
    (via: string, email: string) => {
      if (scenario === "new") setStep({ name: "waitlist", email, via });
      else {
        setStep({ name: "in", via });
        setTimeout(() => {
          location.href = `/proto/${dir}/app${scenario === "invited" ? "?state=empty&invited=1" : ""}`;
        }, 1100);
      }
    },
    [scenario, dir],
  );

  // An emailed code asked for before the check passed is sent as soon as it does.
  useEffect(() => {
    if (turnstile === "passed" && queued !== null) {
      setStep({ name: "code", email: queued });
      setQueued(null);
    }
  }, [turnstile, queued]);

  return {
    step,
    turnstile,
    queued,
    oauth(provider: "GitHub" | "Google") {
      setStep({ name: "redirecting", provider });
      setTimeout(() => land(provider, provider === "GitHub" ? "octo@example.com" : "ada@example.com"), 1400);
    },
    passkey() {
      setStep({ name: "passkey" });
      setTimeout(() => land("a passkey", "matt@example.com"), 1400);
    },
    email() {
      setStep({ name: "email" });
    },
    sendCode(email: string) {
      if (turnstile === "passed") setStep({ name: "code", email });
      else setQueued(email);
    },
    solveChallenge() {
      setTurnstile("passed");
    },
    verify(code: string, email: string) {
      if (code.length === 6) land("an emailed code", email);
    },
    back() {
      setQueued(null);
      setStep({ name: "choose" });
    },
  };
}

/** The Owner pages' light and dark theme, kept per direction in this browser. */
export function useTheme(dir: string) {
  const key = `proto-theme-${dir}`;
  const [theme, setTheme] = useState<"dark" | "light">("dark");
  useEffect(() => {
    const saved = new URLSearchParams(location.search).get("theme") ?? localStorage.getItem(key);
    if (saved === "light" || saved === "dark") setTheme(saved);
  }, [key]);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  return {
    theme,
    toggle() {
      const next = theme === "dark" ? "light" : "dark";
      localStorage.setItem(key, next);
      setTheme(next);
    },
  };
}

export function useCopy() {
  const [copied, setCopied] = useState<string | null>(null);
  return {
    copied,
    copy(text: string) {
      void navigator.clipboard?.writeText(text);
      setCopied(text);
      setTimeout(() => setCopied(null), 1400);
    },
  };
}
