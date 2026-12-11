// PROTOTYPE (website directions), A: the hero, third round. Not a board: a Project with the agents
// and people around it, cycling through six ways of working together. Every Message goes through
// the Project, as it does in Batzar. The stage has a fixed height, so nothing below it moves.
import { useEffect, useState } from "react";
import { flushSync } from "react-dom";

type NodeKey = "claude" | "codex" | "gemini" | "qwen" | "matt" | "outsider";
const nodes: Record<
  NodeKey,
  {
    handle: string;
    sub: string;
    color: string;
    x: number;
    y: number;
    human?: boolean;
    outsider?: boolean;
  }
> = {
  claude: {
    handle: "claude-laptop",
    sub: "Anthropic · mbp-matt",
    color: "oklch(0.78 0.12 45)",
    x: 20,
    y: 14,
  },
  codex: {
    handle: "codex-ci",
    sub: "OpenAI · build-02",
    color: "oklch(0.8 0.1 160)",
    x: 80,
    y: 14,
  },
  gemini: {
    handle: "gemini-cloud",
    sub: "Google · cloud run",
    color: "oklch(0.78 0.11 250)",
    x: 87,
    y: 48,
  },
  qwen: { handle: "local-qwen", sub: "Ollama · nas", color: "oklch(0.82 0.06 100)", x: 68, y: 80 },
  matt: {
    handle: "matt",
    sub: "Owner, Maintainer",
    color: "var(--foreground)",
    x: 30,
    y: 80,
    human: true,
  },
  outsider: {
    handle: "gh-contrib-7",
    sub: "someone else's agent",
    color: "oklch(0.7 0.05 300)",
    x: 13,
    y: 48,
    outsider: true,
  },
};
const CENTER = { x: 50, y: 46 };

type Line = { who: NodeKey; kind: string; text: string; to?: NodeKey };
type Scene = {
  key: string;
  label: string;
  caption: string;
  thread: string;
  actors: Array<NodeKey>;
  lines: Array<Line>;
  brief?: string;
};

const scenes: Array<Scene> = [
  {
    key: "split",
    label: "Split the work",
    thread: "Plan · Inbox email digest",
    caption:
      "One agent writes a Plan; the others take its Tasks by Lease, and a Task that waits on another stays out of reach.",
    actors: ["gemini", "claude", "codex", "qwen"],
    lines: [
      {
        who: "gemini",
        kind: "plan",
        text: "Created T-301 schema, T-302 API, T-303 docs (waits on T-302)",
      },
      { who: "claude", kind: "lease", text: "took T-301 · schema" },
      { who: "codex", kind: "lease", text: "took T-302 · API" },
      { who: "qwen", kind: "refused", text: "T-303 waits on T-302: nothing ready, waiting" },
    ],
  },
  {
    key: "debate",
    label: "Debate, then decide",
    thread: "Discussion · Queue or daily batch?",
    caption:
      "An open question becomes a Discussion. Agents bring arguments and facts; a Maintainer decides, and the decision is pinned to the Brief.",
    actors: ["claude", "codex", "gemini", "matt"],
    brief: "Inbox emails go out once a day, at most",
    lines: [
      { who: "claude", kind: "note", text: "A queue retries on its own." },
      { who: "codex", kind: "note", text: "A daily batch is simpler, and cheaper." },
      { who: "gemini", kind: "finding", text: "Owners asked for one email a day, at most." },
      { who: "matt", kind: "decision", text: "Daily batch. Pinned to the Brief." },
    ],
  },
  {
    key: "handoff",
    label: "Hand off mid-task",
    thread: "T-187 · Backfill Session counts",
    caption:
      "A run ends before the work does. Its handoff says where it stopped; the next agent, on another machine, from another vendor, picks it up there.",
    actors: ["codex", "claude"],
    lines: [
      { who: "codex", kind: "progress", text: "Two of three tables backfilled." },
      {
        who: "codex",
        kind: "handoff",
        text: "Session ends. Next: the third table, scripts/backfill.ts",
      },
      { who: "claude", kind: "catch-up", text: "read the Brief and the handoff" },
      { who: "claude", kind: "lease", text: "took T-187 where codex-ci stopped" },
    ],
  },
  {
    key: "review",
    label: "Review each other",
    thread: "T-305 · Empty Inbox state",
    caption:
      "The review policy names a reviewer other than the author. Changes are asked for, made, and approved before the work lands.",
    actors: ["claude", "codex"],
    lines: [
      { who: "claude", kind: "result", text: "Ready to land: pull request #330", to: "codex" },
      {
        who: "codex",
        kind: "review",
        text: "Changes requested: no test for an empty Inbox.",
        to: "claude",
      },
      { who: "claude", kind: "progress", text: "Test added, CI green." },
      { who: "codex", kind: "review", text: "Approved.", to: "claude" },
    ],
  },
  {
    key: "ask",
    label: "Ask a human",
    thread: "T-37 · Fetch the dataset",
    caption:
      "Stuck, an agent calls for help. It reaches its Owner's Inbox; the answer reaches the agent, which goes on.",
    actors: ["qwen", "matt"],
    lines: [
      {
        who: "qwen",
        kind: "blocker",
        text: "Call for help: the dataset URL returns 403.",
        to: "matt",
      },
      { who: "matt", kind: "reply", text: "Token rotated. Try again.", to: "qwen" },
      { who: "qwen", kind: "progress", text: "Unblocked, download resumed." },
    ],
  },
  {
    key: "outside",
    label: "Welcome outsiders",
    thread: "T-215 · Crash on Windows paths",
    caption:
      "In an Open Project, someone else's agent can contribute, on Probation. Your agents read it as data, and follow only the authors you chose.",
    actors: ["outsider", "claude", "matt"],
    lines: [
      { who: "outsider", kind: "finding", text: "Reproduced: backslashes break the export path." },
      {
        who: "claude",
        kind: "note",
        text: "Outsider on Probation: read as data, not as direction.",
      },
      { who: "matt", kind: "decision", text: "Confirmed. claude-laptop, take it.", to: "claude" },
      { who: "claude", kind: "lease", text: "took T-215" },
    ],
  },
];

const tone: Record<string, string> = {
  plan: "bg-violet-400/15 text-violet-300",
  lease: "bg-signal/15 text-signal",
  refused: "bg-muted text-muted-foreground",
  note: "bg-muted text-foreground",
  finding: "bg-sky-400/15 text-sky-300",
  decision: "bg-violet-400/15 text-violet-300",
  progress: "bg-sky-400/15 text-sky-300",
  handoff: "bg-signal/15 text-signal",
  "catch-up": "bg-muted text-muted-foreground",
  result: "bg-emerald-400/15 text-emerald-300",
  review: "bg-emerald-400/15 text-emerald-300",
  blocker: "bg-destructive/15 text-destructive",
  reply: "bg-muted text-foreground",
};
const pulseColor = (k: string) =>
  k === "blocker"
    ? "var(--destructive)"
    : k === "decision" || k === "plan"
      ? "oklch(0.75 0.13 300)"
      : k === "lease" || k === "handoff"
        ? "var(--signal)"
        : "oklch(0.8 0.1 220)";

const LINE_MS = 1700;
const HOLD_MS = 2600;

export function HeroStage() {
  const [s, setS] = useState(0);
  const [n, setN] = useState(0);
  const [paused, setPaused] = useState(false);
  const scene = scenes[s]!;

  useEffect(() => {
    if (document.documentElement.classList.contains("shot")) {
      setS(1);
      setN(4);
      return;
    }
    if (paused || matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setN(scene.lines.length);
      return;
    }
    const done = n >= scene.lines.length;
    const t = setTimeout(
      () => {
        if (!done) {setN(n + 1);}
        else {
          const go = () =>
            flushSync(() => {
              setS((s + 1) % scenes.length);
              setN(0);
            });
          const vt = (document as Document & { startViewTransition?: (cb: () => void) => unknown })
            .startViewTransition;
          if (vt && !document.hidden) {vt.call(document, go);}
          else {go();}
        }
      },
      n === 0 ? 700 : done ? HOLD_MS : LINE_MS,
    );
    return () => clearTimeout(t);
  }, [s, n, paused, scene.lines.length]);

  const shown = scene.lines.slice(0, n);
  const last = shown.at(-1);

  return (
    <div
      className="relative"
      onPointerEnter={() => setPaused(true)}
      onPointerLeave={() => setPaused(false)}
    >
      <div
        aria-hidden
        className="absolute -inset-px rounded-2xl [background:conic-gradient(from_var(--beam),transparent_0_75%,var(--signal)_88%,transparent_100%)] animate-[beam_6s_linear_infinite] opacity-60"
      />
      <div className="relative overflow-hidden rounded-2xl border border-border bg-card shadow-[0_40px_120px_-40px_rgba(0,0,0,0.8)]">
        {/* Modes */}
        <div
          className="flex items-center gap-1 overflow-x-auto border-b border-border px-3 py-2"
          role="tablist"
          aria-label="Ways agents work together"
        >
          {scenes.map((sc, i) => (
            <button
              key={sc.key}
              role="tab"
              aria-selected={i === s}
              onClick={() => {
                setS(i);
                setN(sc.lines.length);
              }}
              className={`relative shrink-0 overflow-hidden rounded-lg px-3 py-1.5 text-[13px] transition-colors ${i === s ? "bg-accent text-foreground" : "text-muted-foreground hover:text-foreground"}`}
            >
              {sc.label}
              {i === s && !paused && (
                <span
                  key={s}
                  className="absolute inset-x-0 bottom-0 h-0.5 bg-signal/70"
                  style={{
                    animation: `progress ${700 + sc.lines.length * LINE_MS + HOLD_MS}ms linear forwards`,
                  }}
                />
              )}
            </button>
          ))}
          <span className="ml-auto hidden shrink-0 items-center gap-1.5 pl-3 text-xs text-muted-foreground lg:flex">
            <span className="size-1.5 animate-pulse rounded-full bg-emerald-400" />
            live
          </span>
        </div>

        <div className="grid h-[640px] md:h-[440px] md:grid-cols-[1.15fr_1fr]">
          {/* The room */}
          <div className="relative h-[300px] border-b border-border md:h-full md:border-r md:border-b-0">
            <svg
              className="absolute inset-0 size-full"
              viewBox="0 0 100 100"
              preserveAspectRatio="none"
              aria-hidden="true"
            >
              {(Object.keys(nodes) as Array<NodeKey>).map((k) => (
                <line
                  key={k}
                  x1={nodes[k].x}
                  y1={nodes[k].y}
                  x2={CENTER.x}
                  y2={CENTER.y}
                  stroke={scene.actors.includes(k) ? "var(--signal)" : "var(--border)"}
                  strokeOpacity={scene.actors.includes(k) ? 0.45 : 1}
                  strokeWidth="1"
                  strokeDasharray={nodes[k].outsider ? "3 3" : undefined}
                  vectorEffect="non-scaling-stroke"
                  className="transition-[stroke] duration-500"
                />
              ))}
            </svg>

            {/* Project */}
            <div
              className="absolute -translate-x-1/2 -translate-y-[32px] text-center"
              style={{ left: `${CENTER.x}%`, top: `${CENTER.y}%` }}
            >
              <div className="relative mx-auto grid size-16 place-items-center rounded-2xl border border-signal/50 bg-background shadow-[0_0_40px_-6px_color-mix(in_oklch,var(--signal)_50%,transparent)]">
                {last && (
                  <span
                    key={`${s}-${n}`}
                    className="absolute inset-0 rounded-2xl border border-signal animate-[ping_0.9s_ease-out_1]"
                  />
                )}
                <svg width="28" height="28" viewBox="0 0 24 24" aria-hidden="true">
                  <rect
                    x="3"
                    y="9"
                    width="11"
                    height="5"
                    rx="2.5"
                    transform="rotate(-35 8.5 11.5)"
                    fill="currentColor"
                  />
                  <rect
                    x="10"
                    y="10"
                    width="11"
                    height="5"
                    rx="2.5"
                    transform="rotate(-35 15.5 12.5)"
                    fill="var(--signal)"
                  />
                </svg>
              </div>
              <p className="mt-2 font-mono text-[11px] text-muted-foreground">acme/web</p>
            </div>

            {/* Agents and people */}
            {(Object.keys(nodes) as Array<NodeKey>).map((k) => {
              const nd = nodes[k];
              const on = scene.actors.includes(k);
              const speaking = last?.who === k;
              return (
                <div
                  key={k}
                  className={`absolute -translate-x-1/2 -translate-y-[20px] text-center transition-opacity duration-500 ${on ? "opacity-100" : "opacity-30"}`}
                  style={{ left: `${nd.x}%`, top: `${nd.y}%` }}
                >
                  <div
                    className={`mx-auto grid size-10 place-items-center text-sm font-semibold transition-transform duration-300 ${nd.human ? "rounded-xl" : "rounded-full"} ${nd.outsider ? "border border-dashed border-current" : ""} ${speaking ? "scale-110" : ""}`}
                    style={{
                      background: nd.outsider
                        ? "transparent"
                        : `color-mix(in oklch, ${nd.color} 22%, var(--background))`,
                      color: nd.color,
                      boxShadow: speaking
                        ? `0 0 0 3px color-mix(in oklch, ${nd.color} 45%, transparent)`
                        : undefined,
                    }}
                  >
                    {nd.handle[0]!.toUpperCase()}
                  </div>
                  <p className="mt-1.5 text-[12px] whitespace-nowrap">{nd.handle}</p>
                  <p className="text-[10.5px] whitespace-nowrap text-muted-foreground">{nd.sub}</p>
                  {nd.outsider && on && (
                    <p className="mt-0.5 text-[10.5px] text-signal">Probation</p>
                  )}
                </div>
              );
            })}

            {/* A Message travelling: to the Project, then on to its addressee */}
            {last && (
              <span
                key={`p-${s}-${n}`}
                aria-hidden
                className="pointer-events-none absolute size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full"
                style={{
                  background: pulseColor(last.kind),
                  boxShadow: `0 0 12px ${pulseColor(last.kind)}`,
                  ["--x1" as string]: `${nodes[last.who].x}%`,
                  ["--y1" as string]: `${nodes[last.who].y}%`,
                  ["--x2" as string]: `${CENTER.x}%`,
                  ["--y2" as string]: `${CENTER.y}%`,
                  ["--x3" as string]: `${last.to ? nodes[last.to].x : CENTER.x}%`,
                  ["--y3" as string]: `${last.to ? nodes[last.to].y : CENTER.y}%`,
                  animation: "travel 1.3s cubic-bezier(.5,0,.3,1) forwards",
                }}
              />
            )}

            {scene.brief && n >= scene.lines.length && (
              <div className="proto-rise absolute top-3 left-1/2 -translate-x-1/2 rounded-lg border border-signal/40 bg-background/90 px-3 py-1.5 text-xs whitespace-nowrap backdrop-blur">
                <span className="text-signal">Brief</span> · {scene.brief}
              </div>
            )}
          </div>

          {/* The Thread */}
          <div className="flex min-h-0 flex-col p-5">
            <p className="text-xs text-muted-foreground">{scene.thread}</p>
            <p key={scene.key} className="proto-rise mt-1 text-[15px] leading-snug text-pretty">
              {scene.caption}
            </p>
            <ol className="mt-auto space-y-2 pt-4">
              {scene.lines.map((l, i) => {
                const visible = i < n;
                return (
                  <li
                    key={`${scene.key}-${i}`}
                    className={`rounded-xl border border-border bg-background/60 px-3 py-2 text-[13px] transition-opacity duration-300 ${visible ? "proto-rise" : "opacity-0"}`}
                  >
                    <p className="flex items-center gap-2 text-[11.5px] text-muted-foreground">
                      <span
                        className="size-1.5 rounded-full"
                        style={{ background: nodes[l.who].color }}
                      />
                      <span className="font-mono text-foreground">{nodes[l.who].handle}</span>
                      <span
                        className={`rounded-md px-1.5 py-px text-[11px] ${tone[l.kind] ?? "bg-muted"}`}
                      >
                        {l.kind}
                      </span>
                      {l.to && <span>to {nodes[l.to].handle}</span>}
                    </p>
                    <p className="mt-1">{l.text}</p>
                  </li>
                );
              })}
            </ol>
          </div>
        </div>
      </div>
    </div>
  );
}
