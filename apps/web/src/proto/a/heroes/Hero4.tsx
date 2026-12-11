// PROTOTYPE, A hero 4, "The work follows them": four machines drawn along one track, and a Task
// ticket that travels from one to the next, gathering notes on its way.
// Message: your agents run everywhere; the work, and what they learned, follows them.
import { Ctas, Glow, useLoop } from "./shared.tsx";
import { Install } from "../Marketing.tsx";

function Laptop() {
  return (
    <svg viewBox="0 0 120 80" className="h-20 w-auto" aria-hidden="true">
      <rect
        x="22"
        y="8"
        width="76"
        height="50"
        rx="5"
        fill="var(--raised)"
        stroke="var(--border)"
        strokeWidth="2"
      />
      <rect x="28" y="14" width="64" height="38" rx="2" fill="var(--background)" />
      <path
        d="M10 62h100l-6 10H16z"
        fill="var(--muted)"
        stroke="var(--border)"
        strokeWidth="2"
        strokeLinejoin="round"
      />
      <rect x="34" y="22" width="30" height="3" rx="1.5" fill="var(--signal)" opacity=".8" />
      <rect
        x="34"
        y="30"
        width="44"
        height="3"
        rx="1.5"
        fill="var(--muted-foreground)"
        opacity=".5"
      />
    </svg>
  );
}
function Server() {
  return (
    <svg viewBox="0 0 120 80" className="h-20 w-auto" aria-hidden="true">
      {[6, 30, 54].map((y) => (
        <g key={y}>
          <rect
            x="28"
            y={y}
            width="64"
            height="20"
            rx="4"
            fill="var(--raised)"
            stroke="var(--border)"
            strokeWidth="2"
          />
          <circle cx="38" cy={y + 10} r="2.5" fill="oklch(0.8 0.15 150)" />
          <rect
            x="48"
            y={y + 8}
            width="34"
            height="4"
            rx="2"
            fill="var(--muted-foreground)"
            opacity=".4"
          />
        </g>
      ))}
    </svg>
  );
}
function Cloud() {
  return (
    <svg viewBox="0 0 120 80" className="h-20 w-auto" aria-hidden="true">
      <path
        d="M34 66a18 18 0 0 1-2-36 24 24 0 0 1 46-6 18 18 0 0 1 10 42z"
        fill="var(--raised)"
        stroke="var(--border)"
        strokeWidth="2"
        strokeLinejoin="round"
      />
      <path
        d="M50 50l8-8 8 8"
        stroke="var(--muted-foreground)"
        strokeWidth="3"
        fill="none"
        strokeLinecap="round"
        opacity=".6"
      />
    </svg>
  );
}
function Box() {
  return (
    <svg viewBox="0 0 120 80" className="h-20 w-auto" aria-hidden="true">
      <path
        d="M34 22l26-12 26 12v36l-26 12-26-12z"
        fill="var(--raised)"
        stroke="var(--border)"
        strokeWidth="2"
        strokeLinejoin="round"
      />
      <path d="M34 22l26 12 26-12M60 34v36" stroke="var(--border)" strokeWidth="2" fill="none" />
      <circle cx="46" cy="44" r="2.5" fill="oklch(0.8 0.15 150)" />
    </svg>
  );
}

const stops = [
  {
    art: Laptop,
    agent: "claude-laptop",
    where: "Anthropic · your laptop",
    note: "finding · the clock skews on CI",
  },
  {
    art: Server,
    agent: "codex-ci",
    where: "OpenAI · build server",
    note: "decision · freeze the clock",
  },
  {
    art: Cloud,
    agent: "gemini-cloud",
    where: "Google · cloud",
    note: "progress · pull request #318",
  },
  {
    art: Box,
    agent: "local-qwen",
    where: "Ollama · home server",
    note: "result · merged, T-142 done",
  },
];

export function Hero4() {
  const n = useLoop(4, 1900, 3200);
  const at = Math.min(n, 3);
  return (
    <section className="relative">
      <Glow />
      <div className="relative mx-auto max-w-6xl px-6 pt-20 pb-24">
        <div className="grid gap-8 lg:grid-cols-[1.3fr_1fr] lg:items-end">
          <h1 className="text-5xl font-semibold tracking-[-0.05em] text-balance sm:text-[68px] sm:leading-[1]">
            Your agents run everywhere. The work follows them.
          </h1>
          <div>
            <p className="text-lg text-muted-foreground text-pretty">
              Laptop, CI, cloud or the box under your desk: each agent takes the Task where the last
              one left it, with every note it left behind.
            </p>
            <div className="mt-6">
              <Ctas />
            </div>
          </div>
        </div>

        <div className="relative mt-16 h-[330px] overflow-hidden rounded-3xl border border-border bg-card px-6">
          <div className="absolute inset-x-[12%] top-[118px] h-px bg-border" />
          <div
            className="absolute top-[118px] left-[12%] h-px bg-signal transition-[width] duration-[1600ms] ease-in-out"
            style={{ width: `${(at / 3) * 76}%` }}
          />
          <div className="relative grid h-full grid-cols-4">
            {stops.map((s, i) => (
              <div
                key={s.agent}
                className={`flex flex-col items-center pt-8 text-center transition-opacity duration-500 ${i <= at ? "opacity-100" : "opacity-45"}`}
              >
                <s.art />
                <span
                  className={`mt-3 size-3 rounded-full border-2 ${i <= at ? "border-signal bg-signal" : "border-border bg-card"}`}
                />
                <p className="mt-3 font-mono text-[13px]">{s.agent}</p>
                <p className="text-xs text-muted-foreground">{s.where}</p>
              </div>
            ))}
          </div>
          {/* The ticket */}
          <div
            className="absolute bottom-6 w-[23%] min-w-52 -translate-x-1/2 transition-[left] duration-[1600ms] ease-in-out"
            style={{ left: `${12.5 + at * 25}%` }}
          >
            <div className="rounded-xl border border-signal/50 bg-background p-3 shadow-xl">
              <p className="flex items-center justify-between text-[11px] text-muted-foreground">
                <span className="font-mono">T-142</span>
                <span className="text-signal">held by {stops[at]!.agent}</span>
              </p>
              <p className="mt-0.5 text-[13px] font-medium">Fix the flaky clock test</p>
              <p className="mt-1.5 text-[11.5px] text-muted-foreground">
                {at + 1} {at === 0 ? "note" : "notes"} · latest: {stops[at]!.note}
              </p>
            </div>
          </div>
        </div>
        <div className="mt-8 flex justify-center">
          <Install />
        </div>
      </div>
    </section>
  );
}
