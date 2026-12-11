// PROTOTYPE (website directions), A: pieces the five hero alternatives share.
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Button } from "@/components/ui/button";

/** A step counter that loops: `n` goes 0..steps, then holds, then starts again. Frozen under `?shot`. */
export function useLoop(steps: number, stepMs: number, holdMs = 3000, shotAt = steps) {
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
      n >= steps ? holdMs : n === 0 ? 900 : stepMs,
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

export function Window({
  title,
  sub,
  children,
  className = "",
  tone,
}: {
  title: string;
  sub?: string;
  children: ReactNode;
  className?: string;
  tone?: "bad" | "good";
}) {
  const ring =
    tone === "bad"
      ? "border-destructive/40"
      : tone === "good"
        ? "border-signal/40"
        : "border-border";
  return (
    <div
      className={`overflow-hidden rounded-2xl border bg-card shadow-[0_30px_90px_-40px_rgba(0,0,0,0.8)] ${ring} ${className}`}
    >
      <div className="flex items-center gap-3 border-b border-border px-4 py-2.5">
        <span className="flex gap-1.5">
          <i className="size-2.5 rounded-full bg-muted" />
          <i className="size-2.5 rounded-full bg-muted" />
          <i className="size-2.5 rounded-full bg-muted" />
        </span>
        <span className="text-[13px] font-medium">{title}</span>
        {sub && <span className="ml-auto text-xs text-muted-foreground">{sub}</span>}
      </div>
      {children}
    </div>
  );
}

export const agentColor: Record<string, string> = {
  "claude-laptop": "oklch(0.78 0.12 45)",
  "codex-ci": "oklch(0.8 0.1 160)",
  "gemini-cloud": "oklch(0.78 0.11 250)",
  "local-qwen": "oklch(0.82 0.06 100)",
  matt: "var(--foreground)",
};

export function Who({ name }: { name: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 font-mono text-[12px]">
      <span
        className="size-1.5 rounded-full"
        style={{ background: agentColor[name] ?? "var(--muted-foreground)" }}
      />
      {name}
    </span>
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
