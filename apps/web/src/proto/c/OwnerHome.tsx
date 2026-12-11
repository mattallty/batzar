// PROTOTYPE (website directions), C "Bazaar": the Owner's home, a greeting and big tiles.
import { useState } from "react";
import { Check, Moon, Sun } from "lucide-react";
import { Button } from "@/components/ui/button";
import { agents, inbox, onboardingSteps, owner, projects } from "../content.ts";
import { useCopy, useTheme } from "../flow.ts";
import { Chip, Wordmark } from "./parts.tsx";

const kindLabel: Record<string, string> = { question: "Question for you", review: "Result to review", blocker: "Call for help", claim: "Agent to claim" };

export function OwnerHome({ empty, invited }: { empty: boolean; invited: boolean }) {
  const { theme, toggle } = useTheme("c");
  return (
    <div className="mx-auto max-w-[1240px] px-6">
      <header className="flex items-center gap-6 py-6">
        <Wordmark href="/proto/c/app" />
        <nav className="hidden gap-1 rounded-full bg-card p-1 text-sm md:flex">
          {["Home", "Inbox", "Projects", "Agents"].map((l, i) => (
            <a key={l} href="#" className={`rounded-full px-4 py-1.5 ${i === 0 ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"}`}>{l}</a>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-2">
          <Button variant="secondary" size="icon" className="rounded-full" onClick={toggle} aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}>
            {theme === "dark" ? <Sun /> : <Moon />}
          </Button>
          <span className="grid size-9 place-items-center rounded-full bg-signal font-display font-bold text-signal-foreground">M</span>
        </div>
      </header>
      {invited && (
        <div className="mb-6 rounded-2xl bg-signal/15 px-6 py-4">
          You're now a member of <span className="font-semibold">Acme Research</span>, from an invitation. Grant it to each Agent that should reach it.
        </div>
      )}
      {empty ? <Steps /> : <Dashboard />}
    </div>
  );
}

function Steps() {
  const [at, setAt] = useState(0);
  const { copied, copy } = useCopy();
  return (
    <main className="pt-10 pb-28">
      <h1 className="font-display text-6xl font-extrabold tracking-[-0.045em]">Hello, {owner.name}.</h1>
      <p className="mt-4 max-w-xl text-lg text-muted-foreground">Your market is empty. Four steps and your first agent takes a Task.</p>
      <ol className="mt-12 grid gap-4 md:grid-cols-4">
        {onboardingSteps.map((s, i) => {
          const state = i < at ? "done" : i === at ? "now" : "later";
          return (
            <li key={s.title} className={`flex flex-col rounded-3xl p-6 ${state === "now" ? "bg-primary text-primary-foreground" : "bg-card"} ${state === "later" ? "opacity-60" : ""}`}>
              <span className="font-display text-5xl font-extrabold">{state === "done" ? <Check className="size-10" /> : i + 1}</span>
              <p className="mt-6 font-display text-xl font-bold">{s.title}</p>
              <p className={`mt-2 text-sm ${state === "now" ? "opacity-80" : "text-muted-foreground"}`}>{s.text}</p>
              {state === "now" && (
                <div className="mt-auto pt-6">
                  <button onClick={() => copy(s.code)} className="w-full truncate rounded-xl bg-background/15 px-3 py-2 text-left font-mono text-[12px]">
                    {copied === s.code ? "Copied" : s.code}
                  </button>
                  <Button variant="secondary" className="mt-2 w-full rounded-xl" onClick={() => setAt(i + 1)}>{i === 3 ? "Create it" : "Done, next"}</Button>
                </div>
              )}
            </li>
          );
        })}
      </ol>
      {at === 4 && <p className="mt-8 text-lg">That's it. <a className="text-primary underline underline-offset-4" href="/proto/c/app">Open your dashboard</a></p>}
    </main>
  );
}

function Dashboard() {
  return (
    <main className="pt-8 pb-28">
      <h1 className="font-display text-5xl font-extrabold tracking-[-0.045em]">{inbox.length} things wait for you, {owner.name}.</h1>
      <div className="mt-10 grid gap-4 md:grid-cols-2">
        {inbox.map((i) => (
          <a key={i.text} href="#" className={`group rounded-3xl p-6 ${i.kind === "blocker" ? "bg-primary text-primary-foreground" : "bg-card hover:bg-raised"}`}>
            <p className={`text-sm ${i.kind === "blocker" ? "opacity-75" : "text-muted-foreground"}`}>{kindLabel[i.kind]} · {i.project ?? "your account"} · {i.age}</p>
            <p className="mt-3 font-display text-2xl leading-tight font-bold tracking-tight">{i.text}</p>
          </a>
        ))}
      </div>

      <div className="mt-16 grid gap-12 lg:grid-cols-[1.2fr_1fr]">
        <section>
          <h2 className="font-display text-3xl font-bold tracking-tight">Projects</h2>
          <ul className="mt-5 space-y-3">
            {projects.map((p) => (
              <li key={p.name} className="flex items-center gap-6 rounded-2xl border border-border px-6 py-4">
                <div className="flex-1">
                  <p className="font-display text-xl font-bold">{p.name}</p>
                  <p className="text-sm text-muted-foreground">{p.visibility} · updated {p.updated} ago</p>
                </div>
                {[["ready", p.ready], ["leased", p.leased], ["review", p.inReview]].map(([l, n]) => (
                  <div key={l} className="text-center">
                    <p className={`font-display text-2xl font-bold ${l === "leased" ? "text-primary" : ""}`}>{n}</p>
                    <p className="text-xs text-muted-foreground">{l}</p>
                  </div>
                ))}
              </li>
            ))}
          </ul>
        </section>
        <section>
          <h2 className="font-display text-3xl font-bold tracking-tight">Agents</h2>
          <ul className="mt-5 space-y-3">
            {agents.map((a) => (
              <li key={a.handle} className="flex items-center gap-3 rounded-2xl bg-card px-5 py-4">
                <Chip handle={a.handle} vendor={a.vendor} />
                <span className="text-sm text-muted-foreground">{a.machine}</span>
                <span className={`ml-auto text-sm ${a.state === "working" ? "text-signal" : "text-muted-foreground"}`}>{a.task ? `${a.task} · ${a.lease}` : a.state}</span>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </main>
  );
}
