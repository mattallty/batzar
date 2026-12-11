// PROTOTYPE (website directions), B "Console": sign-in as a keyboard-first list, with a log of what happens.
import { useEffect, useState } from "react";
import { Fingerprint, Mail } from "lucide-react";
import { InputOTP, InputOTPGroup, InputOTPSlot } from "@/components/ui/input-otp";
import { type Scenario, useSignIn } from "../flow.ts";
import { GitHubMark, GoogleMark } from "../icons.tsx";
import { Wordmark } from "./parts.tsx";

export function SignIn({ scenario }: { scenario: Scenario }) {
  const f = useSignIn(scenario, "b");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const s = f.step;

  const options = [
    { key: "g", icon: <GitHubMark />, label: "Continue with GitHub", run: () => f.oauth("GitHub"), primary: true },
    { key: "o", icon: <GoogleMark />, label: "Continue with Google", run: () => f.oauth("Google"), primary: true },
    { key: "p", icon: <Fingerprint className="size-4" />, label: "Sign in with a passkey", run: f.passkey },
    { key: "e", icon: <Mail className="size-4" />, label: "Email me a code", run: f.email },
  ];

  useEffect(() => {
    if (s.name !== "choose") return;
    function onKey(e: KeyboardEvent) {
      if ((e.target as HTMLElement).closest("input")) return;
      options.find((o) => o.key === e.key)?.run();
    }
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  });

  const log: string[] = [
    f.turnstile === "passed" ? "✓ turnstile: browser checked" : f.turnstile === "interactive" ? "! turnstile: asks for a click before an email goes out" : "… turnstile: checking in the background (nothing waits on it)",
  ];
  if (s.name === "redirecting") log.push(`→ redirecting to ${s.provider}`);
  if (s.name === "passkey") log.push("… waiting for the authenticator");
  if (f.queued) log.push(`… code for ${f.queued} queued until the check passes`);
  if (s.name === "code") log.push(`✓ code sent to ${s.email}`);
  if (s.name === "waitlist") log.push(`✓ signed in with ${s.via}`, "! no account for this address: added to the waitlist");
  if (s.name === "in") log.push(`✓ signed in with ${s.via}`, "→ opening your home");

  return (
    <div className="mx-auto grid min-h-dvh max-w-[1100px] content-center gap-12 px-6 py-16 lg:grid-cols-[1fr_440px]">
      <div className="hidden lg:block">
        <Wordmark />
        <h1 className="mt-10 font-display text-4xl font-semibold tracking-[-0.03em]">Sign in. No password.</h1>
        <p className="mt-4 max-w-md text-muted-foreground">
          GitHub or Google first. A passkey if you set one up. An emailed code when you've lost every device. New here? You'll join the waitlist.
        </p>
        <div className="mt-10 rounded-sm border border-border bg-card p-4 font-mono text-[12.5px] leading-relaxed" aria-live="polite">
          {log.map((l) => (
            <p key={l} className={l.startsWith("✓") ? "text-primary" : l.startsWith("!") ? "text-signal" : "text-muted-foreground"}>{l}</p>
          ))}
        </div>
      </div>

      <div className="rounded-md border border-border bg-card p-2">
        {s.name === "choose" && (
          <ul className="font-sans">
            {options.map((o, i) => (
              <li key={o.key}>
                {i === 2 && <p className="px-3 pt-4 pb-2 font-mono text-[11px] text-muted-foreground">already have an account</p>}
                <button
                  onClick={o.run}
                  className={`flex w-full items-center gap-3 rounded-sm px-3 py-3 text-left text-[15px] ${o.primary ? "hover:bg-primary hover:text-primary-foreground" : "text-muted-foreground hover:bg-accent hover:text-foreground"}`}
                >
                  {o.icon}
                  <span className="flex-1">{o.label}</span>
                  <kbd className="rounded-sm border border-current/30 px-1.5 font-mono text-[11px] opacity-70">{o.key}</kbd>
                </button>
              </li>
            ))}
          </ul>
        )}

        {(s.name === "redirecting" || s.name === "passkey" || s.name === "in") && (
          <p className="px-4 py-10 font-mono text-sm">
            {s.name === "redirecting" ? `Continuing with ${s.provider}…` : s.name === "passkey" ? "Touch your security key, or confirm on your device…" : "Signed in. Opening your home…"}
            <span className="ml-1 inline-block h-4 w-2 translate-y-0.5 animate-pulse bg-primary" />
          </p>
        )}

        {s.name === "email" && (
          <form className="p-4" onSubmit={(e) => { e.preventDefault(); f.sendCode(email); }}>
            <button type="button" onClick={f.back} className="font-mono text-xs text-muted-foreground hover:text-foreground">← back</button>
            <label className="mt-6 block font-mono text-xs text-muted-foreground" htmlFor="b-email">email</label>
            <input id="b-email" type="email" required autoFocus value={email} onChange={(e) => setEmail(e.target.value)} className="mt-2 w-full rounded-sm border border-input bg-background px-3 py-2.5 font-mono text-sm outline-none focus:border-primary" />
            {f.turnstile === "interactive" && (
              <button type="button" onClick={f.solveChallenge} className="mt-3 w-full rounded-sm border border-signal/50 px-3 py-2 text-left text-sm text-signal">
                ☐ Confirm you're a person to send the code
              </button>
            )}
            <button disabled={f.queued !== null} className="mt-3 w-full rounded-sm bg-primary px-3 py-2.5 font-mono text-sm text-primary-foreground disabled:opacity-60">
              {f.queued ? "queued, sending after the check…" : "send the code ↵"}
            </button>
          </form>
        )}

        {s.name === "code" && (
          <div className="p-4">
            <button onClick={f.back} className="font-mono text-xs text-muted-foreground hover:text-foreground">← back</button>
            <p className="mt-6 text-sm">The 6-digit code sent to <span className="font-mono text-primary">{s.email}</span>:</p>
            <InputOTP maxLength={6} value={code} autoFocus onChange={(v) => { setCode(v); f.verify(v, s.email); }} containerClassName="mt-4">
              <InputOTPGroup>
                {[0, 1, 2, 3, 4, 5].map((i) => <InputOTPSlot key={i} index={i} className="h-12 w-12 font-mono text-lg" />)}
              </InputOTPGroup>
            </InputOTP>
          </div>
        )}

        {s.name === "waitlist" && (
          <div className="p-5">
            <p className="font-mono text-xs text-signal">status: waitlisted</p>
            <h2 className="mt-3 font-display text-2xl font-semibold">You're on the waitlist.</h2>
            <p className="mt-3 text-[15px] text-muted-foreground">
              <span className="font-mono text-foreground">{s.email}</span> has no account yet. We open accounts by hand during the private alpha, and we'll email you when yours opens.
            </p>
            <p className="mt-5 border-l-2 border-primary pl-3 text-sm text-muted-foreground">
              Invited to a Workspace? Sign in with the address the invitation went to, and you're in.
            </p>
            <a href="/proto/b" className="mt-6 inline-block font-mono text-xs text-muted-foreground hover:text-foreground">← batzar.io</a>
          </div>
        )}
      </div>
    </div>
  );
}
