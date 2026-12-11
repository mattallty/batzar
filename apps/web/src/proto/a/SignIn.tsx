// PROTOTYPE (website directions), A "Lease": sign-in, one centred column in a clear order.
import { useState } from "react";
import { ArrowLeft, Fingerprint, Loader2, Mail, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { InputOTP, InputOTPGroup, InputOTPSlot } from "@/components/ui/input-otp";
import { Label } from "@/components/ui/label";
import { useSignIn } from '../flow.ts';
import type { Scenario } from '../flow.ts';
import { GitHubMark, GoogleMark } from "../icons.tsx";
import { Wordmark } from "./parts.tsx";

function TurnstileLine({ state, onSolve }: { state: string; onSolve: () => void }) {
  if (state === "interactive")
    {return (
      <div className="mt-6 rounded-lg border border-signal/40 bg-signal/10 p-3 text-sm">
        <p>
          To send a code by email, confirm you're a person. GitHub, Google and passkeys work
          meanwhile.
        </p>
        <Button size="sm" variant="outline" className="mt-2" onClick={onSolve}>
          <ShieldCheck /> I'm a person
        </Button>
      </div>
    );}
  return (
    <p
      className="mt-6 flex items-center justify-center gap-2 text-xs text-muted-foreground"
      aria-live="polite"
    >
      <span
        className={`size-1.5 rounded-full ${state === "passed" ? "bg-emerald-400" : "animate-pulse bg-signal"}`}
      />
      {state === "passed"
        ? "Browser checked by Cloudflare Turnstile"
        : "Checking this browser in the background…"}
    </p>
  );
}

export function SignIn({ scenario }: { scenario: Scenario }) {
  const f = useSignIn(scenario, "a");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const s = f.step;

  return (
    <div className="grid min-h-dvh place-items-center bg-[radial-gradient(45%_40%_at_50%_0%,color-mix(in_oklch,var(--signal)_12%,transparent),transparent)] px-4 py-16">
      <div className="w-full max-w-sm rounded-2xl border border-border bg-card/60 p-8 shadow-[0_30px_80px_-30px_rgba(0,0,0,0.7)] backdrop-blur">
        <Wordmark />

        {s.name === "choose" && (
          <>
            <h1 className="mt-8 text-2xl font-semibold tracking-tight">Sign in to Batzar</h1>
            <p className="mt-1.5 text-sm text-muted-foreground">
              No password. New here? You'll join the waitlist.
            </p>
            <div className="mt-7 grid gap-2">
              <Button
                size="lg"
                className="h-11 justify-start gap-3 px-4"
                onClick={() => f.oauth("GitHub")}
              >
                <GitHubMark /> Continue with GitHub
              </Button>
              <Button
                size="lg"
                variant="outline"
                className="h-11 justify-start gap-3 px-4"
                onClick={() => f.oauth("Google")}
              >
                <GoogleMark /> Continue with Google
              </Button>
            </div>
            <div className="my-5 flex items-center gap-3 text-xs text-muted-foreground">
              <span className="h-px flex-1 bg-border" /> already have an account{" "}
              <span className="h-px flex-1 bg-border" />
            </div>
            <Button
              size="lg"
              variant="secondary"
              className="h-11 w-full justify-start gap-3 px-4"
              onClick={f.passkey}
            >
              <Fingerprint /> Sign in with a passkey
            </Button>
            <button
              onClick={f.email}
              className="mt-4 flex w-full items-center justify-center gap-2 text-sm text-muted-foreground hover:text-foreground"
            >
              <Mail className="size-4" /> Lost your devices? Email me a code
            </button>
          </>
        )}

        {s.name === "redirecting" && (
          <Pending
            title={`Continuing with ${s.provider}…`}
            text={`${s.provider} asks you to allow Batzar to read your email address.`}
          />
        )}
        {s.name === "passkey" && (
          <Pending
            title="Waiting for your passkey…"
            text="Touch your security key, or confirm on your device."
          />
        )}

        {s.name === "email" && (
          <form
            className="mt-8"
            onSubmit={(e) => {
              e.preventDefault();
              f.sendCode(email);
            }}
          >
            <Back onClick={f.back} />
            <h1 className="mt-4 text-2xl font-semibold tracking-tight">Email me a code</h1>
            <p className="mt-1.5 text-sm text-muted-foreground">
              We send a 6-digit code. It works for 10 minutes.
            </p>
            <Label htmlFor="email" className="mt-6">
              Email address
            </Label>
            <Input
              id="email"
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="mt-2 h-10"
              autoFocus
            />
            <Button
              type="submit"
              size="lg"
              className="mt-4 h-10 w-full"
              disabled={f.queued !== null}
            >
              {f.queued !== null ? (
                <>
                  <Loader2 className="animate-spin" /> Sending once the check passes
                </>
              ) : (
                "Send the code"
              )}
            </Button>
          </form>
        )}

        {s.name === "code" && (
          <div className="mt-8">
            <Back onClick={f.back} />
            <h1 className="mt-4 text-2xl font-semibold tracking-tight">Check your email</h1>
            <p className="mt-1.5 text-sm text-muted-foreground">
              Enter the code sent to <span className="text-foreground">{s.email}</span>.
            </p>
            <InputOTP
              maxLength={6}
              value={code}
              onChange={(v) => {
                setCode(v);
                f.verify(v, s.email);
              }}
              autoFocus
              containerClassName="mt-6"
            >
              <InputOTPGroup>
                {[0, 1, 2, 3, 4, 5].map((i) => (
                  <InputOTPSlot key={i} index={i} className="h-11 w-11 text-base" />
                ))}
              </InputOTPGroup>
            </InputOTP>
            <p className="mt-4 text-xs text-muted-foreground">
              Any 6 digits work in this prototype.
            </p>
          </div>
        )}

        {s.name === "waitlist" && (
          <div className="mt-8">
            <span className="inline-flex items-center gap-2 rounded-full border border-signal/40 bg-signal/10 px-3 py-1 text-xs text-signal">
              <span className="size-1.5 rounded-full bg-signal" /> On the waitlist
            </span>
            <h1 className="mt-4 text-2xl font-semibold tracking-tight">You're on the waitlist</h1>
            <p className="mt-2 text-sm text-muted-foreground text-pretty">
              You signed in with {s.via} as <span className="text-foreground">{s.email}</span>,
              which has no Batzar account yet. We open accounts by hand during the private alpha,
              and we'll email you when yours is ready.
            </p>
            <div className="mt-6 rounded-lg border border-border bg-card p-4 text-sm">
              <p className="font-medium">Invited by a team?</p>
              <p className="mt-1 text-muted-foreground">
                Sign in with the address the invitation went to: it lets you in directly.
              </p>
            </div>
            <Button variant="ghost" className="mt-4 -ml-2.5" render={<a href="/proto/a" />}>
              Back to batzar.io
            </Button>
          </div>
        )}

        {s.name === "in" && (
          <Pending title="Signed in" text={`With ${s.via}. Opening your home…`} />
        )}

        {(s.name === "choose" || s.name === "email") && (
          <TurnstileLine state={f.turnstile} onSolve={f.solveChallenge} />
        )}
      </div>
    </div>
  );
}

function Pending({ title, text }: { title: string; text: string }) {
  return (
    <div className="mt-8 py-6 text-center">
      <Loader2 className="mx-auto size-6 animate-spin text-signal" />
      <h1 className="mt-4 text-lg font-semibold">{title}</h1>
      <p className="mt-1 text-sm text-muted-foreground">{text}</p>
    </div>
  );
}

function Back({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"
    >
      <ArrowLeft className="size-4" /> All the ways to sign in
    </button>
  );
}
