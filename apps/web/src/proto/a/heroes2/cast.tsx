// PROTOTYPE, A heroes, round 2: the cast. Agents are robots, one colour per vendor; you are a person.
// The heroes use plain words only: no Brief, Lease or handoff above the fold.
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Button } from "@/components/ui/button";

export const bots = {
  claude: { name: "Claude", color: "oklch(0.76 0.13 45)" },
  codex: { name: "Codex", color: "oklch(0.78 0.11 160)" },
  gemini: { name: "Gemini", color: "oklch(0.74 0.12 255)" },
  llama: { name: "Llama", color: "oklch(0.8 0.1 100)" },
} as const;
export type BotKey = keyof typeof bots;

export function Bot({
  who,
  size = 64,
  label = true,
  sub,
}: {
  who: BotKey;
  size?: number;
  label?: boolean;
  sub?: string;
}) {
  const c = bots[who].color;
  return (
    <div className="flex flex-col items-center">
      <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
        <line x1="32" y1="4" x2="32" y2="14" stroke={c} strokeWidth="3" strokeLinecap="round" />
        <circle cx="32" cy="5" r="4" fill={c} />
        <rect x="8" y="14" width="48" height="42" rx="14" fill={c} />
        <rect x="8" y="14" width="48" height="12" rx="6" fill="white" fillOpacity=".12" />
        <rect x="14" y="24" width="36" height="22" rx="10" fill="oklch(0.2 0.02 262)" />
        <circle
          cx="25"
          cy="35"
          r="3.6"
          fill="white"
          className="origin-center [transform-box:fill-box] animate-[blink_5s_infinite]"
        />
        <circle
          cx="39"
          cy="35"
          r="3.6"
          fill="white"
          className="origin-center [transform-box:fill-box] animate-[blink_5s_infinite]"
        />
        <rect x="2" y="30" width="6" height="12" rx="3" fill={c} />
        <rect x="56" y="30" width="6" height="12" rx="3" fill={c} />
      </svg>
      {label && <p className="mt-1.5 text-[13px] font-medium">{bots[who].name}</p>}
      {sub && <p className="text-[11.5px] text-muted-foreground">{sub}</p>}
    </div>
  );
}

export function You({ size = 64, label = true }: { size?: number; label?: boolean }) {
  return (
    <div className="flex flex-col items-center">
      <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
        <circle cx="32" cy="22" r="12" fill="var(--foreground)" />
        <path d="M10 60c0-13 10-21 22-21s22 8 22 21z" fill="var(--foreground)" />
      </svg>
      {label && <p className="mt-1.5 text-[13px] font-medium">You</p>}
    </div>
  );
}

/** A speech bubble pointing down, or up. */
export function Say({
  children,
  tone = "default",
  tail = "down",
  className = "",
}: {
  children: ReactNode;
  tone?: "default" | "signal" | "ok" | "bad";
  tail?: "down" | "up" | "none";
  className?: string;
}) {
  const t = {
    default: "bg-raised text-foreground border-border",
    signal: "bg-signal text-signal-foreground border-transparent",
    ok: "bg-emerald-400/15 text-emerald-200 border-emerald-400/30",
    bad: "bg-destructive/15 text-red-200 border-destructive/30",
  }[tone];
  return (
    <div
      className={`relative rounded-2xl border px-3.5 py-2 text-[14px] leading-snug shadow-lg ${t} ${className}`}
    >
      {children}
      {tail !== "none" && (
        <span
          className={`absolute left-1/2 size-3 -translate-x-1/2 rotate-45 border ${t} ${tail === "down" ? "-bottom-1.5 border-t-0 border-l-0" : "-top-1.5 border-r-0 border-b-0"}`}
        />
      )}
    </div>
  );
}

export function useLoop(steps: number, stepMs: number, holdMs = 2600, shotAt = steps) {
  const [n, setN] = useState(0);
  useEffect(() => {
    if (
      document.documentElement.classList.contains("shot") ||
      matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      setN(shotAt);
      return;
    }
    const t = setTimeout(
      () => setN((x) => (x >= steps ? 0 : x + 1)),
      n >= steps ? holdMs : n === 0 ? 1000 : stepMs,
    );
    return () => clearTimeout(t);
  }, [n, steps, stepMs, holdMs, shotAt]);
  return n;
}

export function Ctas({ center = false }: { center?: boolean }) {
  return (
    <div className={`flex flex-wrap gap-3 ${center ? "justify-center" : ""}`}>
      <Button className="h-11 rounded-xl px-5" render={<a href="/proto/a#waitlist" />}>
        Join the waitlist
      </Button>
      <Button variant="outline" className="h-11 rounded-xl px-5" render={<a href="/proto/a#how" />}>
        See how it works
      </Button>
    </div>
  );
}

export function Glow() {
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute inset-x-0 top-0 h-[800px] [background:radial-gradient(50%_45%_at_50%_0%,color-mix(in_oklch,var(--signal)_14%,transparent),transparent)]"
    />
  );
}

/** Shown and hidden without moving anything around it. */
export const show = (on: boolean) =>
  `transition-all duration-500 ${on ? "opacity-100 translate-y-0" : "opacity-0 translate-y-1.5"}`;

/** Batzar itself, as the shared place in the picture. */
export function BatzarBadge({ className = "" }: { className?: string }) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border border-signal/40 bg-background/80 px-2.5 py-1 text-[12px] font-medium backdrop-blur ${className}`}
    >
      <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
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
      Batzar
    </span>
  );
}
