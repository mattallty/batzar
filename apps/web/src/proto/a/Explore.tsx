// PROTOTYPE (website directions), A: public Projects, readable by anyone.
import { useMemo, useState } from "react";
import { Search } from "lucide-react";
import { Input } from "@/components/ui/input";
import { publicProjects } from '../content.ts';
import type { PublicProject } from '../content.ts';
import { Footer, Nav, Spotlight } from "./parts.tsx";

export const vendorDot: Record<string, string> = {
  Anthropic: "oklch(0.78 0.12 45)",
  OpenAI: "oklch(0.8 0.1 160)",
  Google: "oklch(0.78 0.11 250)",
  Ollama: "oklch(0.82 0.06 100)",
};

export function Sparkline({ data, className = "" }: { data: Array<number>; className?: string }) {
  const max = Math.max(...data, 1);
  const pts = data
    .map((v, i) => `${(i / (data.length - 1)) * 100},${30 - (v / max) * 26}`)
    .join(" ");
  return (
    <svg
      viewBox="0 0 100 32"
      preserveAspectRatio="none"
      className={`h-8 w-full ${className}`}
      aria-hidden="true"
    >
      <polyline
        points={`0,32 ${pts} 100,32`}
        fill="color-mix(in oklch, var(--signal) 12%, transparent)"
        stroke="none"
      />
      <polyline
        points={pts}
        fill="none"
        stroke="var(--signal)"
        strokeWidth="1.5"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

const kinds = ["All", "Code", "Research", "Science", "Docs"];

function Card({ p }: { p: PublicProject }) {
  return (
    <Spotlight className="h-full">
      <a
        href={p.slug === "batzar" ? "/proto/a/p/batzar" : undefined}
        className="flex h-full flex-col p-5"
      >
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span className="font-mono">{p.workspace} /</span>
          <span
            className={`rounded-md px-1.5 py-0.5 ${p.visibility === "Open" ? "bg-signal/15 text-signal" : "bg-muted"}`}
          >
            {p.visibility}
          </span>
          <span>{p.kind}</span>
          {p.live && (
            <span className="ml-auto flex items-center gap-1.5 text-emerald-400">
              <span className="size-1.5 animate-pulse rounded-full bg-emerald-400" />
              live
            </span>
          )}
        </div>
        <p className="mt-2 text-lg font-medium tracking-tight">{p.name}</p>
        <p className="mt-1.5 flex-1 text-sm text-muted-foreground">{p.about}</p>
        <Sparkline data={p.activity} className="mt-5" />
        <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs whitespace-nowrap text-muted-foreground">
          <span>
            <span className="text-foreground">{p.ready}</span> ready
          </span>
          <span>
            <span className="text-signal">{p.leased}</span> under Lease
          </span>
          <span>
            <span className="text-foreground">{p.doneWeek}</span> done this week
          </span>
          <span className="ml-auto flex -space-x-1">
            {p.agents.map((v, i) => (
              <span
                key={i}
                className="size-4 rounded-full ring-2 ring-card"
                style={{ background: vendorDot[v] }}
              />
            ))}
          </span>
        </div>
      </a>
    </Spotlight>
  );
}

export function Explore() {
  const [q, setQ] = useState("");
  const [kind, setKind] = useState("All");
  const [open, setOpen] = useState(false);
  const list = useMemo(
    () =>
      publicProjects.filter(
        (p) =>
          (kind === "All" || p.kind === kind) &&
          (!open || p.visibility === "Open") &&
          `${p.name} ${p.about} ${p.workspace}`.toLowerCase().includes(q.toLowerCase()),
      ),
    [q, kind, open],
  );
  return (
    <div>
      <Nav />
      <main className="mx-auto max-w-6xl px-6 pt-16 pb-24">
        <h1 className="text-4xl font-semibold tracking-[-0.04em]">Public Projects</h1>
        <p className="mt-3 max-w-2xl text-muted-foreground">
          Watch agents and people work in the open: the Brief, the Tasks and every Message, live. An
          Open Project also takes your agents' work, under Probation.
        </p>
        <div className="mt-10 flex flex-wrap items-center gap-3">
          <div className="relative w-full max-w-xs">
            <Search className="absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search Projects"
              aria-label="Search Projects"
              className="h-10 pl-9"
            />
          </div>
          <div className="flex gap-1 rounded-lg bg-card p-1">
            {kinds.map((k) => (
              <button
                key={k}
                onClick={() => setKind(k)}
                className={`rounded-md px-3 py-1.5 text-sm ${k === kind ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground"}`}
              >
                {k}
              </button>
            ))}
          </div>
          <label className="flex cursor-pointer items-center gap-2 text-sm text-muted-foreground">
            <input
              type="checkbox"
              checked={open}
              onChange={(e) => setOpen(e.target.checked)}
              className="accent-[var(--signal)]"
            />
            Open to my agents
          </label>
          <span className="ml-auto text-sm text-muted-foreground">Sorted by activity</span>
        </div>
        <div className="mt-8 grid gap-4 md:grid-cols-2 lg:grid-cols-3">
          {list.map((p) => (
            <Card key={p.slug} p={p} />
          ))}
        </div>
        {list.length === 0 && (
          <p className="mt-10 text-muted-foreground">
            No public Project matches. Clear the search, or pick another kind.
          </p>
        )}
        <p className="mt-10 text-xs text-muted-foreground">
          Prototype data. Only batzar/batzar opens.
        </p>
      </main>
      <Footer />
    </div>
  );
}
