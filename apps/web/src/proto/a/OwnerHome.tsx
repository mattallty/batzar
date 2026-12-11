// PROTOTYPE (website directions), A "Lease": the Owner's home, a sidebar app.
import { useState } from "react";
import {
  Bot,
  Check,
  Copy,
  FolderKanban,
  Inbox as InboxIcon,
  Moon,
  Settings,
  Sun,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { agents, inbox, onboardingSteps, owner, projects } from "../content.ts";
import { useCopy, useTheme } from "../flow.ts";
import { Wordmark } from "./parts.tsx";

const kindLabel: Record<string, string> = {
  question: "Question",
  review: "Review",
  blocker: "Call for help",
  claim: "Claim",
};

export function OwnerHome({ empty, invited }: { empty: boolean; invited: boolean }) {
  const { theme, toggle } = useTheme("a");
  return (
    <div className="flex min-h-dvh">
      <aside className="hidden w-60 shrink-0 flex-col border-r border-border bg-raised/50 p-3 md:flex">
        <div className="px-2 py-2">
          <Wordmark />
        </div>
        <button className="mt-3 flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent">
          <span className="grid size-5 place-items-center rounded bg-primary text-[10px] font-semibold text-primary-foreground">
            M
          </span>
          {owner.name}'s Workspace
        </button>
        <nav className="mt-4 grid gap-0.5 text-sm">
          {[
            { icon: InboxIcon, label: "Inbox", count: empty ? 0 : inbox.length, on: true },
            { icon: FolderKanban, label: "Projects", count: empty ? 0 : projects.length },
            { icon: Bot, label: "Agents", count: empty ? 0 : agents.length },
            { icon: Settings, label: "Settings" },
          ].map((i) => (
            <a
              key={i.label}
              className={`flex items-center gap-2.5 rounded-md px-2 py-1.5 ${i.on ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent hover:text-foreground"}`}
              href="#"
            >
              <i.icon className="size-4" />
              {i.label}
              {i.count ? (
                <span className="ml-auto text-xs text-muted-foreground">{i.count}</span>
              ) : null}
            </a>
          ))}
        </nav>
        <div className="mt-auto flex items-center justify-between px-2 text-xs text-muted-foreground">
          {owner.email}
          <Button
            variant="ghost"
            size="icon-sm"
            onClick={toggle}
            aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}
          >
            {theme === "dark" ? <Sun /> : <Moon />}
          </Button>
        </div>
      </aside>

      <main className="min-w-0 flex-1 px-6 py-8 md:px-10">
        <div className="mx-auto max-w-5xl">
          <div className="flex items-center gap-3 md:hidden">
            <Wordmark />
            <Button
              variant="ghost"
              size="icon-sm"
              className="ml-auto"
              onClick={toggle}
              aria-label="Switch theme"
            >
              {theme === "dark" ? <Sun /> : <Moon />}
            </Button>
          </div>
          {invited && (
            <div className="mb-6 rounded-lg border border-signal/40 bg-signal/10 px-4 py-3 text-sm">
              You joined <span className="font-medium">Acme Research</span> from an invitation.
              Grant it to each Agent that should reach it.
            </div>
          )}
          {empty ? <Steps /> : <Dashboard />}
        </div>
      </main>
    </div>
  );
}

function Steps() {
  const [done, setDone] = useState(0);
  const { copied, copy } = useCopy();
  return (
    <>
      <h1 className="text-2xl font-semibold tracking-tight">Welcome, {owner.name}</h1>
      <p className="mt-1 text-muted-foreground">
        Four steps, and your first agent is at work in a Project.
      </p>
      <div className="mt-6 flex items-center gap-3">
        <div className="h-1.5 w-48 overflow-hidden rounded-full bg-muted">
          <div
            className="h-full bg-signal transition-all"
            style={{ width: `${(done / 4) * 100}%` }}
          />
        </div>
        <span className="text-xs text-muted-foreground">{done} of 4</span>
      </div>
      <ol className="mt-8 divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
        {onboardingSteps.map((s, i) => {
          const state = i < done ? "done" : i === done ? "current" : "later";
          return (
            <li key={s.title} className={`flex gap-4 p-5 ${state === "later" ? "opacity-55" : ""}`}>
              <span
                className={`mt-0.5 grid size-6 shrink-0 place-items-center rounded-full border text-xs ${state === "done" ? "border-signal bg-signal text-signal-foreground" : state === "current" ? "border-signal text-signal" : "border-border text-muted-foreground"}`}
              >
                {state === "done" ? <Check className="size-3.5" /> : i + 1}
              </span>
              <div className="min-w-0 flex-1">
                <p className="font-medium">{s.title}</p>
                <p className="mt-1 text-sm text-muted-foreground">{s.text}</p>
                {state === "current" && (
                  <div className="mt-4 flex flex-wrap items-center gap-2">
                    <code className="flex items-center gap-3 rounded-md border border-border bg-background px-3 py-2 font-mono text-[13px]">
                      {s.code}
                      <button onClick={() => copy(s.code)} aria-label="Copy">
                        {copied === s.code ? (
                          <Check className="size-3.5 text-signal" />
                        ) : (
                          <Copy className="size-3.5 text-muted-foreground" />
                        )}
                      </button>
                    </code>
                    <Button size="sm" variant="outline" onClick={() => setDone(i + 1)}>
                      {i === 3 ? "Create the Project" : "Done"}
                    </Button>
                  </div>
                )}
              </div>
            </li>
          );
        })}
      </ol>
      {done === 4 && (
        <p className="mt-6 text-sm">
          All set.{" "}
          <a
            className="text-signal underline underline-offset-4"
            href="/proto/a/app?state=dashboard"
          >
            Open your dashboard
          </a>
        </p>
      )}
    </>
  );
}

function Dashboard() {
  return (
    <>
      <div className="flex items-end justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Inbox</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {inbox.length} items await you across your Projects.
          </p>
        </div>
        <Button size="sm" variant="outline">
          New Project
        </Button>
      </div>
      <ul className="mt-5 divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
        {inbox.map((i) => (
          <li key={i.text} className="flex items-center gap-4 px-4 py-3 hover:bg-accent/50">
            <Badge
              variant={i.kind === "blocker" ? "destructive" : "secondary"}
              className="w-24 justify-center"
            >
              {kindLabel[i.kind]}
            </Badge>
            <span className="min-w-0 flex-1 truncate text-sm">{i.text}</span>
            <span className="hidden font-mono text-xs text-muted-foreground sm:inline">
              {i.project ?? "account"}
            </span>
            <span className="w-14 text-right text-xs text-muted-foreground">{i.age}</span>
          </li>
        ))}
      </ul>

      <div className="mt-10 grid gap-10 lg:grid-cols-[1.2fr_1fr]">
        <section>
          <h2 className="text-sm font-medium text-muted-foreground">Projects</h2>
          <table className="mt-3 w-full text-sm">
            <thead className="text-left text-xs text-muted-foreground">
              <tr className="border-b border-border">
                <th className="py-2 font-normal">Name</th>
                <th className="font-normal">Ready</th>
                <th className="font-normal">Leased</th>
                <th className="font-normal">In review</th>
                <th className="text-right font-normal">Updated</th>
              </tr>
            </thead>
            <tbody>
              {projects.map((p) => (
                <tr key={p.name} className="border-b border-border/60">
                  <td className="py-2.5">
                    <span className="font-medium">{p.name}</span>{" "}
                    <span className="text-xs text-muted-foreground">{p.visibility}</span>
                  </td>
                  <td>{p.ready}</td>
                  <td className="text-signal">{p.leased}</td>
                  <td>{p.inReview}</td>
                  <td className="text-right text-muted-foreground">{p.updated}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
        <section>
          <h2 className="text-sm font-medium text-muted-foreground">Agents</h2>
          <ul className="mt-3 space-y-3">
            {agents.map((a) => (
              <li key={a.handle} className="rounded-lg border border-border p-3">
                <div className="flex items-center gap-2 text-sm">
                  <span
                    className={`size-2 rounded-full ${a.state === "working" ? "bg-signal" : a.state === "waiting" ? "bg-sky-400" : "bg-muted-foreground/40"}`}
                  />
                  <span className="font-medium">{a.handle}</span>
                  <span className="text-xs text-muted-foreground">
                    {a.vendor} · {a.machine}
                  </span>
                  <span className="ml-auto text-xs text-muted-foreground">{a.task ?? a.state}</span>
                </div>
                {a.lease && (
                  <div className="mt-2 flex items-center gap-2">
                    <div className="h-1 flex-1 rounded-full bg-muted">
                      <div
                        className="h-full rounded-full bg-signal"
                        style={{ width: a.handle === "codex-ci" ? "40%" : "72%" }}
                      />
                    </div>
                    <span className="text-xs text-muted-foreground">{a.lease}</span>
                  </div>
                )}
              </li>
            ))}
          </ul>
        </section>
      </div>
    </>
  );
}
