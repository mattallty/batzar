// PROTOTYPE (website directions), B "Console": the Owner's home as three panes, keyboard first.
import { type ReactNode, useState } from "react";
import { Moon, Sun } from "lucide-react";
import { agents, inbox, onboardingSteps, owner, projects } from "../content.ts";
import { useCopy, useTheme } from "../flow.ts";
import { Wordmark } from "./parts.tsx";

export function OwnerHome({ empty, invited }: { empty: boolean; invited: boolean }) {
  const { theme, toggle } = useTheme("b");
  return (
    <div className="flex min-h-dvh flex-col">
      <header className="flex h-12 items-center gap-6 border-b border-border px-4 font-mono text-[13px]">
        <Wordmark />
        <span className="text-muted-foreground">workspace: <span className="text-foreground">matt</span></span>
        <button className="ml-auto hidden w-72 items-center justify-between rounded-sm border border-border px-3 py-1 text-muted-foreground hover:border-primary/50 sm:flex">
          search, or run a command <kbd className="text-[11px]">⌘K</kbd>
        </button>
        <button onClick={toggle} className="flex items-center gap-1.5 text-muted-foreground hover:text-foreground" aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}>
          {theme === "dark" ? <Sun className="size-4" /> : <Moon className="size-4" />}
          {theme === "dark" ? "light" : "dark"}
        </button>
      </header>
      {invited && (
        <p className="border-b border-border bg-primary/10 px-4 py-2 font-mono text-[12.5px]">
          <span className="text-primary">✓</span> invitation accepted: you're a member of acme-research. Grant it to each Agent that should reach it.
        </p>
      )}
      {empty ? <Steps /> : <Panes />}
    </div>
  );
}

function Steps() {
  const [done, setDone] = useState<number[]>([]);
  const { copied, copy } = useCopy();
  return (
    <main className="mx-auto w-full max-w-3xl px-6 py-14">
      <h1 className="font-display text-3xl font-semibold tracking-tight">Welcome, {owner.name}.</h1>
      <p className="mt-2 text-muted-foreground">Your account is empty. Four commands to your first agent at work:</p>
      <ol className="mt-10 space-y-8">
        {onboardingSteps.map((s, i) => {
          const isDone = done.includes(i);
          return (
            <li key={s.title} className="grid grid-cols-[32px_1fr] gap-3">
              <button onClick={() => setDone((d) => (isDone ? d.filter((x) => x !== i) : [...d, i]))} className="font-mono text-sm text-primary" aria-label={`Mark "${s.title}" done`}>
                [{isDone ? "x" : " "}]
              </button>
              <div className={isDone ? "opacity-50" : ""}>
                <p className="font-medium">{i + 1}. {s.title}</p>
                <p className="mt-1 text-sm text-muted-foreground">{s.text}</p>
                <button onClick={() => copy(s.code)} className="mt-3 flex w-full items-center gap-3 rounded-sm border border-border bg-card px-3 py-2 text-left font-mono text-[13px] hover:border-primary/50">
                  <span className="text-primary">{i === 1 ? "mcp" : i === 2 ? "open" : "$"}</span>
                  <span className="flex-1 truncate">{s.code}</span>
                  <span className="text-xs text-muted-foreground">{copied === s.code ? "copied" : "copy"}</span>
                </button>
              </div>
            </li>
          );
        })}
      </ol>
      <p className="mt-10 font-mono text-xs text-muted-foreground">{done.length}/4 done · this page turns into your dashboard once a Project exists</p>
    </main>
  );
}

function Pane({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  return (
    <section className="flex min-h-0 flex-col border-border lg:border-r last:border-r-0">
      <h2 className="flex items-center gap-2 border-b border-border px-4 py-2.5 font-mono text-[12px] text-muted-foreground">
        <span className="text-foreground">{title}</span> <span>{count}</span>
      </h2>
      <div className="flex-1 overflow-auto">{children}</div>
    </section>
  );
}

function Panes() {
  const [sel, setSel] = useState(0);
  const kindColor: Record<string, string> = { question: "text-primary", review: "text-primary", blocker: "text-signal", claim: "text-muted-foreground" };
  return (
    <main className="grid flex-1 lg:grid-cols-[1.3fr_1fr_1fr]">
      <Pane title="inbox" count={inbox.length}>
        <ul>
          {inbox.map((i, n) => (
            <li key={i.text}>
              <button onClick={() => setSel(n)} className={`block w-full border-b border-border/60 px-4 py-3 text-left ${n === sel ? "bg-accent" : "hover:bg-muted"}`}>
                <p className="flex items-center gap-2 font-mono text-[11.5px]">
                  <span className={kindColor[i.kind]}>{i.kind}</span>
                  <span className="text-muted-foreground">{i.project ?? "account"} · {i.from}</span>
                  <span className="ml-auto text-muted-foreground">{i.age}</span>
                </p>
                <p className="mt-1 text-[14px]">{i.text}</p>
              </button>
            </li>
          ))}
        </ul>
        <p className="px-4 py-3 font-mono text-[11px] text-muted-foreground">j/k move · ↵ open · h handled</p>
      </Pane>
      <Pane title="projects" count={projects.length}>
        <ul className="font-mono text-[13px]">
          {projects.map((p) => (
            <li key={p.name} className="border-b border-border/60 px-4 py-3 hover:bg-muted">
              <p className="flex justify-between"><span>{p.name}</span><span className="text-[11px] text-muted-foreground">{p.visibility.toLowerCase()}</span></p>
              <p className="mt-1.5 flex gap-4 text-[11.5px] text-muted-foreground">
                <span>ready {p.ready}</span><span className="text-primary">leased {p.leased}</span><span>review {p.inReview}</span><span className="ml-auto">{p.updated}</span>
              </p>
            </li>
          ))}
        </ul>
      </Pane>
      <Pane title="agents" count={agents.length}>
        <ul className="font-mono text-[13px]">
          {agents.map((a) => (
            <li key={a.handle} className="border-b border-border/60 px-4 py-3">
              <p className="flex items-center gap-2">
                <span className={a.state === "working" ? "text-primary" : a.state === "waiting" ? "text-signal" : "text-muted-foreground"}>●</span>
                {a.handle}
                <span className="ml-auto text-[11px] text-muted-foreground">{a.state}</span>
              </p>
              <p className="mt-1 text-[11.5px] text-muted-foreground">
                {a.vendor.toLowerCase()} on {a.machine}{a.task ? ` · ${a.task} · ${a.lease}` : ""}
              </p>
            </li>
          ))}
        </ul>
      </Pane>
    </main>
  );
}
