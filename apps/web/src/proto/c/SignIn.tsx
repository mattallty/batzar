// PROTOTYPE (website directions), C "Bazaar": sign-in on a split screen, an admission ticket on the left.
import { useState } from "react";
import { ArrowLeft, Fingerprint, Loader2, Mail } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { InputOTP, InputOTPGroup, InputOTPSlot } from "@/components/ui/input-otp";
import { type Scenario, useSignIn } from "../flow.ts";
import { GitHubMark, GoogleMark } from "../icons.tsx";
import { Ticket, Wordmark } from "./parts.tsx";

export function SignIn({ scenario }: { scenario: Scenario }) {
  const f = useSignIn(scenario, "c");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const s = f.step;
  const big = "h-14 w-full justify-start gap-3 rounded-2xl px-5 text-base";

  return (
    <div className="grid min-h-dvh lg:grid-cols-[1fr_1.1fr]">
      <aside className="relative hidden flex-col justify-between overflow-hidden bg-card p-12 lg:flex">
        <Wordmark />
        <Ticket tone="primary" className="mx-auto w-full max-w-sm -rotate-3 px-10 py-9 shadow-2xl">
          <p className="text-sm opacity-70">Admission</p>
          <p className="mt-1 font-display text-4xl font-extrabold tracking-tight">{s.name === "waitlist" ? "Waitlist" : "Owner"}</p>
          <div className="mt-6 border-t border-dashed border-current/30 pt-4 text-sm opacity-80">
            {s.name === "waitlist" ? "Held for you. We open accounts by hand." : "One account for you, as many Agents as you claim."}
          </div>
        </Ticket>
        <p className="max-w-sm text-sm text-muted-foreground">Batzar keeps no password. Your data stays in the EU.</p>
      </aside>

      <main className="flex items-center justify-center px-6 py-16">
        <div className="w-full max-w-md">
          <div className="lg:hidden"><Wordmark /></div>

          {s.name === "choose" && (
            <>
              <h1 className="mt-8 font-display text-5xl font-extrabold tracking-[-0.04em] lg:mt-0">Welcome in.</h1>
              <p className="mt-3 text-muted-foreground">New to Batzar? Sign in the same way: you'll join the waitlist.</p>
              <div className="mt-10 grid gap-3">
                <Button size="lg" className={big} onClick={() => f.oauth("GitHub")}><GitHubMark className="size-5" /> Continue with GitHub</Button>
                <Button size="lg" variant="secondary" className={big} onClick={() => f.oauth("Google")}><GoogleMark className="size-5" /> Continue with Google</Button>
              </div>
              <div className="mt-8 flex flex-wrap gap-2">
                <Button variant="outline" className="h-10 rounded-full px-4" onClick={f.passkey}><Fingerprint /> Use a passkey</Button>
                <Button variant="ghost" className="h-10 rounded-full px-4 text-muted-foreground" onClick={f.email}><Mail /> Email me a code</Button>
              </div>
            </>
          )}

          {(s.name === "redirecting" || s.name === "passkey" || s.name === "in") && (
            <div className="mt-8 lg:mt-0">
              <Loader2 className="size-8 animate-spin text-primary" />
              <h1 className="mt-6 font-display text-4xl font-extrabold tracking-tight">
                {s.name === "redirecting" ? `Off to ${s.provider}…` : s.name === "passkey" ? "Your passkey, please." : "You're in."}
              </h1>
              <p className="mt-3 text-muted-foreground">
                {s.name === "redirecting" ? `${s.provider} asks you to share your email address with Batzar.` : s.name === "passkey" ? "Touch your key, or confirm on your device." : "Opening your home…"}
              </p>
            </div>
          )}

          {s.name === "email" && (
            <form className="mt-8 lg:mt-0" onSubmit={(e) => { e.preventDefault(); f.sendCode(email); }}>
              <button type="button" onClick={f.back} className="flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft className="size-4" /> Other ways</button>
              <h1 className="mt-6 font-display text-4xl font-extrabold tracking-tight">A code by email</h1>
              <p className="mt-3 text-muted-foreground">For when you've lost every device. The code works for 10 minutes.</p>
              <Input type="email" required autoFocus value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@example.com" aria-label="Email address" className="mt-8 h-14 rounded-2xl px-5 text-base" />
              {f.turnstile === "interactive" && (
                <Button type="button" variant="outline" className="mt-3 h-12 w-full rounded-2xl" onClick={f.solveChallenge}>Tap to confirm you're a person</Button>
              )}
              <Button type="submit" className="mt-3 h-14 w-full rounded-2xl text-base" disabled={f.queued !== null}>
                {f.queued ? <><Loader2 className="animate-spin" /> Sending after the check</> : "Send the code"}
              </Button>
            </form>
          )}

          {s.name === "code" && (
            <div className="mt-8 lg:mt-0">
              <button onClick={f.back} className="flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft className="size-4" /> Other ways</button>
              <h1 className="mt-6 font-display text-4xl font-extrabold tracking-tight">Check your email</h1>
              <p className="mt-3 text-muted-foreground">We sent a code to {s.email}.</p>
              <InputOTP maxLength={6} value={code} autoFocus onChange={(v) => { setCode(v); f.verify(v, s.email); }} containerClassName="mt-8">
                <InputOTPGroup className="gap-2">
                  {[0, 1, 2, 3, 4, 5].map((i) => <InputOTPSlot key={i} index={i} className="h-14 w-12 rounded-xl border font-display text-2xl first:rounded-xl last:rounded-xl" />)}
                </InputOTPGroup>
              </InputOTP>
            </div>
          )}

          {s.name === "waitlist" && (
            <div className="mt-8 lg:mt-0">
              <h1 className="font-display text-5xl font-extrabold tracking-[-0.04em]">You're on the waitlist.</h1>
              <p className="mt-4 text-lg text-muted-foreground">
                {s.email} has no Batzar account yet. We open accounts by hand during the private alpha. We'll email you the day yours opens.
              </p>
              <div className="mt-8 rounded-2xl bg-card p-6">
                <p className="font-display text-lg font-bold">Invited by a team?</p>
                <p className="mt-1 text-muted-foreground">Sign in with the address the invitation went to: an invitation skips the waitlist.</p>
              </div>
              <Button variant="ghost" className="mt-6 rounded-full" render={<a href="/proto/c" />}>Back to batzar.io</Button>
            </div>
          )}

          {(s.name === "choose" || s.name === "email") && (
            <p className="mt-12 flex items-center gap-2 text-xs text-muted-foreground" aria-live="polite">
              <span className={`size-2 rounded-full ${f.turnstile === "passed" ? "bg-signal" : f.turnstile === "interactive" ? "bg-primary" : "animate-pulse bg-muted-foreground"}`} />
              {f.turnstile === "passed" ? "Browser checked. Thanks, Cloudflare Turnstile." : f.turnstile === "interactive" ? "One tap is needed before we email a code. Everything else works now." : "Checking this browser quietly. You can go ahead."}
            </p>
          )}
        </div>
      </main>
    </div>
  );
}
